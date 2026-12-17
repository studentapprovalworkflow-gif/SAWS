"""
db_utils.py
Low-level helpers for reading/writing application data, now backed
by Postgres (Neon) instead of Google Sheets. This is a drop-in
replacement for the old sheet_utils.py: every function name, its
arguments, and what it returns are kept identical, so students.py,
transfer.py, inactive.py, users.py, branches.py, audit_log.py,
auth.py, dashboard.py and api.py did not need any
logic changes - only their `from sheet_utils import ...` line became
`from db_utils import ...`.

STORAGE MODEL
Every logical "sheet" (Response, Completed, Users, Branches,
Notifications, AuditLogs, PasswordResets, ...) is stored as rows in
one Postgres table, `sheet_rows`, distinguished by a `sheet_name`
column, with the row's actual fields kept as JSONB in a `data`
column. This mirrors the old spreadsheet model closely enough that
the rest of the app (which only ever accessed fields by header name,
e.g. row['MID']) keeps working unmodified, while giving us a real
transactional database underneath.

Each row's Postgres primary key (`id`) plays the exact role the old
sheet row number played: it's returned as row['__row'] and passed
back into update_row_fields_()/delete_row_() to identify which row
to change. Nothing else in the app needs to know this changed.

A lightweight in-process cache (same idea as the old Sheets-API-call
cache) is kept so a burst of near-simultaneous reads doesn't hit
Postgres once per request - Neon's free tier has a finite compute
budget and this keeps normal usage well inside it.
"""
import json
import re
import threading
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import psycopg2.extras

import config
import logging

from db import get_conn_, get_cursor_, fetch_all_

logger = logging.getLogger(__name__)

_cache_lock = threading.RLock()
_cache = {}  # key -> (value, expires_at_epoch_seconds)

_schema_lock = threading.RLock()
_schema_ready = False


# ---------------------------------------------------------------
# Schema
# ---------------------------------------------------------------

def ensure_sheets_exist_():
    """Creates the tables this app needs if they don't already exist.
    Cheap to call on every request (it's guarded by a flag after the
    first successful run in this process)."""
    global _schema_ready
    if _schema_ready:
        return
    with _schema_lock:
        if _schema_ready:
            return
        with get_conn_() as conn:
            cur = conn.cursor()
            cur.execute('''
                CREATE TABLE IF NOT EXISTS sheet_rows (
                    id SERIAL PRIMARY KEY,
                    sheet_name TEXT NOT NULL,
                    data JSONB NOT NULL DEFAULT '{}'::jsonb,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            ''')
            cur.execute('CREATE INDEX IF NOT EXISTS idx_sheet_rows_sheet_name '
                        'ON sheet_rows (sheet_name)')
            cur.execute("CREATE INDEX IF NOT EXISTS idx_sheet_rows_mid "
                        "ON sheet_rows ((data->>'MID'))")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_sheet_rows_email "
                        "ON sheet_rows ((data->>'Email'))")
            cur.execute('''
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT
                )
            ''')
            cur.close()
        _schema_ready = True


# ---------------------------------------------------------------
# Date formatting helpers (unchanged from the Sheets version)
# ---------------------------------------------------------------

def format_datetime_(dt=None):
    timezone = ZoneInfo(config.APP_TIMEZONE)
    dt = dt or datetime.now(timezone)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone)
    dt = dt.astimezone(timezone)
    return dt.isoformat(timespec='seconds')


def format_date_only_(dt):
    if dt is None or dt == '':
        return ''
    if isinstance(dt, str):
        return dt[:10]
    return dt.strftime('%Y-%m-%d')


def now_iso_():
    return format_datetime_(datetime.now(ZoneInfo(config.APP_TIMEZONE)))


# ---------------------------------------------------------------
# Simple in-process cache (same shape as the old sheet_utils cache)
# ---------------------------------------------------------------

# How long an expired entry may still be served (while a fresh copy is
# loaded in the background) for callers that opt in with stale_ok=True.
STALE_GRACE_SECONDS = 30 * 60

_key_locks = {}       # key -> Lock, so only ONE thread loads a given key at a time
_refreshing = set()   # keys currently being refreshed in the background
_generation = {}      # key -> int, bumped every time that key is invalidated
_global_epoch = 0     # bumped when the whole cache is cleared


def _key_lock_(key):
    with _cache_lock:
        lock = _key_locks.get(key)
        if lock is None:
            lock = _key_locks[key] = threading.Lock()
        return lock


def _snapshot_(key):
    """Remembers 'which version of the data world' we are in, so a slow
    load that finishes AFTER a write invalidated the key can't put
    pre-write data back into the cache."""
    with _cache_lock:
        return (_global_epoch, _generation.get(key, 0))


def _store_(key, value, ttl_seconds, snapshot):
    with _cache_lock:
        if snapshot == (_global_epoch, _generation.get(key, 0)):
            _cache[key] = (value, time.time() + ttl_seconds)
            return True
    return False


def _refresh_in_background_(key, ttl_seconds, producer_fn):
    with _cache_lock:
        if key in _refreshing:
            return
        _refreshing.add(key)

    def run():
        try:
            snapshot = _snapshot_(key)
            _store_(key, producer_fn(), ttl_seconds, snapshot)
        except Exception:  # noqa: BLE001 - keep serving the previous copy
            logger.exception('Background cache refresh failed for %s', key)
        finally:
            with _cache_lock:
                _refreshing.discard(key)

    threading.Thread(target=run, daemon=True, name='cache-refresh').start()


def get_cached_(key, ttl_seconds, producer_fn, stale_ok=False):
    """Returns the cached value for `key`, loading it with producer_fn
    when missing/expired.

    - The global lock is only held for quick dictionary operations,
      never while talking to the database, so a slow load of one key no
      longer blocks every other request.
    - Concurrent requests for the same missing key share one load.
    - stale_ok=True: an expired value is returned immediately and
      refreshed in the background, so users never wait on the database
      for data the app has already loaded. Writes made through this app
      still invalidate the key, so they are never hidden by this.
    """
    now = time.time()
    with _cache_lock:
        hit = _cache.get(key)
    if hit:
        if hit[1] > now:
            return hit[0]
        if stale_ok and now - hit[1] < STALE_GRACE_SECONDS:
            _refresh_in_background_(key, ttl_seconds, producer_fn)
            return hit[0]

    with _key_lock_(key):
        with _cache_lock:
            hit = _cache.get(key)
        if hit and hit[1] > time.time():
            return hit[0]
        snapshot = _snapshot_(key)
        value = producer_fn()
        _store_(key, value, ttl_seconds, snapshot)
        return value


def invalidate_cache_(keys):
    with _cache_lock:
        cache_keys = set(_cache) | set(_generation)
        invalidated_keys = set(keys)
        invalidated_keys.update(
            cached_key
            for cached_key in cache_keys
            if any(
                key.startswith('dashboard_') and cached_key.startswith(key + '_')
                for key in keys
            )
        )
        for k in invalidated_keys:
            _cache.pop(k, None)
            _generation[k] = _generation.get(k, 0) + 1


def invalidate_sheet_cache_(names=None):
    """Kept for interface-compatibility with the old sheet_utils; there
    is no per-name worksheet handle to drop anymore, but callers may
    still invoke this after bulk operations, so it's a safe no-op that
    also clears the row cache for good measure."""
    global _global_epoch
    with _cache_lock:
        if names is None:
            _cache.clear()
            _global_epoch += 1
        else:
            for name in names:
                key = _sheet_rows_cache_key_(name)
                _cache.pop(key, None)
                _generation[key] = _generation.get(key, 0) + 1


def _sheet_rows_cache_key_(name):
    return 'sheet_rows_' + name


# ---------------------------------------------------------------
# Read / write
# ---------------------------------------------------------------

def _read_sheet_as_objects_uncached_(name):
    records = fetch_all_(
        'SELECT id, data FROM sheet_rows WHERE sheet_name = %s ORDER BY id ASC',
        (name,),
    )
    rows = []
    for record in records:
        obj = dict(record['data'] or {})
        obj['__row'] = record['id']
        rows.append(obj)
    return rows


def warm_sheet_cache_(names=None):
    """Loads several sheets into the cache with ONE query. Called once at
    startup so the first person to open the app doesn't wait on Neon."""
    ensure_sheets_exist_()
    if names is None:
        names = [
            config.SHEET_USERS, config.SHEET_BRANCHES,
            config.SHEET_RESPONSE, config.SHEET_COMPLETED,
            config.SHEET_INACTIVE_RESPONSE, config.SHEET_INACTIVE_COMPLETED,
            config.SHEET_TRANSFER_RESPONSE, config.SHEET_TRANSFER_COMPLETED,
        ]
    names = list(names)
    keys = {n: _sheet_rows_cache_key_(n) for n in names}
    snapshots = {n: _snapshot_(keys[n]) for n in names}
    records = fetch_all_(
        'SELECT sheet_name, id, data FROM sheet_rows '
        'WHERE sheet_name = ANY(%s) ORDER BY id ASC',
        (names,),
    )
    buckets = {n: [] for n in names}
    for record in records:
        obj = dict(record['data'] or {})
        obj['__row'] = record['id']
        buckets[record['sheet_name']].append(obj)
    ttl = getattr(config, 'SHEET_READ_CACHE_TTL_SECONDS', 8)
    for n in names:
        _store_(keys[n], buckets[n], ttl, snapshots[n])


def start_cache_warmup_():
    """Fire-and-forget background warm-up (never blocks or breaks boot)."""
    def run():
        try:
            warm_sheet_cache_()
        except Exception:  # noqa: BLE001
            logger.exception('Cache warm-up failed (the app will just load data on demand)')

    threading.Thread(target=run, daemon=True, name='cache-warmup').start()


def read_sheet_as_objects_(name):
    """Reads every row for a given logical sheet name into a list of
    dicts keyed by field name (plus '__row', the DB row id). Cached
    in-process for config.SHEET_READ_CACHE_TTL_SECONDS. Writes
    (append_row_/update_row_fields_/delete_row_) invalidate this
    sheet's cache entry immediately."""
    ensure_sheets_exist_()
    ttl = getattr(config, 'SHEET_READ_CACHE_TTL_SECONDS', 8)
    return get_cached_(
        _sheet_rows_cache_key_(name), ttl,
        lambda: _read_sheet_as_objects_uncached_(name),
        stale_ok=True,
    )


def query_sheet_page_(
    name,
    filters=(),
    search=None,
    search_fields=(),
    order_by=(),
    page=1,
    page_size=25,
):
    """Fetch one filtered page and its total without transferring the full sheet."""
    where = ['sheet_name = %s']
    where_params = [name]
    for field, operator, value in filters:
        if operator == 'eq':
            where.append("data->>%s = %s")
            where_params.extend((field, value))
        elif operator == 'distinct':
            where.append("data->>%s IS DISTINCT FROM %s")
            where_params.extend((field, value))
        elif operator == 'in':
            values = list(value)
            if not values:
                where.append('FALSE')
            else:
                placeholders = ', '.join(['%s'] * len(values))
                where.append(f"data->>%s IN ({placeholders})")
                where_params.extend((field, *values))
        elif operator == 'contains':
            where.append("POSITION(%s IN LOWER(COALESCE(data->>%s, ''))) > 0")
            where_params.extend((str(value).lower(), field))
        elif operator == 'contains_case_sensitive':
            where.append("POSITION(%s IN COALESCE(data->>%s, '')) > 0")
            where_params.extend((str(value), field))
        else:
            raise ValueError(f'Unsupported sheet filter operator: {operator}')

    term = str(search or '').strip().lower()
    if term:
        where.append('(' + ' OR '.join(
            "POSITION(%s IN LOWER(COALESCE(data->>%s, ''))) > 0"
            for _ in search_fields
        ) + ')')
        for field in search_fields:
            where_params.extend((term, field))

    sort_terms = []
    order_params = []
    for kind, field, direction, *extra in order_by:
        direction = 'DESC' if direction == 'DESC' else 'ASC'
        if kind == 'text':
            sort_terms.append(f"LOWER(COALESCE(data->>%s, '')) {direction}")
            order_params.append(field)
        elif kind == 'raw':
            sort_terms.append(f"COALESCE(data->>%s, '') {direction}")
            order_params.append(field)
        elif kind == 'status_priority':
            sort_terms.append("CASE WHEN data->>%s = %s THEN 0 ELSE 1 END ASC")
            order_params.extend((field, extra[0]))
        elif kind == 'id':
            sort_terms.append(f'id {direction}')
        else:
            raise ValueError(f'Unsupported sheet order kind: {kind}')
    if not sort_terms:
        sort_terms.append('id ASC')
    order_sql = ', '.join(sort_terms)

    offset = (page - 1) * page_size
    records = fetch_all_(
        f'''
        WITH filtered AS MATERIALIZED (
            SELECT id, data FROM sheet_rows WHERE {' AND '.join(where)}
        ),
        counts AS (
            SELECT COUNT(*) AS total FROM filtered
        ),
        ranked AS (
            SELECT id, data, ROW_NUMBER() OVER (ORDER BY {order_sql}) AS page_order
            FROM filtered
        ),
        page AS (
            SELECT id, data, page_order FROM ranked
            WHERE page_order > %s AND page_order <= %s
        )
        SELECT counts.total, page.id, page.data
        FROM counts LEFT JOIN page ON TRUE
        ORDER BY page.page_order
        ''',
        tuple(where_params) + tuple(order_params) + (offset, offset + page_size),
    )
    rows = []
    for record in records:
        if record['id'] is None:
            continue
        row = dict(record['data'] or {})
        row['__row'] = record['id']
        rows.append(row)
    stats = records[0] if records else {'total': 0}
    return {'total': int(stats['total']), 'rows': rows}


def selection_values_(params, plural_key, singular_key):
    """Read a multi-select filter, retaining support for older scalar callers."""
    raw = params.get(plural_key)
    if raw is None:
        raw = params.get(singular_key)
    if raw is None or raw == '':
        return []
    if isinstance(raw, str):
        values = [raw]
    elif isinstance(raw, (list, tuple)):
        values = raw
    else:
        raise ValueError(f'Invalid selection filter: {plural_key}')

    selected = []
    for value in values:
        if not isinstance(value, str):
            raise ValueError(f'Invalid selection value: {plural_key}')
        value = value.strip()
        if value and value not in selected:
            selected.append(value)
    return selected


def query_workflow_page_(
    name,
    user,
    params,
    completed,
    admin_active_status,
    pending_status_by_role,
    exclude_status=None,
):
    """Apply the shared branch, search, ordering, and paging rules for workflow lists."""
    params = params or {}
    filters = []
    if user.get('role') not in config.GLOBAL_VISIBILITY_ROLES:
        filters.append(('Branch', 'eq', user.get('branch') or ''))
    else:
        branches = selection_values_(params, 'branches', 'branch')
        if branches:
            filters.append(('Branch', 'in', branches))
    if params.get('batch'):
        batch = str(params['batch']).strip()
        if batch:
            filters.append(('Batch Name', 'contains', batch))
    if params.get('status'):
        filters.append(('Status', 'eq', params['status']))
    if exclude_status is not None:
        filters.append(('Status', 'distinct', exclude_status))
    if not completed and user.get('role') == config.ROLE_ADMIN and admin_active_status:
        filters.append(('Status', 'eq', admin_active_status))

    sort_by = params.get('sortBy')
    if sort_by not in ('MID', 'Student Name', 'Branch', 'Status'):
        sort_by = None
    order_by = []
    if sort_by:
        direction = 'DESC' if str(params.get('sortDir') or 'asc').lower() == 'desc' else 'ASC'
        order_by.append(('text', sort_by, direction))
    elif not completed and user.get('role') == config.ROLE_HEAD_OFFICE:
        order_by.append(('status_priority', 'Status', 'ASC', pending_status_by_role.get(config.ROLE_HEAD_OFFICE, '')))
    order_by.extend((('raw', 'Entry Date', 'DESC'), ('id', '', 'ASC')))

    page = max(int(params.get('page') or 1), 1)
    page_size = max(min(int(params.get('pageSize') or 25), 9999), 1)
    result = query_sheet_page_(
        name,
        filters=filters,
        search=params.get('search'),
        search_fields=('MID', 'Student Name', 'Phone Number 1', 'Phone Number 2', 'Phone Number 3'),
        order_by=order_by,
        page=page,
        page_size=page_size,
    )
    return {
        'total': result['total'],
        'page': page,
        'pageSize': page_size,
        'rows': result['rows'],
    }


def query_cleanup_rows_(
    name,
    cutoff_date,
    fields,
    approved_only=False,
    screenshot_fields=(),
):
    """Fetch only older cleanup candidates and the fields their jobs need."""
    selected_fields = list(dict.fromkeys(fields))
    selected = ', '.join('%s, data->%s' for _ in selected_fields)
    where = [
        'sheet_name = %s',
        "SUBSTRING(COALESCE(data->>'Approval Date', '') FROM 1 FOR 10) <= %s",
    ]
    params = []
    for field in selected_fields:
        params.extend((field, field))
    params.extend((name, cutoff_date))
    if approved_only:
        where.append("data->>'Admin Approval' = 'APPROVED'")
    if screenshot_fields:
        screenshot_conditions = []
        for field in screenshot_fields:
            screenshot_conditions.append(
                "(COALESCE(data->>%s, '') <> '' AND "
                "CASE WHEN jsonb_typeof(data->%s) = 'array' "
                "THEN jsonb_array_length(data->%s) > 0 ELSE TRUE END)"
            )
            params.extend((field, field, field))
        where.append('(' + ' OR '.join(screenshot_conditions) + ')')

    records = fetch_all_(
        f'''
        SELECT id, jsonb_build_object({selected}) AS data
        FROM sheet_rows
        WHERE {' AND '.join(where)}
        ORDER BY id ASC
        ''',
        tuple(params),
    )
    rows = []
    for record in records:
        row = dict(record['data'] or {})
        row['__row'] = record['id']
        rows.append(row)
    return rows


def validate_phone_numbers_(phone1, phone2, phone3=''):
    """Validate the three phone fields used by every workflow.

    Phone 1 (student) and Phone 2 (parent 1) are mandatory.
    Phone 3 (parent 2) is optional. Every supplied number must be
    exactly 10 digits. Returns the normalized strings.
    """
    values = [str(phone1 or '').strip(), str(phone2 or '').strip(), str(phone3 or '').strip()]
    if not values[0] or not values[1]:
        raise ValueError('PHONE_REQUIRED')
    for value in values:
        if value and not re.fullmatch(r'\d{10}', value):
            raise ValueError('PHONE_INVALID')
    return values


def screenshot_keys_(value):
    """
    Normalizes a screenshot-field's stored value into a clean list of
    storage keys. Older rows hold a single key as a plain string;
    newer multi-image uploads hold a JSON list. This is the one place
    that difference gets flattened out, so every caller (URL signing,
    the 'uploaded' boolean flags, cleanup sweeps) can treat every row
    the same way regardless of when it was written.
    """
    if not value:
        return []
    if isinstance(value, list):
        return [str(k) for k in value if k]
    return [str(value)]


# Every column name, across Discontinue/Transfer/Inactive, that might
# hold screenshot storage key(s) on a row. Transfer and Inactive both
# happen to use the same column name ('Screenshot Key') - the set()
# below dedupes that so it isn't read twice.
_SCREENSHOT_FIELD_NAMES = sorted(set([
    config.SCREENSHOT_FIELD_SCM,
    config.SCREENSHOT_FIELD_HOF,
    config.SCREENSHOT_FIELD_MANAGER,
    config.SCREENSHOT_FIELD_TRANSFER,
    config.SCREENSHOT_FIELD_INACTIVE,
]))


def collect_screenshot_keys_(row):
    """
    Pulls every Supabase Storage key attached to a row (SCM/HOF/Manager
    call-log screenshots on Discontinue rows, or the single screenshot
    field on Transfer/Inactive rows), regardless of workflow - so a
    generic "delete this row" call site doesn't need to know which
    field names apply to which sheet.
    """
    keys = []
    for field in _SCREENSHOT_FIELD_NAMES:
        keys.extend(screenshot_keys_(row.get(field)))
    return keys


def mid_exists_anywhere_(mid, exclude_sheet=None, exclude_row=None):
    """Return True when MID is already present in any SDMS workflow
    sheet. MID uniqueness is global: the same MID cannot exist in
    another branch or in another workflow (Discontinue, Inactive, or
    Transfer)."""
    value = str(mid or '').strip()
    if not value:
        return False
    sheets = (
        config.SHEET_RESPONSE, config.SHEET_COMPLETED,
        config.SHEET_INACTIVE_RESPONSE, config.SHEET_INACTIVE_COMPLETED,
        config.SHEET_TRANSFER_RESPONSE, config.SHEET_TRANSFER_COMPLETED,
    )
    for sheet_name in sheets:
        for row in read_sheet_as_objects_(sheet_name):
            if exclude_sheet == sheet_name and exclude_row is not None and row.get('__row') == exclude_row:
                continue
            if str(row.get('MID', '')).strip() == value:
                return True
    return False


def find_row_by_mid_(mid, exclude_sheet=None, exclude_row=None):
    """Looks up MID across every SDMS workflow sheet (mirrors the sheet
    list used by mid_exists_anywhere_) and returns (sheet_name, row)
    for the first match, or None if the MID isn't found anywhere.
    row is the full row dict, including '__row' (the DB row id)."""
    value = str(mid or '').strip()
    if not value:
        return None
    sheets = (
        config.SHEET_RESPONSE, config.SHEET_COMPLETED,
        config.SHEET_INACTIVE_RESPONSE, config.SHEET_INACTIVE_COMPLETED,
        config.SHEET_TRANSFER_RESPONSE, config.SHEET_TRANSFER_COMPLETED,
    )
    for sheet_name in sheets:
        for row in read_sheet_as_objects_(sheet_name):
            if exclude_sheet == sheet_name and exclude_row is not None and row.get('__row') == exclude_row:
                continue
            if str(row.get('MID', '')).strip() == value:
                return sheet_name, row
    return None


def append_row_(name, row_obj):
    """Appends one row (dict keyed by field name) to a sheet. Returns
    the number of rows now in that sheet (kept for interface parity
    with the old sheet_utils; nothing in this app currently uses the
    return value)."""
    ensure_sheets_exist_()
    payload = json.dumps(row_obj, default=str)
    with get_conn_() as conn:
        cur = conn.cursor()
        cur.execute(
            'INSERT INTO sheet_rows (sheet_name, data) VALUES (%s, %s::jsonb)',
            (name, payload),
        )
        cur.execute('SELECT COUNT(*) FROM sheet_rows WHERE sheet_name = %s', (name,))
        count = cur.fetchone()[0]
        cur.close()
    invalidate_cache_([_sheet_rows_cache_key_(name)])
    return count


def convert_inactive_row_to_discontinue_(inactive_row_id, inactive_updates, discontinue_row):
    """Atomically mark an approved inactive row converted and create its
    active discontinuation row."""
    ensure_sheets_exist_()
    with get_conn_() as conn:
        with conn.cursor() as cur:
            cur.execute(
                'UPDATE sheet_rows SET data = data || %s::jsonb '
                'WHERE id = %s AND sheet_name = %s AND data->>\'Status\' = %s '
                'RETURNING id',
                (
                    json.dumps(inactive_updates, default=str),
                    inactive_row_id,
                    config.SHEET_INACTIVE_COMPLETED,
                    config.STATUS_INACTIVE_APPROVED,
                ),
            )
            if cur.fetchone() is None:
                return False
            cur.execute(
                'INSERT INTO sheet_rows (sheet_name, data) VALUES (%s, %s::jsonb)',
                (config.SHEET_RESPONSE, json.dumps(discontinue_row, default=str)),
            )
    invalidate_sheet_cache_([config.SHEET_INACTIVE_COMPLETED, config.SHEET_RESPONSE])
    return True


def update_row_fields_(name, row_number, fields):
    """Updates specific fields (by field name) on a given row id."""
    if not fields:
        return
    ensure_sheets_exist_()
    payload = json.dumps(fields, default=str)
    with get_conn_() as conn:
        cur = conn.cursor()
        cur.execute(
            'UPDATE sheet_rows SET data = data || %s::jsonb '
            'WHERE id = %s AND sheet_name = %s',
            (payload, row_number, name),
        )
        cur.close()
    invalidate_cache_([_sheet_rows_cache_key_(name)])


def delete_row_(name, row_number):
    """Deletes a row by its DB row id."""
    ensure_sheets_exist_()
    with get_conn_() as conn:
        cur = conn.cursor()
        cur.execute(
            'DELETE FROM sheet_rows WHERE id = %s AND sheet_name = %s',
            (row_number, name),
        )
        cur.close()
    invalidate_cache_([_sheet_rows_cache_key_(name)])


# ---------------------------------------------------------------
# Settings (key/value store - replaces the old Settings worksheet)
# ---------------------------------------------------------------

def get_setting_(key):
    ensure_sheets_exist_()
    with get_cursor_() as cur:
        cur.execute('SELECT value FROM settings WHERE key = %s', (key,))
        row = cur.fetchone()
        return row['value'] if row else None


def set_setting_(key, value):
    ensure_sheets_exist_()
    with get_conn_() as conn:
        cur = conn.cursor()
        cur.execute(
            'INSERT INTO settings (key, value) VALUES (%s, %s) '
            'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
            (key, value),
        )
        cur.close()