import unittest
from unittest.mock import patch

import config
import filters
import inactive
import transfer


class RejectionVisibilityTests(unittest.TestCase):
    def setUp(self):
        self.user = {
            'role': config.ROLE_SCM,
            'branch': 'ALPHA',
            'email': 'scm@example.test',
            'name': 'Branch SCM',
        }

    def test_discontinue_rejection_details_are_visible_to_every_role(self):
        row = {column: '' for column in config.STUDENT_COLUMNS}
        row.update({
            'Branch': 'ALPHA',
            'Status': config.STATUS_PENDING_CORRECTION,
            'Rejected Roles': 'HOF',
            'Last Rejection Reason': 'Please correct the submitted reason.',
            'Last Rejected By': 'Office User',
            'Last Rejected Stage': 'Head Office',
            'Last Rejected Date': '2026-11-30',
        })

        for role in config.VALID_ROLES:
            with self.subTest(role=role):
                result = filters.filter_student_row_for_role_(
                    row, {'role': role, 'branch': 'ALPHA'}
                )
                self.assertEqual(result['Last Rejection Reason'], row['Last Rejection Reason'])
                self.assertEqual(result['Last Rejected By'], row['Last Rejected By'])
                self.assertEqual(result['Last Rejected Stage'], row['Last Rejected Stage'])
                self.assertEqual(
                    result[config.REJECTION_HISTORY_COLUMN][0]['reason'],
                    row['Last Rejection Reason'],
                )
                if role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER):
                    self.assertEqual(
                        result['Awaiting My Action'],
                        role == config.ROLE_HOF,
                    )

    def test_admin_rejection_needs_attention_is_marked_for_all_three_roles(self):
        row = {column: '' for column in config.STUDENT_COLUMNS}
        row.update({
            'Branch': 'ALPHA',
            'Status': config.STATUS_PENDING_SCM,
            'Last Rejection Reason': 'All reasons must be re-entered.',
            'Last Rejected By': 'Admin User',
            'Last Rejected Stage': 'Admin',
        })

        for role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER):
            with self.subTest(role=role):
                result = filters.filter_student_row_for_role_(
                    row, {'role': role, 'branch': 'ALPHA'}
                )
                self.assertTrue(result['Awaiting My Action'])

    def test_inactive_correction_keeps_rejection_details_and_returns_to_head_office(self):
        row = {
            '__row': 4,
            'MID': 'MID-1',
            'Branch': 'ALPHA',
            'Status': config.STATUS_INACTIVE_PENDING_SCM,
            'Reason': 'Original reason',
            'Last Rejection Reason': 'Update the inactive reason.',
            'Last Rejected By': 'Office User',
            'Last Rejected Stage': 'Head Office',
            'Last Rejected Date': '2026-11-30',
        }
        with (
            patch.object(inactive, '_find_active_', return_value=row),
            patch.object(inactive, 'update_row_fields_') as update_row,
            patch.object(inactive, 'log_audit_'),
            patch.object(inactive, 'invalidate_cache_'),
        ):
            inactive.submit_inactive_correction_(
                self.user, 'MID-1', {'Reason': 'Corrected reason'}, ''
            )

        updates = update_row.call_args[0][2]
        self.assertEqual(updates['Status'], config.STATUS_INACTIVE_PENDING_HEAD_OFFICE)
        self.assertNotIn('Last Rejection Reason', updates)
        self.assertNotIn('Last Rejected By', updates)
        self.assertNotIn('Last Rejected Stage', updates)

    def test_transfer_correction_keeps_rejection_details_and_returns_to_head_office(self):
        row = {
            '__row': 5,
            'MID': 'MID-2',
            'Branch': 'ALPHA',
            'Status': config.STATUS_TRANSFER_PENDING_SCM,
            'Reason': 'Original reason',
            'Last Rejection Reason': 'Correct the transfer reason.',
            'Last Rejected By': 'Admin User',
            'Last Rejected Stage': 'Admin',
            'Last Rejected Date': '2026-11-30',
        }
        with (
            patch.object(transfer, '_find_active_', return_value=row),
            patch.object(transfer, 'update_row_fields_') as update_row,
            patch.object(transfer, 'log_audit_'),
            patch.object(transfer, 'invalidate_cache_'),
        ):
            transfer.submit_transfer_correction_(
                self.user, 'MID-2', {'Reason': 'Corrected reason'}, ''
            )

        updates = update_row.call_args[0][2]
        self.assertEqual(updates['Status'], config.STATUS_TRANSFER_PENDING_HEAD_OFFICE)
        self.assertNotIn('Last Rejection Reason', updates)
        self.assertNotIn('Last Rejected By', updates)
        self.assertNotIn('Last Rejected Stage', updates)


if __name__ == '__main__':
    unittest.main()
