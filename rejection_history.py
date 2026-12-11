"""Helpers for keeping an append-only history of workflow rejections."""


def get_rejection_history_(row, default_for_roles=None):
    history = row.get('Rejection History')
    if history is None or history == '':
        history = []
    if not isinstance(history, list):
        raise ValueError('Stored rejection history must be a list')

    if history:
        if any(not isinstance(event, dict) for event in history):
            raise ValueError('Stored rejection history entries must be objects')
        events = [dict(event) for event in history]
        stored_roles = row.get('Rejected Roles')
        last_roles = (
            [role.strip() for role in stored_roles.split(',') if role.strip()]
            if isinstance(stored_roles, str) and stored_roles
            else default_for_roles or []
        )
        for event in events:
            is_latest_rejection = (
                event.get('rejectedAt') == (row.get('Last Rejected Date') or '')
                and event.get('rejectedBy') == (row.get('Last Rejected By') or '')
                and event.get('rejectedRole') == (row.get('Last Rejected Stage') or '')
                and event.get('reason') == (row.get('Last Rejection Reason') or '')
            )
            if (
                event.get('rejectedRole') == 'Head Office'
                and 'forRoles' not in event
                and last_roles
                and (default_for_roles or is_latest_rejection)
            ):
                event['forRoles'] = last_roles
        return events

    if row.get('Last Rejection Reason'):
        event = {
            'rejectedAt': row.get('Last Rejected Date') or '',
            'rejectedBy': row.get('Last Rejected By') or '',
            'rejectedRole': row.get('Last Rejected Stage') or '',
            'reason': row.get('Last Rejection Reason') or '',
        }
        if event['rejectedRole'] == 'Head Office':
            stored_roles = row.get('Rejected Roles')
            for_roles = (
                [role.strip() for role in stored_roles.split(',') if role.strip()]
                if isinstance(stored_roles, str) and stored_roles
                else default_for_roles or []
            )
            if for_roles:
                event['forRoles'] = for_roles
        return [event]

    return []


def record_rejection_(
    row, rejected_by, rejected_role, reason, rejected_at,
    for_roles=None, default_for_roles=None, reasons_by_role=None,
):
    history = get_rejection_history_(row, default_for_roles)
    event = {
        'rejectedAt': rejected_at,
        'rejectedBy': rejected_by,
        'rejectedRole': rejected_role,
        'reason': reason,
    }
    if for_roles:
        event['forRoles'] = list(for_roles)
    if reasons_by_role:
        event['reasonsByRole'] = dict(reasons_by_role)
    history.append(event)
    return history
