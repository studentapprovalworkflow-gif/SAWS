import unittest
from contextlib import ExitStack
from unittest.mock import patch

import config
import filters
import inactive
import students
import transfer
from auth import ApiError
from rejection_history import get_rejection_history_, record_rejection_


class RejectionHistoryTests(unittest.TestCase):
    def setUp(self):
        self.legacy_row = {
            'Last Rejection Reason': 'First rejection',
            'Last Rejected By': 'Previous Reviewer',
            'Last Rejected Stage': 'Head Office',
            'Last Rejected Date': '2026-01-02T03:04:05+00:00',
        }

    def test_existing_last_rejection_becomes_first_history_entry(self):
        self.assertEqual(get_rejection_history_(self.legacy_row), [{
            'rejectedAt': '2026-01-02T03:04:05+00:00',
            'rejectedBy': 'Previous Reviewer',
            'rejectedRole': 'Head Office',
            'reason': 'First rejection',
        }])

    def test_new_rejection_appends_without_mutating_previous_history(self):
        original = {
            'Rejection History': [{
                'rejectedAt': '2026-01-02T03:04:05+00:00',
                'rejectedBy': 'Previous Reviewer',
                'rejectedRole': 'Head Office',
                'reason': 'First rejection',
            }],
        }

        updated = record_rejection_(
            original, 'Admin User', config.ROLE_ADMIN, 'Second rejection',
            '2026-02-03T04:05:06+00:00',
        )

        self.assertEqual(len(updated), 2)
        self.assertEqual(updated[-1]['reason'], 'Second rejection')
        self.assertEqual(len(original['Rejection History']), 1)

    def test_each_rejection_handler_persists_previous_and_new_events(self):
        cases = [
            (
                students, 'head_office_reject_', 'find_response_row_by_mid_',
                config.STATUS_PENDING_HEAD_OFFICE, config.ROLE_HEAD_OFFICE,
                (
                    'MID-1',
                    {'SCM': 'SCM reason', 'HOF': 'HOF reason', 'Manager': 'Manager reason'},
                    ['SCM', 'HOF', 'Manager'],
                    '',
                ),
                ['SCM', 'HOF', 'Manager'],
            ),
            (
                students, 'reject_student_entry_', 'find_response_row_by_mid_',
                config.STATUS_PENDING_ADMIN, config.ROLE_ADMIN,
                ('MID-1', 'Second rejection', ''), None,
            ),
            (
                inactive, 'head_office_reject_inactive_', '_find_active_',
                config.STATUS_INACTIVE_PENDING_HEAD_OFFICE, config.ROLE_HEAD_OFFICE,
                ('MID-1', 'Second rejection', ''), ['SCM'],
            ),
            (
                inactive, 'admin_reject_inactive_', '_find_active_',
                config.STATUS_INACTIVE_PENDING_ADMIN, config.ROLE_ADMIN,
                ('MID-1', 'Second rejection', ''), None,
            ),
            (
                transfer, 'head_office_reject_transfer_', '_find_active_',
                config.STATUS_TRANSFER_PENDING_HEAD_OFFICE, config.ROLE_HEAD_OFFICE,
                ('MID-1', 'Second rejection', ''), ['SCM'],
            ),
            (
                transfer, 'admin_reject_transfer_', '_find_active_',
                config.STATUS_TRANSFER_PENDING_ADMIN, config.ROLE_ADMIN,
                ('MID-1', 'Second rejection', ''), None,
            ),
        ]

        for module, handler_name, lookup_name, status, role, args, for_roles in cases:
            with self.subTest(handler=handler_name, role=role):
                row = dict(self.legacy_row)
                row.update({
                    '__row': 1,
                    'MID': 'MID-1',
                    'Branch': 'ALPHA',
                    'Status': status,
                })
                user = {
                    'role': role,
                    'branch': 'HEAD OFFICE' if role == config.ROLE_HEAD_OFFICE else 'ALPHA',
                    'email': 'reviewer@example.test',
                    'name': 'Current Reviewer',
                }

                with ExitStack() as stack:
                    stack.enter_context(patch.object(module, lookup_name, return_value=row))
                    update = stack.enter_context(patch.object(module, 'update_row_fields_'))
                    stack.enter_context(patch.object(module, 'log_audit_'))
                    stack.enter_context(patch.object(module, 'invalidate_cache_'))
                    stack.enter_context(patch.object(module, 'now_iso_', return_value='2026-02-03T04:05:06+00:00'))
                    if module is students:
                        stack.enter_context(patch.object(module, 'log_stage_transition_'))

                    getattr(module, handler_name)(user, *args)

                history = update.call_args[0][2][config.REJECTION_HISTORY_COLUMN]
                self.assertEqual(history[0]['reason'], 'First rejection')
                self.assertEqual(history[-1]['rejectedBy'], 'Current Reviewer')
                self.assertEqual(history[-1]['rejectedRole'], role)
                self.assertEqual(history[-1].get('forRoles'), for_roles)
                if handler_name == 'head_office_reject_':
                    self.assertEqual(
                        history[-1]['reasonsByRole'],
                        {'SCM': 'SCM reason', 'HOF': 'HOF reason', 'Manager': 'Manager reason'},
                    )
                else:
                    self.assertEqual(history[-1]['reason'], 'Second rejection')

    def test_head_office_rejection_requires_a_reason_for_each_selected_role(self):
        row = dict(self.legacy_row)
        row.update({
            '__row': 1,
            'MID': 'MID-1',
            'Branch': 'ALPHA',
            'Status': config.STATUS_PENDING_HEAD_OFFICE,
        })
        user = {
            'role': config.ROLE_HEAD_OFFICE,
            'branch': 'HEAD OFFICE',
            'email': 'office@example.test',
            'name': 'Head Office User',
        }

        with (
            patch.object(students, 'find_response_row_by_mid_', return_value=row),
            patch.object(students, 'update_row_fields_') as update,
        ):
            with self.assertRaises(ApiError):
                students.head_office_reject_(
                    user, 'MID-1', {'SCM': 'Correct SCM reason'}, ['SCM', 'HOF'], ''
                )
        update.assert_not_called()

    def test_rejection_history_is_visible_to_every_discontinue_role(self):
        row = dict(self.legacy_row)
        row.update({
            'Sl No': 1,
            'Branch': 'ALPHA',
            'MID': 'MID-1',
            'Student Name': 'Student One',
            'Status': config.STATUS_PENDING_SCM,
            'Rejected Roles': 'SCM',
            'Rejection History': '',
        })

        for role in config.VALID_ROLES:
            with self.subTest(role=role):
                result = filters.filter_student_row_for_role_(
                    row, {'role': role, 'branch': 'ALPHA'}
                )
                self.assertEqual(len(result[config.REJECTION_HISTORY_COLUMN]), 1)
                self.assertEqual(
                    result[config.REJECTION_HISTORY_COLUMN][0]['reason'],
                    'First rejection',
                )
                self.assertEqual(
                    result[config.REJECTION_HISTORY_COLUMN][0].get('forRoles'),
                    [config.ROLE_SCM],
                )
                self.assertEqual(
                    result[config.REJECTION_HISTORY_COLUMN][0].get('forRoles'),
                    [config.ROLE_SCM],
                )

    def test_role_specific_rejection_reasons_are_only_visible_to_selected_roles(self):
        row = dict(self.legacy_row)
        row.update({
            'Sl No': 1,
            'Branch': 'ALPHA',
            'MID': 'MID-1',
            'Student Name': 'Student One',
            'Status': config.STATUS_PENDING_CORRECTION,
            'Rejected Roles': 'SCM,HOF',
            'Rejection History': [{
                'rejectedAt': '2026-02-03T04:05:06+00:00',
                'rejectedBy': 'Office User',
                'rejectedRole': 'Head Office',
                'forRoles': ['SCM', 'HOF'],
                'reason': 'Role-specific feedback was provided.',
                'reasonsByRole': {
                    'SCM': 'Correct the SCM reason.',
                    'HOF': 'Clarify the HOF reason.',
                },
            }],
        })

        results = {
            role: filters.filter_student_row_for_role_(
                row, {'role': role, 'branch': 'ALPHA'}
            )[config.REJECTION_HISTORY_COLUMN]
            for role in config.VALID_ROLES
        }

        self.assertEqual(results[config.ROLE_SCM][0]['reason'], 'Correct the SCM reason.')
        self.assertNotIn('reasonsByRole', results[config.ROLE_SCM][0])
        self.assertEqual(results[config.ROLE_HOF][0]['reason'], 'Clarify the HOF reason.')
        self.assertNotIn('reasonsByRole', results[config.ROLE_HOF][0])
        self.assertEqual(results[config.ROLE_MANAGER], [])
        for role in (config.ROLE_ADMIN, config.ROLE_HEAD_OFFICE):
            self.assertEqual(
                results[role][0]['reasonsByRole'],
                row[config.REJECTION_HISTORY_COLUMN][0]['reasonsByRole'],
            )

    def test_inactive_and_transfer_serializers_include_legacy_history(self):
        user = {'role': config.ROLE_SCM, 'branch': 'ALPHA'}
        rows = (
            (inactive, config.STATUS_INACTIVE_PENDING_SCM),
            (transfer, config.STATUS_TRANSFER_PENDING_SCM),
        )

        for module, status in rows:
            with self.subTest(workflow=module.__name__):
                row = dict(self.legacy_row)
                row.update({
                    'Branch': 'ALPHA',
                    'Status': status,
                    config.REJECTION_HISTORY_COLUMN: '',
                })
                result = module._serialize_(row, user)
                self.assertEqual(
                    result[config.REJECTION_HISTORY_COLUMN][0]['reason'],
                    'First rejection',
                )


if __name__ == '__main__':
    unittest.main()
