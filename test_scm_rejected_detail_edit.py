import unittest
from unittest.mock import patch

import config
import students
from auth import ApiError
from filters import is_scm_rejected_detail_editable_


class ScmRejectedDetailEditTests(unittest.TestCase):
    def setUp(self):
        self.user = {
            'role': config.ROLE_SCM,
            'branch': 'ALPHA',
            'email': 'scm@alpha.test',
            'name': 'Alpha SCM',
        }
        self.row = {
            '__row': 7,
            'MID': 'MID-7',
            'Branch': 'ALPHA',
            'Status': config.STATUS_PENDING_CORRECTION,
            'Rejected Roles': 'HOF',
            'Total Billed': 100,
            'Total Paid': 50,
        }

    def test_scm_can_edit_details_for_rejected_record_even_when_not_flagged(self):
        with (
            patch.object(students, 'find_response_row_by_mid_', return_value=self.row),
            patch.object(students, 'update_row_fields_') as update,
            patch.object(students, 'log_audit_'),
            patch.object(students, 'invalidate_cache_'),
        ):
            result = students.submit_scm_student_details_(
                self.user, 'MID-7', {'Student Name': 'Corrected name'}, '',
            )

        self.assertEqual(result, {'success': True})
        update.assert_called_once_with(
            config.SHEET_RESPONSE, 7, {'Student Name': 'Corrected name'},
        )

    def test_admin_rejected_full_reset_is_editable_but_new_entry_is_not(self):
        reset_row = {
            'Status': config.STATUS_PENDING_SCM,
            'Admin Approval': 'REJECTED',
        }
        new_row = {'Status': config.STATUS_PENDING_HOF_MANAGER}

        self.assertTrue(is_scm_rejected_detail_editable_(reset_row))
        self.assertFalse(is_scm_rejected_detail_editable_(new_row))

    def test_scm_cannot_edit_rejected_details_outside_their_branch(self):
        self.row['Branch'] = 'BETA'
        with patch.object(students, 'find_response_row_by_mid_', return_value=self.row):
            with self.assertRaises(ApiError) as raised:
                students.submit_scm_student_details_(
                    self.user, 'MID-7', {'Student Name': 'Corrected name'}, '',
                )

        self.assertEqual(raised.exception.code, 'AUTH_FORBIDDEN')


if __name__ == '__main__':
    unittest.main()
