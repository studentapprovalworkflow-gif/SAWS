"""Dashboard aggregation for all three SDMS workflows."""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import config
from auth import ApiError, require_role_
from branches import list_branches_, sort_branch_names_
from db_utils import read_sheet_as_objects_, get_cached_
from filters import (
    get_rejected_roles_,
    is_hof_editable_stage_,
    is_manager_editable_stage_,
    is_admin_rejection_attention_,
    is_scm_editable_stage_,
)


HEAD_OFFICE_STATUSES = {
    config.STATUS_PENDING_HEAD_OFFICE,
    config.STATUS_INACTIVE_PENDING_HEAD_OFFICE,
    config.STATUS_TRANSFER_PENDING_HEAD_OFFICE,
}
ADMIN_STATUSES = {
    config.STATUS_PENDING_ADMIN,
    config.STATUS_INACTIVE_PENDING_ADMIN,
    config.STATUS_TRANSFER_PENDING_ADMIN,
}
REJECTED_STATUSES_BY_WORKFLOW = {
    'Discontinue': {config.STATUS_PENDING_SCM, config.STATUS_PENDING_CORRECTION},
    'Inactive': {config.STATUS_INACTIVE_PENDING_SCM},
    'Transfer': {config.STATUS_TRANSFER_PENDING_SCM},
}


def _parse_dt(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value)[:19])
    except Exception:
        return None


def _parse_audit_dt(value, local_timezone):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(local_timezone)


def _selection_values_(params, plural_key, singular_key, allowed_values=None):
    raw = params.get(plural_key)
    if raw is None:
        raw = params.get(singular_key)
    if raw is None or raw == '':
        return []
    if isinstance(raw, str):
        values = [raw]
    elif isinstance(raw, list):
        values = raw
    else:
        raise ApiError('BAD_REQUEST')

    selected = []
    for value in values:
        if not isinstance(value, str):
            raise ApiError('BAD_REQUEST')
        value = value.strip()
        if not value:
            continue
        if allowed_values is not None and value not in allowed_values:
            raise ApiError('BAD_REQUEST')
        if value not in selected:
            selected.append(value)
    return selected


def _is_selected_branch_(row, branch_keys, require_branch=False):
    if require_branch and not branch_keys:
        return False
    return (
        not branch_keys
        or str(row.get('Branch') or '').strip().casefold() in branch_keys
    )


def _in_date_range(row, date_from=None, date_to=None):
    if not date_from and not date_to:
        return True
    raw = row.get('Entry Date') or row.get('SCM Updated Date') or row.get('Approval Date')
    d = _parse_dt(raw)
    if not d:
        return False
    if date_from and d.date() < datetime.fromisoformat(str(date_from)[:10]).date():
        return False
    if date_to and d.date() > datetime.fromisoformat(str(date_to)[:10]).date():
        return False
    return True


def _short_status_label(workflow_name, status):
    label = config.STATUS_LABELS.get(status, status)
    prefix = f'{workflow_name} - '
    if isinstance(label, str) and label.startswith(prefix):
        return label[len(prefix):]
    return label


def _has_rejection_history_(row):
    return bool(
        row.get('Last Rejected By')
        or row.get('Last Rejection Reason')
        or row.get('Admin Approval') == 'REJECTED'
        or row.get('Head Office Decision') == 'REJECTED'
    )


def _is_rejected_status_(workflow, row):
    status = row.get('Status')
    if status not in REJECTED_STATUSES_BY_WORKFLOW[workflow]:
        return False
    if status == config.STATUS_PENDING_CORRECTION:
        return True
    return _has_rejection_history_(row)


def _rejected_stage_(workflow, row):
    stage = row.get('Last Rejected Stage')
    if stage in ('Admin', 'Head Office'):
        return stage
    if workflow == 'Discontinue' and row.get('Status') == config.STATUS_PENDING_CORRECTION:
        return 'Head Office'

    admin_rejected = row.get('Admin Approval') == 'REJECTED'
    head_office_rejected = row.get('Head Office Decision') == 'REJECTED'
    if admin_rejected != head_office_rejected:
        return 'Admin' if admin_rejected else 'Head Office'
    return None


def _needs_role_attention_(role, workflow, row):
    status = row.get('Status')
    if workflow == 'Discontinue' and status == config.STATUS_PENDING_CORRECTION:
        return role in get_rejected_roles_(row)
    if workflow == 'Discontinue' and is_admin_rejection_attention_(role, row):
        return True
    if (
        workflow in ('Inactive', 'Transfer')
        and role == config.ROLE_SCM
        and _is_rejected_status_(workflow, row)
    ):
        return True
    if _is_rejected_status_(workflow, row):
        return False
    if role == config.ROLE_ADMIN:
        return status in ADMIN_STATUSES
    if role == config.ROLE_HEAD_OFFICE:
        return status in HEAD_OFFICE_STATUSES
    if _has_rejection_history_(row):
        return False
    if role == config.ROLE_SCM:
        return is_scm_editable_stage_(row)
    if role == config.ROLE_HOF:
        return is_hof_editable_stage_(row)
    if role == config.ROLE_MANAGER:
        return is_manager_editable_stage_(row)
    return False


def _is_role_pending_(role, workflow, row):
    if role == config.ROLE_ADMIN:
        return row.get('Status') in ADMIN_STATUSES
    if role == config.ROLE_HEAD_OFFICE:
        return row.get('Status') in HEAD_OFFICE_STATUSES
    return _needs_role_attention_(role, workflow, row)


def get_dashboard_data_(user, params=None):
    params = params or {}
    is_global = user['role'] in config.GLOBAL_VISIBILITY_ROLES
    available_workflows = ('Discontinue', 'Inactive', 'Transfer')
    requested_branches = (
        _selection_values_(params, 'branches', 'branch')
        if is_global else [str(user.get('branch') or '').strip()]
    )
    requested_branches = [branch for branch in requested_branches if branch]
    requested_branch_keys = {branch.casefold() for branch in requested_branches}
    date_from = params.get('dateFrom')
    date_to = params.get('dateTo')
    requested_workflows = _selection_values_(
        params, 'workflows', 'workflow', available_workflows
    )
    selected_workflows = tuple(requested_workflows) if requested_workflows else available_workflows
    cache_key = None if (
        date_from or date_to or requested_workflows or (is_global and requested_branches)
    ) else (
        'dashboard_' + ('ALL' if is_global else str(user.get('branch') or '').strip())
        + '_' + str(user['role'])
    )

    def producer():
        sources = {
            'Discontinue': (read_sheet_as_objects_(config.SHEET_RESPONSE), read_sheet_as_objects_(config.SHEET_COMPLETED),
                            config.STATUS_APPROVED),
            'Inactive': ([r for r in read_sheet_as_objects_(config.SHEET_INACTIVE_RESPONSE)
                          if r.get('Status') != config.STATUS_INACTIVE_CONVERTED],
                         [r for r in read_sheet_as_objects_(config.SHEET_INACTIVE_COMPLETED)
                          if r.get('Status') != config.STATUS_INACTIVE_CONVERTED],
                         config.STATUS_INACTIVE_APPROVED),
            'Transfer': (read_sheet_as_objects_(config.SHEET_TRANSFER_RESPONSE), read_sheet_as_objects_(config.SHEET_TRANSFER_COMPLETED),
                         config.STATUS_TRANSFER_APPROVED),
        }

        def scoped(rows):
            rows = [
                r for r in rows
                if _is_selected_branch_(r, requested_branch_keys, require_branch=not is_global)
            ]
            return [r for r in rows if _in_date_range(r, date_from, date_to)]

        workflow_rows = {}
        for name in selected_workflows:
            active, completed, approved_status = sources[name]
            workflow_rows[name] = (scoped(active), scoped(completed), approved_status)

        active_all = [r for pair in workflow_rows.values() for r in pair[0]]
        completed_all = [r for pair in workflow_rows.values() for r in pair[1]]
        all_rows = active_all + completed_all

        def count_active(name):
            rows = workflow_rows.get(name)
            return len([
                row for row in rows[0]
                if _needs_role_attention_(user['role'], name, row)
            ]) if rows else 0

        def count_pending(name):
            rows = workflow_rows.get(name)
            return len([
                r for r in rows[0]
                if _is_role_pending_(user['role'], name, r)
            ]) if rows else 0

        def count_rejected(name):
            rows = workflow_rows.get(name)
            return len([
                row for row in rows[0] if _is_rejected_status_(name, row)
            ]) if rows else 0

        def count_approved(name):
            rows = workflow_rows.get(name)
            return len(rows[1]) if rows else 0

        cards = {
            'pending': sum(
                count_pending(name)
                for name in selected_workflows
            ),
            'awaitingHeadOffice': len([r for r in active_all if r.get('Status') in (config.STATUS_PENDING_HEAD_OFFICE, config.STATUS_INACTIVE_PENDING_HEAD_OFFICE, config.STATUS_TRANSFER_PENDING_HEAD_OFFICE)]),
            'awaitingAdminApproval': len([r for r in active_all if r.get('Status') in (config.STATUS_PENDING_ADMIN, config.STATUS_INACTIVE_PENDING_ADMIN, config.STATUS_TRANSFER_PENDING_ADMIN)]),
            'approved': len(completed_all),
            'rejected': sum(count_rejected(name) for name in selected_workflows) if is_global else 0,
            'todaysEntries': 0,
            'monthlyEntries': 0,
            'discontinuePending': count_pending('Discontinue'),
            'discontinueApproved': count_approved('Discontinue'),
            'inactivePending': count_pending('Inactive'),
            'inactiveApproved': count_approved('Inactive'),
            'transferPending': count_pending('Transfer'),
            'transferApproved': count_approved('Transfer'),
        }

        today = datetime.now(ZoneInfo(config.APP_TIMEZONE))
        for r in all_rows:
            d = _parse_dt(r.get('Entry Date') or r.get('SCM Updated Date'))
            if d and (d.year, d.month, d.day) == (today.year, today.month, today.day):
                cards['todaysEntries'] += 1
            if d and (d.year, d.month) == (today.year, today.month):
                cards['monthlyEntries'] += 1

        workflow_comparison = []
        for name in selected_workflows:
            active_rows = workflow_rows[name][0]
            workflow_comparison.append({
                'workflow': name,
                'active': count_active(name),
                'pending': sum(
                    1 for row in active_rows
                    if _is_role_pending_(user['role'], name, row)
                ),
                'pendingAdmin': sum(1 for row in active_rows if row.get('Status') in ADMIN_STATUSES),
                'pendingHeadOffice': sum(1 for row in active_rows if row.get('Status') in HEAD_OFFICE_STATUSES),
                'approved': len(workflow_rows[name][1]),
                'rejected': count_rejected(name) if is_global else 0,
                'total': len(active_rows) + len(workflow_rows[name][1]),
            })

        # One breakdown per workflow (not a single mixed list): each
        # workflow's completed rows collapse into a single "Approved" bar,
        # and its active rows are grouped by status label with no workflow
        # prefix (the surrounding chart already says which workflow it is).
        # Sorted highest -> lowest so the frontend can shade bars by rank.
        status_distribution = {}
        for name in available_workflows:
            active, completed, _ = workflow_rows.get(name, ([], [], None))
            counts = defaultdict(int)
            counts['Approved'] = len(completed)
            for r in active:
                counts[_short_status_label(name, r.get('Status'))] += 1
            status_distribution[name] = sorted(
                ({'status': k, 'count': v} for k, v in counts.items() if v > 0),
                key=lambda item: item['count'],
                reverse=True,
            )

        branch_comparison = []
        if is_global:
            branch_counts = defaultdict(lambda: {'pending': 0, 'approved': 0, 'total': 0})
            for name in selected_workflows:
                active, completed, _ = sources[name]
                rows = active + completed
                if date_from or date_to:
                    rows = [r for r in rows if _in_date_range(r, date_from, date_to)]
                for r in rows:
                    b = r.get('Branch') or 'Unknown'
                    branch_counts[b]['total'] += 1
                    if _is_role_pending_(user['role'], name, r):
                        branch_counts[b]['pending'] += 1
                    else:
                        branch_counts[b]['approved'] += 1
            branch_comparison = [{'branch': b, **v} for b, v in sorted(branch_counts.items())]

        monthly_trend = build_date_trend_(all_rows, 'Entry Date', 12, 'month')
        monthly_branch_counts = defaultdict(int)
        for name in selected_workflows:
            active, completed, _ = sources[name]
            for row in active + completed:
                branch = str(row.get('Branch') or 'Unknown').strip() or 'Unknown'
                if not _is_selected_branch_(
                    {'Branch': branch}, requested_branch_keys, require_branch=not is_global
                ):
                    continue
                if not _in_date_range(row, date_from, date_to):
                    continue
                entry_date = _parse_dt(row.get('Entry Date'))
                if not entry_date:
                    continue
                if (entry_date.year, entry_date.month) == (today.year, today.month):
                    monthly_branch_counts[branch] += 1

        local_timezone = ZoneInfo(config.BACKUP_TIMEZONE)
        today_local = datetime.now(local_timezone).date()
        daily_branch_counts = defaultdict(int)
        tracked_actions = {'CREATE', 'UPDATE', 'STAGE_TRANSITION'}
        if is_global:
            for log in read_sheet_as_objects_(config.SHEET_AUDITLOGS):
                action = str(log.get('Action') or '').strip().upper()
                branch = str(log.get('Branch') or '').strip()
                if action not in tracked_actions or not branch:
                    continue
                branch_key = ' '.join(branch.replace('_', ' ').replace('-', ' ').upper().split())
                if branch_key in {'HEAD OFFICE', 'UNKNOWN'}:
                    continue
                if not _is_selected_branch_(
                    {'Branch': branch}, requested_branch_keys
                ):
                    continue

                activity_time = _parse_audit_dt(log.get('Timestamp'), local_timezone)
                if not activity_time or activity_time.date() != today_local:
                    continue
                daily_branch_counts[branch] += 1

        def empty_branch_workflow_count():
            counts = {
                'active': 0, 'approved': 0, 'rejected': 0, 'total': 0,
                'monthlyActive': 0, 'monthlyApproved': 0,
                'monthlyRejected': 0, 'monthlyTotal': 0,
            }
            if user['role'] == config.ROLE_HEAD_OFFICE:
                counts.update({
                    'adminActive': 0,
                    'headOfficeActive': 0,
                    'monthlyAdminActive': 0,
                    'monthlyHeadOfficeActive': 0,
                    'adminRejected': 0,
                    'headOfficeRejected': 0,
                    'monthlyAdminRejected': 0,
                    'monthlyHeadOfficeRejected': 0,
                })
            return counts

        branch_workflow_counts = defaultdict(
            lambda: defaultdict(empty_branch_workflow_count)
        )
        for name in selected_workflows:
            active, completed, _ = workflow_rows[name]
            for row in active:
                branch = str(row.get('Branch') or 'Unknown').strip() or 'Unknown'
                branch_workflow_count = branch_workflow_counts[branch][name]
                if _needs_role_attention_(user['role'], name, row):
                    branch_workflow_count['active'] += 1
                status = row.get('Status')
                if user['role'] == config.ROLE_HEAD_OFFICE:
                    if status in ADMIN_STATUSES:
                        branch_workflow_count['adminActive'] += 1
                    if status in HEAD_OFFICE_STATUSES:
                        branch_workflow_count['headOfficeActive'] += 1
                is_rejected = _is_rejected_status_(name, row)
                if is_rejected:
                    branch_workflow_count['rejected'] += 1
                    if user['role'] == config.ROLE_HEAD_OFFICE:
                        rejected_stage = _rejected_stage_(name, row)
                        rejected_count_key = {
                            'Admin': 'adminRejected',
                            'Head Office': 'headOfficeRejected',
                        }.get(rejected_stage)
                        if rejected_count_key:
                            branch_workflow_count[rejected_count_key] += 1
                branch_workflow_count['total'] += 1
                entry_date = _parse_dt(
                    row.get('Entry Date') or row.get('SCM Updated Date')
                )
                if entry_date and (entry_date.year, entry_date.month) == (today.year, today.month):
                    if _needs_role_attention_(user['role'], name, row):
                        branch_workflow_count['monthlyActive'] += 1
                    if user['role'] == config.ROLE_HEAD_OFFICE:
                        if status in ADMIN_STATUSES:
                            branch_workflow_count['monthlyAdminActive'] += 1
                        if status in HEAD_OFFICE_STATUSES:
                            branch_workflow_count['monthlyHeadOfficeActive'] += 1
                    if is_rejected:
                        branch_workflow_count['monthlyRejected'] += 1
                        if user['role'] == config.ROLE_HEAD_OFFICE:
                            monthly_rejected_count_key = {
                                'Admin': 'monthlyAdminRejected',
                                'Head Office': 'monthlyHeadOfficeRejected',
                            }.get(rejected_stage)
                            if monthly_rejected_count_key:
                                branch_workflow_count[monthly_rejected_count_key] += 1
                    branch_workflow_count['monthlyTotal'] += 1
            for row in completed:
                branch = str(row.get('Branch') or 'Unknown').strip() or 'Unknown'
                branch_workflow_count = branch_workflow_counts[branch][name]
                branch_workflow_count['approved'] += 1
                branch_workflow_count['total'] += 1
                entry_date = _parse_dt(
                    row.get('Entry Date') or row.get('Approval Date')
                    or row.get('SCM Updated Date')
                )
                if entry_date and (entry_date.year, entry_date.month) == (today.year, today.month):
                    branch_workflow_count['monthlyApproved'] += 1
                    branch_workflow_count['monthlyTotal'] += 1

        branch_names = set(branch_workflow_counts)
        if is_global and not requested_branches:
            branch_names.update(
                str(branch.get('name') or '').strip()
                for branch in list_branches_(False)
                if str(branch.get('name') or '').strip()
            )
        else:
            branch_names.update(requested_branches)
        branch_workflow_count = [
            {'branch': branch, 'workflows': {
                name: branch_workflow_counts.get(branch, {}).get(
                    name, empty_branch_workflow_count()
                )
                for name in selected_workflows
            }}
            for branch in sort_branch_names_(branch_names)
        ]

        daily_branch_count = [
            {'branch': branch, 'count': count}
            for branch, count in sorted(
                daily_branch_counts.items(),
                key=lambda item: (-item[1], item[0]),
            )
        ]
        monthly_branch_names = set(monthly_branch_counts)
        if is_global and not requested_branches:
            monthly_branch_names.update(
                str(branch.get('name') or '').strip()
                for branch in list_branches_(False)
                if str(branch.get('name') or '').strip()
            )
        else:
            monthly_branch_names.update(requested_branches)
        monthly_branch_count = [
            {'branch': branch, 'count': monthly_branch_counts.get(branch, 0)}
            for branch in sorted(
                monthly_branch_names,
                key=lambda branch: (-monthly_branch_counts.get(branch, 0), branch),
            )
            if monthly_branch_counts.get(branch, 0) > 0
        ]

        return {
            'scope': {
                'branch': ', '.join(requested_branches) if requested_branches else 'All branches',
                'global': is_global,
            },
            'cards': cards,
            'charts': {
                'monthlyTrend': monthly_trend,
                'dailyBranchCount': daily_branch_count,
                'branchWorkflowCount': branch_workflow_count,
                'monthlyBranchCount': monthly_branch_count,
                'branchComparison': branch_comparison,
                'statusDistribution': status_distribution,
                'workflowComparison': workflow_comparison,
            },
        }

    return get_cached_(cache_key, config.DASHBOARD_CACHE_TTL_SECONDS, producer) if cache_key else producer()


def get_dashboard_rows_(user, params=None):
    """Return rows represented by a dashboard KPI or status distribution."""
    params = params or {}
    metric = str(params.get('metric') or '')
    supported_metrics = {
        'pending', 'awaitingHeadOffice', 'awaitingAdminApproval', 'approved',
        'rejected', 'todaysEntries', 'monthlyEntries', 'statusDistribution',
        'branchActivity', 'branchWorkflow',
    }
    if metric not in supported_metrics:
        raise ApiError('BAD_REQUEST')
    if metric == 'rejected' and user['role'] not in config.GLOBAL_VISIBILITY_ROLES:
        raise ApiError('AUTH_FORBIDDEN')

    is_global = user['role'] in config.GLOBAL_VISIBILITY_ROLES
    requested_branches = (
        _selection_values_(params, 'branches', 'branch')
        if is_global else [str(user.get('branch') or '').strip()]
    )
    requested_branches = [branch for branch in requested_branches if branch]
    requested_branch_keys = {branch.casefold() for branch in requested_branches}
    available_workflows = ('Discontinue', 'Inactive', 'Transfer')
    requested_workflows = _selection_values_(
        params, 'workflows', 'workflow', available_workflows
    )
    selected_workflows = tuple(requested_workflows) if requested_workflows else available_workflows
    requested_workflow = str(params.get('workflow') or '').strip()
    requested_status = str(params.get('status') or '').strip()
    requested_category = str(params.get('category') or '').strip()
    if metric == 'branchWorkflow' and requested_category not in {
        'active', 'adminActive', 'headOfficeActive', 'approved',
        'adminRejected', 'headOfficeRejected',
    }:
        raise ApiError('BAD_REQUEST')
    if metric == 'branchWorkflow':
        head_office_categories = {
            'adminActive', 'headOfficeActive', 'adminRejected', 'headOfficeRejected',
        }
        if (
            (user['role'] == config.ROLE_HEAD_OFFICE and requested_category == 'active')
            or (
                user['role'] != config.ROLE_HEAD_OFFICE
                and requested_category in head_office_categories
            )
        ):
            raise ApiError('AUTH_FORBIDDEN')
    if requested_workflow and requested_workflow not in available_workflows:
        raise ApiError('BAD_REQUEST')
    if metric == 'statusDistribution' and (not requested_workflow or not requested_status):
        raise ApiError('BAD_REQUEST')

    if metric == 'branchActivity':
        require_role_(user, config.GLOBAL_VISIBILITY_ROLES)
        if len(requested_branches) != 1:
            raise ApiError('BAD_REQUEST')
        local_timezone = ZoneInfo(config.BACKUP_TIMEZONE)
        today_local = datetime.now(local_timezone).date()
        activity_rows = []
        tracked_actions = {'CREATE', 'UPDATE', 'STAGE_TRANSITION'}
        for log in read_sheet_as_objects_(config.SHEET_AUDITLOGS):
            action = str(log.get('Action') or '').strip().upper()
            branch = str(log.get('Branch') or '').strip()
            branch_key = ' '.join(branch.replace('_', ' ').replace('-', ' ').upper().split())
            if (
                action not in tracked_actions
                or not branch
                or branch_key in {'HEAD OFFICE', 'UNKNOWN'}
                or branch.casefold() not in requested_branch_keys
            ):
                continue
            activity_time = _parse_audit_dt(log.get('Timestamp'), local_timezone)
            if not activity_time or activity_time.date() != today_local:
                continue
            activity_rows.append({
                'timestamp': activity_time.isoformat(timespec='seconds'),
                'userEmail': str(log.get('User Email') or ''),
                'action': action,
                'details': str(log.get('Details') or ''),
                'branch': branch,
            })
        activity_rows.sort(key=lambda row: row['timestamp'], reverse=True)
        return {'total': len(activity_rows), 'rows': activity_rows}

    head_office_statuses = HEAD_OFFICE_STATUSES
    admin_statuses = ADMIN_STATUSES
    today = datetime.now(ZoneInfo(config.APP_TIMEZONE))
    rows = []
    sources = {
        'Discontinue': (config.SHEET_RESPONSE, config.SHEET_COMPLETED),
        'Inactive': (config.SHEET_INACTIVE_RESPONSE, config.SHEET_INACTIVE_COMPLETED),
        'Transfer': (config.SHEET_TRANSFER_RESPONSE, config.SHEET_TRANSFER_COMPLETED),
    }
    workflows_to_load = (
        (requested_workflow,) if metric == 'statusDistribution'
        else selected_workflows
    )
    if metric == 'branchWorkflow' and len(requested_branches) != 1:
        raise ApiError('BAD_REQUEST')
    for workflow in workflows_to_load:
        active_sheet, completed_sheet = sources[workflow]
        active = read_sheet_as_objects_(active_sheet)
        completed = read_sheet_as_objects_(completed_sheet)
        if workflow == 'Inactive':
            active = [row for row in active if row.get('Status') != config.STATUS_INACTIVE_CONVERTED]
            completed = [row for row in completed if row.get('Status') != config.STATUS_INACTIVE_CONVERTED]
        scoped_rows = []
        if metric == 'branchWorkflow':
            category = requested_category
            if category == 'approved':
                scoped_rows = [(row, 'completed') for row in completed]
            else:
                scoped_rows = [(row, 'active') for row in active]
        elif metric == 'approved':
            scoped_rows = [(row, 'completed') for row in completed]
        elif metric == 'statusDistribution':
            source_rows = completed if requested_status == 'Approved' else active
            sheet = 'completed' if requested_status == 'Approved' else 'active'
            scoped_rows = [(row, sheet) for row in source_rows]
        elif metric in ('todaysEntries', 'monthlyEntries'):
            scoped_rows = [(row, 'active') for row in active] + [(row, 'completed') for row in completed]
        else:
            scoped_rows = [(row, 'active') for row in active]

        for row, sheet in scoped_rows:
            if not _is_selected_branch_(row, requested_branch_keys, require_branch=not is_global):
                continue
            if not _in_date_range(row, params.get('dateFrom'), params.get('dateTo')):
                continue

            status = row.get('Status')
            if metric == 'branchWorkflow':
                if category == 'active' and not _needs_role_attention_(user['role'], workflow, row):
                    continue
                if category == 'adminActive' and status not in ADMIN_STATUSES:
                    continue
                if category == 'headOfficeActive' and status not in HEAD_OFFICE_STATUSES:
                    continue
                if category in ('adminRejected', 'headOfficeRejected'):
                    if not _is_rejected_status_(workflow, row):
                        continue
                    rejected_stage = _rejected_stage_(workflow, row)
                    if rejected_stage != ('Admin' if category == 'adminRejected' else 'Head Office'):
                        continue
                if params.get('monthly'):
                    date_value = row.get('Entry Date') or (
                        row.get('Approval Date') if sheet == 'completed' else None
                    ) or row.get('SCM Updated Date')
                    chart_date = _parse_dt(date_value)
                    if not chart_date or (chart_date.year, chart_date.month) != (today.year, today.month):
                        continue
            if metric == 'statusDistribution':
                chart_status = 'Approved' if sheet == 'completed' else _short_status_label(workflow, status)
                if chart_status != requested_status:
                    continue
            if metric == 'pending' and not _is_role_pending_(user['role'], workflow, row):
                continue
            if metric == 'awaitingHeadOffice' and status not in head_office_statuses:
                continue
            if metric == 'awaitingAdminApproval' and status not in admin_statuses:
                continue
            if metric == 'rejected' and not _is_rejected_status_(workflow, row):
                continue
            if metric in ('todaysEntries', 'monthlyEntries'):
                entry_date = _parse_dt(row.get('Entry Date') or row.get('SCM Updated Date'))
                if not entry_date:
                    continue
                if metric == 'todaysEntries' and (entry_date.year, entry_date.month, entry_date.day) != (today.year, today.month, today.day):
                    continue
                if metric == 'monthlyEntries' and (entry_date.year, entry_date.month) != (today.year, today.month):
                    continue

            rows.append({
                'slNo': row.get('Sl No', ''),
                'mid': row.get('MID', ''),
                'studentName': row.get('Student Name', ''),
                'branch': row.get('Branch') or 'Unknown',
                'workflow': workflow,
                'currentStatus': config.STATUS_LABELS.get(status, status or ''),
                'tab': sheet,
            })

    return {'total': len(rows), 'rows': rows}


def get_dashboard_export_data_(user, params=None):
    """Return filtered workflow records for role-appropriate dashboard exports."""
    params = params or {}
    allowed_roles = (config.ROLE_SCM, config.ROLE_HEAD_OFFICE, config.ROLE_ADMIN)
    require_role_(user, allowed_roles)

    is_global = user['role'] in config.GLOBAL_VISIBILITY_ROLES
    requested_branches = (
        _selection_values_(params, 'branches', 'branch')
        if is_global else [str(user.get('branch') or '').strip()]
    )
    requested_branches = [branch for branch in requested_branches if branch]
    requested_branch_keys = {branch.casefold() for branch in requested_branches}
    available_workflows = ('Discontinue', 'Inactive', 'Transfer')
    requested_workflows = _selection_values_(
        params, 'workflows', 'workflow', available_workflows
    )

    columns = [
        'Workflow', 'Record Set', 'Status', 'Sl No', 'Branch', 'MID', 'Student Name',
        'Batch Name', 'Faculty Name', 'Phone Number 1', 'Phone Number 2', 'Phone Number 3',
        'Total Billed', 'Total Paid', 'Arrear', 'Last Present Day', 'Days Since Present',
        'Entry Date', 'SCM Updated Date', 'HOF Updated Date', 'Manager Updated Date',
        'Head Office Decision', 'Head Office Name', 'Head Office Date',
        'Admin Approval', 'Admin Name', 'Approval Date',
        'Inactive From', 'Inactive To', 'Discontinue Converted Date', 'Transfer To Branch',
        'Last Rejected By', 'Last Rejected Stage', 'Last Rejected Date', 'Rejected Roles',
    ]
    reason_columns = (
        'Reason (SCM)', 'Reason (HOF)', 'Reason (Manager)', 'Reason',
        'Last Rejection Reason',
    )
    can_view_reasons = user['role'] in (config.ROLE_ADMIN, config.ROLE_HEAD_OFFICE)
    if can_view_reasons:
        columns.extend(reason_columns)
    else:
        columns = [column for column in columns if column not in reason_columns]

    sources = {
        'Discontinue': (config.SHEET_RESPONSE, config.SHEET_COMPLETED),
        'Inactive': (config.SHEET_INACTIVE_RESPONSE, config.SHEET_INACTIVE_COMPLETED),
        'Transfer': (config.SHEET_TRANSFER_RESPONSE, config.SHEET_TRANSFER_COMPLETED),
    }
    conversion_dates = {}
    for inactive_row in read_sheet_as_objects_(config.SHEET_INACTIVE_COMPLETED):
        converted_mid = str(inactive_row.get('Converted To Discontinue MID') or '').strip()
        if converted_mid and inactive_row.get('Converted Date'):
            conversion_dates[converted_mid] = {
                'Inactive From': inactive_row.get('Last Present Day') or '',
                'Inactive To': inactive_row.get('Approval Date') or '',
                'Discontinue Converted Date': inactive_row.get('Converted Date') or '',
            }

    workflows = tuple(requested_workflows) if requested_workflows else available_workflows
    rows = []
    for workflow in workflows:
        active_sheet, completed_sheet = sources[workflow]
        active_rows = read_sheet_as_objects_(active_sheet)
        completed_rows = read_sheet_as_objects_(completed_sheet)
        if workflow == 'Inactive':
            active_rows = [row for row in active_rows if row.get('Status') != config.STATUS_INACTIVE_CONVERTED]
            completed_rows = [row for row in completed_rows if row.get('Status') != config.STATUS_INACTIVE_CONVERTED]

        for record_set, source_rows in (('Active', active_rows), ('Approved', completed_rows)):
            for record in source_rows:
                if not _is_selected_branch_(
                    record, requested_branch_keys, require_branch=not is_global
                ):
                    continue
                if not _in_date_range(record, params.get('dateFrom'), params.get('dateTo')):
                    continue

                row = {
                    field: record.get(field, '')
                    for field in columns
                    if field not in ('Workflow', 'Record Set', 'Status')
                }
                if not can_view_reasons:
                    for field in reason_columns:
                        row.pop(field, None)
                row['Workflow'] = workflow
                row['Record Set'] = record_set
                status = record.get('Status')
                row['Status'] = config.STATUS_LABELS.get(status, status or '')
                if workflow == 'Discontinue':
                    conversion = conversion_dates.get(str(record.get('MID') or '').strip(), {})
                    for field, value in conversion.items():
                        if not row.get(field):
                            row[field] = value
                rows.append(row)

    return {'columns': columns, 'rows': rows}


def get_dashboard_conversion_report_(user, params=None):
    """Return branch-level conversion rates for approved inactive records."""
    params = params or {}
    allowed_roles = (config.ROLE_SCM, config.ROLE_HEAD_OFFICE, config.ROLE_ADMIN)
    require_role_(user, allowed_roles)

    is_global = user['role'] in config.GLOBAL_VISIBILITY_ROLES
    requested_branches = (
        _selection_values_(params, 'branches', 'branch')
        if is_global else [str(user.get('branch') or '').strip()]
    )
    requested_branch_keys = {
        branch.casefold() for branch in requested_branches if branch
    }

    branch_counts = defaultdict(lambda: {'approved': 0, 'converted': 0})
    for row in read_sheet_as_objects_(config.SHEET_INACTIVE_COMPLETED):
        status = row.get('Status')
        if status not in (config.STATUS_INACTIVE_APPROVED, config.STATUS_INACTIVE_CONVERTED):
            continue
        if not _is_selected_branch_(
            row, requested_branch_keys, require_branch=not is_global
        ):
            continue
        if not _in_date_range(row, params.get('dateFrom'), params.get('dateTo')):
            continue

        branch = str(row.get('Branch') or '').strip() or 'Unknown'
        branch_counts[branch]['approved'] += 1
        if status == config.STATUS_INACTIVE_CONVERTED:
            branch_counts[branch]['converted'] += 1

    columns = [
        'Area / Branch',
        'Approved Inactive Records',
        'Converted to Discontinue',
        'Not Converted',
        'Conversion Rate',
    ]
    rows = []
    for branch in sorted(branch_counts):
        counts = branch_counts[branch]
        approved = counts['approved']
        converted = counts['converted']
        rows.append({
            'Area / Branch': branch,
            'Approved Inactive Records': approved,
            'Converted to Discontinue': converted,
            'Not Converted': approved - converted,
            'Conversion Rate': converted / approved if approved else None,
        })

    return {'columns': columns, 'rows': rows}


def build_date_trend_(rows, date_field, num_buckets, granularity):
    buckets = defaultdict(int)
    def key_for(d):
        return d.strftime('%Y-%m-%d') if granularity == 'day' else d.strftime('%Y-%m')
    for r in rows:
        dd = _parse_dt(r.get(date_field))
        if dd:
            buckets[key_for(dd)] += 1
    out = []
    now = datetime.now(ZoneInfo(config.APP_TIMEZONE))
    for i in range(num_buckets - 1, -1, -1):
        if granularity == 'day':
            d = now - timedelta(days=i)
        else:
            month = now.month - i
            year = now.year
            while month <= 0:
                month += 12
                year -= 1
            d = now.replace(year=year, month=month, day=1)
        key = key_for(d)
        out.append({'label': key, 'count': buckets.get(key, 0)})
    return out