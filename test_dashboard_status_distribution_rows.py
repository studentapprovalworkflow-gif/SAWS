import unittest
from unittest.mock import patch

import config
import dashboard
from auth import ApiError


class DashboardStatusDistributionRowsTests(unittest.TestCase):
    def setUp(self):
        self.sheets = {
            config.SHEET_RESPONSE: [
                {'Sl No': 1, 'MID': 'D-1', 'Student Name': 'Discontinue Pending', 'Branch': 'ALPHA',
                 'Status': config.STATUS_PENDING_ADMIN},
                {'Sl No': 2, 'MID': 'D-2', 'Student Name': 'Other Branch', 'Branch': 'BETA',
                 'Status': config.STATUS_PENDING_ADMIN},
            ],
            config.SHEET_COMPLETED: [
                {'Sl No': 3, 'MID': 'D-3', 'Student Name': 'Discontinue Approved', 'Branch': 'ALPHA',
                 'Status': config.STATUS_APPROVED},
            ],
            config.SHEET_INACTIVE_RESPONSE: [
                {'Sl No': 4, 'MID': 'I-1', 'Student Name': 'Inactive Pending', 'Branch': 'ALPHA',
                 'Status': config.STATUS_INACTIVE_PENDING_HEAD_OFFICE},
                {'Sl No': 5, 'MID': 'I-2', 'Student Name': 'Converted', 'Branch': 'ALPHA',
                 'Status': config.STATUS_INACTIVE_CONVERTED},
            ],
            config.SHEET_INACTIVE_COMPLETED: [
                {'Sl No': 6, 'MID': 'I-3', 'Student Name': 'Inactive Approved', 'Branch': 'ALPHA',
                 'Status': config.STATUS_INACTIVE_APPROVED},
            ],
            config.SHEET_TRANSFER_RESPONSE: [],
            config.SHEET_TRANSFER_COMPLETED: [],
            config.SHEET_AUDITLOGS: [],
        }

    def _get_rows(self, params):
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            return dashboard.get_dashboard_rows_(
                {'role': config.ROLE_ADMIN, 'branch': ''}, params,
            )

    def test_selects_active_rows_for_the_clicked_workflow_and_status(self):
        result = self._get_rows({
            'metric': 'statusDistribution',
            'workflow': 'Inactive',
            'status': 'Pending Head Office',
        })

        self.assertEqual(result['total'], 1)
        self.assertEqual(result['rows'][0]['mid'], 'I-1')
        self.assertEqual(result['rows'][0]['currentStatus'], 'Inactive - Pending Head Office')

    def test_approved_status_selects_completed_rows(self):
        result = self._get_rows({
            'metric': 'statusDistribution',
            'workflow': 'Inactive',
            'status': 'Approved',
        })

        self.assertEqual(result['total'], 1)
        self.assertEqual(result['rows'][0]['mid'], 'I-3')
        self.assertEqual(result['rows'][0]['tab'], 'completed')

    def test_requires_workflow_for_status_distribution(self):
        with self.assertRaises(ApiError):
            self._get_rows({'metric': 'statusDistribution', 'status': 'Approved'})

    def test_branch_workflow_click_returns_active_records_for_that_branch(self):
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            result = dashboard.get_dashboard_rows_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
                {'metric': 'branchWorkflow', 'branch': 'ALPHA', 'category': 'active'},
            )

        self.assertEqual(result['total'], 1)
        self.assertEqual(result['rows'][0]['mid'], 'D-1')

    def test_branch_workflow_click_returns_approved_records(self):
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            result = dashboard.get_dashboard_rows_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
                {'metric': 'branchWorkflow', 'branch': 'ALPHA', 'category': 'approved'},
            )

        self.assertEqual(
            {row['mid'] for row in result['rows']},
            {'D-3', 'I-3'},
        )
        self.assertTrue(all(row['tab'] == 'completed' for row in result['rows']))

    def test_branch_workflow_click_rejects_head_office_only_categories_for_admin(self):
        with self.assertRaises(ApiError):
            self._get_rows({
                'metric': 'branchWorkflow',
                'branch': 'ALPHA',
                'category': 'headOfficeRejected',
            })

    def test_admin_pending_rows_only_include_admin_stage(self):
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            result = dashboard.get_dashboard_rows_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
                {'metric': 'pending'},
            )

        self.assertEqual([row['mid'] for row in result['rows']], ['D-1', 'D-2'])

    def test_head_office_pending_rows_only_include_head_office_stage(self):
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            result = dashboard.get_dashboard_rows_(
                {'role': config.ROLE_HEAD_OFFICE, 'branch': ''},
                {'metric': 'pending'},
            )

        self.assertEqual([row['mid'] for row in result['rows']], ['I-1'])

    def test_pending_cards_use_the_signed_in_role_stage(self):
        with (
            patch.object(
                dashboard,
                'read_sheet_as_objects_',
                side_effect=lambda sheet_name: self.sheets[sheet_name],
            ),
            patch.object(
                dashboard,
                'get_cached_',
                side_effect=lambda _key, _ttl, producer: producer(),
            ),
            patch.object(dashboard, 'list_branches_', return_value=[]),
        ):
            admin_result = dashboard.get_dashboard_data_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
            )
            head_office_result = dashboard.get_dashboard_data_(
                {'role': config.ROLE_HEAD_OFFICE, 'branch': ''},
            )

        self.assertEqual(admin_result['cards']['pending'], 2)
        self.assertEqual(head_office_result['cards']['pending'], 1)


if __name__ == '__main__':
    unittest.main()
