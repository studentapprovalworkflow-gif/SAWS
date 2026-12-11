import unittest
from unittest.mock import patch

import config
import dashboard
from auth import ApiError


class DashboardExportTests(unittest.TestCase):
    def setUp(self):
        self.sheets = {
            config.SHEET_RESPONSE: [
                {
                    'Branch': 'ALPHA',
                    'MID': 'D-1',
                    'Student Name': 'Student One',
                    'Status': config.STATUS_PENDING_ADMIN,
                    'Phone Number 1': '1234567890',
                    'Total Billed': 1000,
                    'Total Paid': 700,
                    'Arrear': 300,
                    'Reason (SCM)': 'Private SCM reason',
                    'SCM Updated Date': '2026-11-15',
                    'Approval Date': '',
                },
                {
                    'Branch': 'BETA',
                    'MID': 'D-2',
                    'Student Name': 'Other Branch',
                    'Status': config.STATUS_PENDING_ADMIN,
                    'Reason (SCM)': 'Other private reason',
                },
            ],
            config.SHEET_COMPLETED: [],
            config.SHEET_INACTIVE_RESPONSE: [
                {
                    'Branch': 'ALPHA',
                    'MID': 'I-1',
                    'Student Name': 'Inactive Student',
                    'Status': config.STATUS_INACTIVE_PENDING_HEAD_OFFICE,
                    'Reason': 'Private inactive reason',
                },
            ],
            config.SHEET_INACTIVE_COMPLETED: [
                {
                    'Branch': 'ALPHA',
                    'Status': config.STATUS_INACTIVE_CONVERTED,
                    'Converted To Discontinue MID': 'D-1',
                    'Converted Date': '2026-11-16',
                    'Last Present Day': '2026-10-01',
                    'Approval Date': '2026-10-12',
                },
            ],
            config.SHEET_TRANSFER_RESPONSE: [
                {
                    'Branch': 'ALPHA',
                    'MID': 'T-1',
                    'Student Name': 'Transfer Pending',
                    'Status': config.STATUS_TRANSFER_PENDING_SCM,
                    'Reason': 'Private transfer reason',
                },
            ],
            config.SHEET_TRANSFER_COMPLETED: [
                {
                    'Branch': 'ALPHA',
                    'MID': 'T-2',
                    'Student Name': 'Transferred Student',
                    'Status': config.STATUS_TRANSFER_APPROVED,
                },
            ],
        }

    def _export(self, user, params=None):
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            return dashboard.get_dashboard_export_data_(user, params)

    def test_scm_export_is_branch_scoped_and_contains_no_reason_fields_or_values(self):
        result = self._export({'role': config.ROLE_SCM, 'branch': 'ALPHA'})

        self.assertEqual(
            [row['MID'] for row in result['rows']],
            ['D-1', 'I-1', 'T-1', 'T-2'],
        )
        self.assertEqual(
            [(row['Workflow'], row['Status']) for row in result['rows'][-2:]],
            [
                ('Transfer', 'Transfer - Pending SCM'),
                ('Transfer', 'Transferred'),
            ],
        )
        self.assertFalse(any('reason' in column.lower() for column in result['columns']))
        self.assertNotIn('reason', str(result['rows']).lower())
        discontinue_row = result['rows'][0]
        self.assertEqual(discontinue_row['Total Billed'], 1000)
        self.assertEqual(discontinue_row['Total Paid'], 700)
        self.assertEqual(discontinue_row['Arrear'], 300)
        self.assertEqual(discontinue_row['Discontinue Converted Date'], '2026-11-16')

    def test_head_office_export_includes_reason_values_and_workflow_filter(self):
        result = self._export(
            {'role': config.ROLE_HEAD_OFFICE, 'branch': ''},
            {'workflow': 'Discontinue'},
        )

        self.assertIn('Reason (SCM)', result['columns'])
        self.assertEqual(result['rows'][0]['Reason (SCM)'], 'Private SCM reason')
        self.assertEqual({row['Workflow'] for row in result['rows']}, {'Discontinue'})

    def test_manager_cannot_use_dashboard_data_export(self):
        with self.assertRaises(ApiError):
            self._export({'role': config.ROLE_MANAGER, 'branch': 'ALPHA'})

    def test_conversion_report_calculates_branch_rates_and_respects_branch_scope(self):
        self.sheets[config.SHEET_INACTIVE_COMPLETED].extend([
            {
                'Branch': 'ALPHA',
                'Status': config.STATUS_INACTIVE_APPROVED,
                'Approval Date': '2026-11-20',
            },
            {
                'Branch': 'BETA',
                'Status': config.STATUS_INACTIVE_APPROVED,
                'Approval Date': '2026-11-20',
            },
        ])
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            result = dashboard.get_dashboard_conversion_report_(
                {'role': config.ROLE_ADMIN, 'branch': ''}
            )
            scm_result = dashboard.get_dashboard_conversion_report_(
                {'role': config.ROLE_SCM, 'branch': 'ALPHA'}
            )

        self.assertEqual(result['columns'][-1], 'Conversion Rate')
        self.assertEqual(result['rows'], [
            {
                'Area / Branch': 'ALPHA',
                'Approved Inactive Records': 2,
                'Converted to Discontinue': 1,
                'Not Converted': 1,
                'Conversion Rate': 0.5,
            },
            {
                'Area / Branch': 'BETA',
                'Approved Inactive Records': 1,
                'Converted to Discontinue': 0,
                'Not Converted': 1,
                'Conversion Rate': 0.0,
            },
        ])
        self.assertEqual(
            [row['Area / Branch'] for row in scm_result['rows']],
            ['ALPHA'],
        )

    def test_conversion_report_applies_approval_date_range_and_rejects_manager(self):
        self.sheets[config.SHEET_INACTIVE_COMPLETED].extend([
            {
                'Branch': 'ALPHA',
                'Status': config.STATUS_INACTIVE_APPROVED,
                'Approval Date': '2026-11-20',
            },
            {
                'Branch': 'BETA',
                'Status': config.STATUS_INACTIVE_APPROVED,
                'Approval Date': '2026-11-20',
            },
        ])
        with patch.object(
            dashboard,
            'read_sheet_as_objects_',
            side_effect=lambda sheet_name: self.sheets[sheet_name],
        ):
            result = dashboard.get_dashboard_conversion_report_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
                {'dateFrom': '2026-11-01', 'dateTo': '2026-11-30'},
            )
            with self.assertRaises(ApiError):
                dashboard.get_dashboard_conversion_report_(
                    {'role': config.ROLE_MANAGER, 'branch': 'ALPHA'}
                )

        self.assertEqual(result['rows'], [
            {
                'Area / Branch': 'ALPHA',
                'Approved Inactive Records': 1,
                'Converted to Discontinue': 0,
                'Not Converted': 1,
                'Conversion Rate': 0.0,
            },
            {
                'Area / Branch': 'BETA',
                'Approved Inactive Records': 1,
                'Converted to Discontinue': 0,
                'Not Converted': 1,
                'Conversion Rate': 0.0,
            },
        ])


if __name__ == '__main__':
    unittest.main()
