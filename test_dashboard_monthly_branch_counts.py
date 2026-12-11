import unittest
from datetime import datetime
from unittest.mock import patch

import config
import dashboard
from auth import ApiError
from db_utils import get_cached_, invalidate_cache_


class FixedDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 11, 14, 12, 0, 0)


class DashboardMonthlyBranchCountTests(unittest.TestCase):
    def setUp(self):
        self.sheets = {
            config.SHEET_RESPONSE: [
                {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_HOF_MANAGER, 'Entry Date': '2026-11-02'},
                {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_HOF_MANAGER, 'Entry Date': '2026-11-14'},
                {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_HOF_MANAGER, 'Entry Date': '2026-10-31'},
            ],
            config.SHEET_COMPLETED: [
                {'Branch': 'ALPHA', 'Status': config.STATUS_APPROVED, 'Entry Date': '2026-11-05'},
                {'Branch': 'BETA', 'Status': config.STATUS_APPROVED, 'Entry Date': '2026-11-07'},
            ],
            config.SHEET_INACTIVE_RESPONSE: [
                {'Branch': 'BETA', 'Status': config.STATUS_INACTIVE_PENDING_HEAD_OFFICE, 'Entry Date': '2026-11-08'},
                {'Branch': 'ALPHA', 'Status': config.STATUS_INACTIVE_CONVERTED, 'Entry Date': '2026-11-09'},
            ],
            config.SHEET_INACTIVE_COMPLETED: [
                {'Branch': 'BETA', 'Status': config.STATUS_INACTIVE_APPROVED, 'Entry Date': '2026-11-10'},
            ],
            config.SHEET_TRANSFER_RESPONSE: [
                {'Branch': 'ALPHA', 'Status': config.STATUS_TRANSFER_PENDING_HEAD_OFFICE, 'Entry Date': '2026-11-11'},
                {'Branch': 'BETA', 'Status': config.STATUS_TRANSFER_PENDING_HEAD_OFFICE, 'Entry Date': '2026-11-14'},
            ],
            config.SHEET_TRANSFER_COMPLETED: [],
            config.SHEET_AUDITLOGS: [
                {'Timestamp': '2026-11-14T06:00:00+00:00', 'Branch': 'ALPHA',
                 'Action': 'CREATE', 'User Email': 'scm@alpha.test', 'Details': 'Submitted student A-1'},
                {'Timestamp': '2026-11-14T06:20:00+00:00', 'Branch': 'ALPHA',
                 'Action': 'UPDATE', 'User Email': 'hof@alpha.test', 'Details': 'Updated reason for A-1'},
                {'Timestamp': '2026-11-14T07:00:00+00:00', 'Branch': 'BETA',
                 'Action': 'STAGE_TRANSITION', 'User Email': 'admin@test', 'Details': 'B-1 approved'},
                {'Timestamp': '2026-11-14T18:45:00+00:00', 'Branch': 'BETA',
                 'Action': 'UPDATE', 'User Email': 'scm@beta.test', 'Details': 'After midnight IST'},
                {'Timestamp': '2026-11-14T06:30:00+00:00', 'Branch': 'ALPHA',
                 'Action': 'LOGIN', 'User Email': 'scm@alpha.test', 'Details': 'User signed in'},
                {'Timestamp': '2026-11-14T06:30:00+00:00', 'Branch': 'ALPHA',
                 'Action': 'DELETE', 'User Email': 'admin@test', 'Details': 'Deleted item'},
                {'Timestamp': '2026-11-14T06:30:00+00:00', 'Branch': 'HEAD OFFICE',
                 'Action': 'CREATE', 'User Email': 'admin@test', 'Details': 'Created user'},
                {'Timestamp': '2026-11-14T06:30:00+00:00', 'Branch': 'Unknown',
                 'Action': 'CREATE', 'User Email': 'admin@test', 'Details': 'Missing branch'},
            ],
        }

    def _get_dashboard(self, user, params=None):
        with (
            patch.object(dashboard, 'datetime', FixedDateTime),
            patch.object(
                dashboard,
                'read_sheet_as_objects_',
                side_effect=lambda sheet_name: self.sheets[sheet_name],
            ),
            patch.object(dashboard, 'list_branches_', return_value=[
                {'name': 'ALPHA', 'active': True},
                {'name': 'BETA', 'active': True},
                {'name': 'EMPTY', 'active': True},
            ]),
            patch.object(dashboard, 'get_cached_', side_effect=lambda _key, _ttl, producer: producer()),
        ):
            return dashboard.get_dashboard_data_(user, params)

    def test_admin_sees_current_month_entry_counts_for_each_branch(self):
        result = self._get_dashboard({'role': config.ROLE_ADMIN, 'branch': ''})

        self.assertEqual(
            result['charts']['monthlyBranchCount'],
            [
                {'branch': 'ALPHA', 'count': 4},
                {'branch': 'BETA', 'count': 4},
            ],
        )
        self.assertEqual(
            result['charts']['dailyBranchCount'],
            [
                {'branch': 'ALPHA', 'count': 2},
                {'branch': 'BETA', 'count': 1},
            ],
        )
    def test_branch_user_only_sees_their_own_branch_count(self):
        result = self._get_dashboard({'role': config.ROLE_SCM, 'branch': 'ALPHA'})

        self.assertEqual(result['charts']['monthlyBranchCount'], [{'branch': 'ALPHA', 'count': 4}])
        self.assertEqual(result['charts']['dailyBranchCount'], [])

    def test_global_branch_filter_and_workflow_filter_are_applied(self):
        result = self._get_dashboard(
            {'role': config.ROLE_HEAD_OFFICE, 'branch': ''},
            {'branch': 'BETA', 'workflow': 'Inactive'},
        )

        self.assertEqual(result['charts']['monthlyBranchCount'], [{'branch': 'BETA', 'count': 2}])
        self.assertEqual(
            [(entry['branch'], entry['count']) for entry in result['charts']['dailyBranchCount']],
            [('BETA', 1)],
        )

    def test_multiple_branch_and_workflow_filters_are_applied(self):
        result = self._get_dashboard(
            {'role': config.ROLE_ADMIN, 'branch': ''},
            {'branches': ['ALPHA', 'BETA'], 'workflows': ['Inactive', 'Transfer']},
        )

        self.assertEqual(
            result['charts']['monthlyBranchCount'],
            [{'branch': 'BETA', 'count': 3}, {'branch': 'ALPHA', 'count': 1}],
        )
        self.assertEqual(
            [entry['workflow'] for entry in result['charts']['workflowComparison']],
            ['Inactive', 'Transfer'],
        )
        self.assertEqual(
            [(entry['branch'], entry['count']) for entry in result['charts']['dailyBranchCount']],
            [('ALPHA', 2), ('BETA', 1)],
        )

    def test_global_role_can_view_branch_activity_rows(self):
        with (
            patch.object(dashboard, 'datetime', FixedDateTime),
            patch.object(
                dashboard,
                'read_sheet_as_objects_',
                side_effect=lambda sheet_name: self.sheets[sheet_name],
            ),
        ):
            result = dashboard.get_dashboard_rows_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
                {'metric': 'branchActivity', 'branch': 'ALPHA'},
            )

        self.assertEqual(result['total'], 2)
        self.assertEqual([row['action'] for row in result['rows']], ['UPDATE', 'CREATE'])
        self.assertEqual(
            [row['details'] for row in result['rows']],
            ['Updated reason for A-1', 'Submitted student A-1'],
        )
        self.assertTrue(all(row['branch'] == 'ALPHA' for row in result['rows']))

    def test_branch_activity_rows_are_restricted_to_admin_and_head_office(self):
        for role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER):
            with self.subTest(role=role), self.assertRaises(ApiError):
                dashboard.get_dashboard_rows_(
                    {'role': role, 'branch': 'ALPHA'},
                    {'metric': 'branchActivity', 'branch': 'ALPHA'},
                )

    def test_monthly_branch_popup_returns_filtered_records(self):
        with (
            patch.object(dashboard, 'datetime', FixedDateTime),
            patch.object(
                dashboard,
                'read_sheet_as_objects_',
                side_effect=lambda sheet_name: self.sheets[sheet_name],
            ),
        ):
            result = dashboard.get_dashboard_rows_(
                {'role': config.ROLE_ADMIN, 'branch': ''},
                {
                    'metric': 'monthlyEntries',
                    'branch': 'ALPHA',
                    'workflows': ['Discontinue', 'Transfer'],
                },
            )

        self.assertEqual(result['total'], 4)
        self.assertEqual(
            {workflow: sum(row['workflow'] == workflow for row in result['rows'])
             for workflow in ('Discontinue', 'Transfer')},
            {'Discontinue': 3, 'Transfer': 1},
        )
        self.assertTrue(all(row['branch'] == 'ALPHA' for row in result['rows']))

    def test_branch_workflow_table_uses_the_requested_order(self):
        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_PENDING_HOF_MANAGER},
            {'Branch': 'KOZHIKODE', 'Status': config.STATUS_PENDING_HOF_MANAGER},
            {'Branch': 'MANJERI', 'Status': config.STATUS_PENDING_HOF_MANAGER},
            {'Branch': 'KASARGOD', 'Status': config.STATUS_PENDING_HOF_MANAGER},
        ]
        self.sheets[config.SHEET_COMPLETED] = []

        result = self._get_dashboard(
            {'role': config.ROLE_ADMIN, 'branch': ''},
            {'workflow': 'Discontinue'},
        )

        self.assertEqual(
            [entry['branch'] for entry in result['charts']['branchWorkflowCount'][:4]],
            ['MANJERI', 'KASARGOD', 'KOZHIKODE', 'KOTTAYAM'],
        )

    def test_branch_workflow_counts_are_role_active_and_keep_record_totals(self):
        self.sheets[config.SHEET_INACTIVE_COMPLETED].append({
            'Branch': 'BETA',
            'Status': config.STATUS_INACTIVE_APPROVED,
            'Entry Date': '2026-11-14',
        })

        result = self._get_dashboard({'role': config.ROLE_ADMIN, 'branch': ''})
        counts_by_branch = {
            entry['branch']: entry['workflows']
            for entry in result['charts']['branchWorkflowCount']
        }

        self.assertEqual(counts_by_branch['ALPHA']['Discontinue'], {
            'active': 0, 'approved': 1, 'rejected': 0, 'total': 4,
            'monthlyActive': 0, 'monthlyApproved': 1,
            'monthlyRejected': 0, 'monthlyTotal': 3,
        })
        self.assertEqual(counts_by_branch['BETA']['Inactive'], {
            'active': 0, 'approved': 2, 'rejected': 0, 'total': 3,
            'monthlyActive': 0, 'monthlyApproved': 2,
            'monthlyRejected': 0, 'monthlyTotal': 3,
        })
        self.assertEqual(counts_by_branch['BETA']['Transfer'], {
            'active': 0, 'approved': 0, 'rejected': 0, 'total': 1,
            'monthlyActive': 0, 'monthlyApproved': 0,
            'monthlyRejected': 0, 'monthlyTotal': 1,
        })
        self.assertEqual(counts_by_branch['EMPTY']['Discontinue'], {
            'active': 0, 'approved': 0, 'rejected': 0, 'total': 0,
            'monthlyActive': 0, 'monthlyApproved': 0,
            'monthlyRejected': 0, 'monthlyTotal': 0,
        })
        self.assertEqual(
            [(entry['branch'], entry['count']) for entry in result['charts']['dailyBranchCount']],
            [('ALPHA', 2), ('BETA', 1)],
        )

    def test_head_office_branch_workflow_active_includes_admin_and_head_office_stages(self):
        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_ADMIN, 'Entry Date': '2026-11-02'},
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_HEAD_OFFICE, 'Entry Date': '2026-11-03'},
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_SCM,
             'Admin Approval': 'REJECTED', 'Entry Date': '2026-11-04'},
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_SCM,
             'Head Office Decision': 'REJECTED', 'Entry Date': '2026-11-05'},
        ]
        self.sheets[config.SHEET_COMPLETED] = []

        head_office_result = self._get_dashboard(
            {'role': config.ROLE_HEAD_OFFICE, 'branch': ''}
        )
        admin_result = self._get_dashboard({'role': config.ROLE_ADMIN, 'branch': ''})
        head_office_counts = next(
            item['workflows']['Discontinue']
            for item in head_office_result['charts']['branchWorkflowCount']
            if item['branch'] == 'ALPHA'
        )
        admin_counts = next(
            item['workflows']['Discontinue']
            for item in admin_result['charts']['branchWorkflowCount']
            if item['branch'] == 'ALPHA'
        )

        self.assertEqual(head_office_counts['adminActive'], 1)
        self.assertEqual(head_office_counts['headOfficeActive'], 1)
        self.assertEqual(head_office_counts['monthlyAdminActive'], 1)
        self.assertEqual(head_office_counts['monthlyHeadOfficeActive'], 1)
        self.assertEqual(head_office_counts['rejected'], 2)
        self.assertEqual(head_office_counts['monthlyRejected'], 2)
        self.assertEqual(head_office_counts['adminRejected'], 1)
        self.assertEqual(head_office_counts['headOfficeRejected'], 1)
        self.assertEqual(head_office_counts['monthlyAdminRejected'], 1)
        self.assertEqual(head_office_counts['monthlyHeadOfficeRejected'], 1)
        self.assertEqual(admin_counts['active'], 1)
        self.assertEqual(admin_counts['monthlyActive'], 1)

    def test_active_counts_follow_role_and_rejected_records_return_at_head_office(self):
        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_ADMIN},
            {'Branch': 'BETA', 'Status': config.STATUS_PENDING_HEAD_OFFICE},
            {'Branch': 'BETA', 'Status': config.STATUS_PENDING_CORRECTION,
             'Rejected Roles': 'SCM'},
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_SCM,
             'Admin Approval': 'REJECTED'},
        ]
        self.sheets[config.SHEET_COMPLETED] = []
        admin_result = self._get_dashboard({'role': config.ROLE_ADMIN, 'branch': ''})
        head_office_result = self._get_dashboard({'role': config.ROLE_HEAD_OFFICE, 'branch': ''})

        admin_discontinue = next(
            item for item in admin_result['charts']['workflowComparison']
            if item['workflow'] == 'Discontinue'
        )
        head_office_discontinue = next(
            item for item in head_office_result['charts']['workflowComparison']
            if item['workflow'] == 'Discontinue'
        )
        self.assertEqual(admin_discontinue, {
            'workflow': 'Discontinue', 'active': 1, 'pending': 1,
            'pendingAdmin': 1, 'pendingHeadOffice': 1, 'approved': 0,
            'rejected': 2, 'total': 4,
        })
        self.assertEqual(head_office_discontinue, {
            'workflow': 'Discontinue', 'active': 1, 'pending': 1,
            'pendingAdmin': 1, 'pendingHeadOffice': 1, 'approved': 0,
            'rejected': 2, 'total': 4,
        })
        branch_counts = {
            item['branch']: item['workflows']['Discontinue']
            for item in head_office_result['charts']['branchWorkflowCount']
        }
        self.assertEqual(branch_counts['ALPHA']['active'], 0)
        self.assertEqual(branch_counts['ALPHA']['rejected'], 1)
        self.assertEqual(branch_counts['BETA']['active'], 1)
        self.assertEqual(branch_counts['BETA']['rejected'], 1)
        self.assertEqual(branch_counts['BETA']['headOfficeRejected'], 1)

    def test_rejected_dashboard_metric_is_restricted_to_global_roles(self):
        with self.assertRaises(ApiError):
            dashboard.get_dashboard_rows_(
                {'role': config.ROLE_SCM, 'branch': 'ALPHA'},
                {'metric': 'rejected'},
            )

    def test_normal_pending_scm_is_active_not_rejected(self):
        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_SCM},
            {'Branch': 'ALPHA', 'Status': config.STATUS_PENDING_HOF_MANAGER,
             'Last Rejected By': 'Admin', 'Last Rejected Stage': 'Admin',
             'Last Rejection Reason': 'Revise the reason'},
        ]
        self.sheets[config.SHEET_COMPLETED] = []

        scm_result = self._get_dashboard({'role': config.ROLE_SCM, 'branch': 'ALPHA'})
        manager_result = self._get_dashboard({'role': config.ROLE_MANAGER, 'branch': 'ALPHA'})
        admin_result = self._get_dashboard({'role': config.ROLE_ADMIN, 'branch': ''})

        self.assertEqual(scm_result['charts']['workflowComparison'][0]['active'], 1)
        self.assertEqual(scm_result['cards']['rejected'], 0)
        self.assertEqual(manager_result['charts']['workflowComparison'][0]['active'], 1)
        self.assertEqual(admin_result['charts']['workflowComparison'][0]['active'], 0)
        self.assertEqual(admin_result['cards']['rejected'], 0)

    def test_head_office_rejection_badge_only_counts_flagged_roles(self):
        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_PENDING_CORRECTION,
             'Rejected Roles': 'SCM', 'Last Rejected Stage': 'Head Office'},
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_PENDING_CORRECTION,
             'Rejected Roles': 'HOF', 'Last Rejected Stage': 'Head Office'},
        ]
        self.sheets[config.SHEET_COMPLETED] = []

        counts = {
            role: self._get_dashboard({'role': role, 'branch': 'KOTTAYAM'})['charts']['workflowComparison'][0]['active']
            for role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER)
        }

        self.assertEqual(counts, {
            config.ROLE_SCM: 1,
            config.ROLE_HOF: 1,
            config.ROLE_MANAGER: 0,
        })

    def test_admin_rejection_badge_counts_each_unsubmitted_discontinue_reason(self):
        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_PENDING_SCM,
             'Last Rejected Stage': 'Admin', 'Last Rejected By': 'Admin User',
             'Last Rejection Reason': 'Re-enter all reasons'},
        ]
        self.sheets[config.SHEET_COMPLETED] = []

        initial_counts = {
            role: self._get_dashboard({'role': role, 'branch': 'KOTTAYAM'})['charts']['workflowComparison'][0]['active']
            for role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER)
        }
        self.assertEqual(initial_counts, {
            config.ROLE_SCM: 1,
            config.ROLE_HOF: 1,
            config.ROLE_MANAGER: 1,
        })

        self.sheets[config.SHEET_RESPONSE] = [
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_PENDING_HOF_MANAGER,
             'Reason (SCM)': 'Updated SCM reason', 'Last Rejected Stage': 'Admin',
             'Last Rejected By': 'Admin User', 'Last Rejection Reason': 'Re-enter all reasons'},
        ]
        after_scm_counts = {
            role: self._get_dashboard({'role': role, 'branch': 'KOTTAYAM'})['charts']['workflowComparison'][0]['active']
            for role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER)
        }
        self.assertEqual(after_scm_counts, {
            config.ROLE_SCM: 0,
            config.ROLE_HOF: 1,
            config.ROLE_MANAGER: 1,
        })

    def test_inactive_and_transfer_rejection_badges_are_scm_only(self):
        self.sheets[config.SHEET_INACTIVE_RESPONSE] = [
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_INACTIVE_PENDING_SCM,
             'Last Rejected Stage': 'Admin', 'Last Rejection Reason': 'Correct inactive reason'},
        ]
        self.sheets[config.SHEET_TRANSFER_RESPONSE] = [
            {'Branch': 'KOTTAYAM', 'Status': config.STATUS_TRANSFER_PENDING_SCM,
             'Last Rejected Stage': 'Head Office', 'Last Rejection Reason': 'Correct transfer reason'},
        ]
        self.sheets[config.SHEET_INACTIVE_COMPLETED] = []
        self.sheets[config.SHEET_TRANSFER_COMPLETED] = []

        results = {
            role: self._get_dashboard({'role': role, 'branch': 'KOTTAYAM'})
            for role in (config.ROLE_SCM, config.ROLE_HOF, config.ROLE_MANAGER)
        }
        for role, result in results.items():
            active_counts = {
                item['workflow']: item['active']
                for item in result['charts']['workflowComparison']
            }
            self.assertEqual(active_counts['Inactive'], 1 if role == config.ROLE_SCM else 0)
            self.assertEqual(active_counts['Transfer'], 1 if role == config.ROLE_SCM else 0)

    def test_existing_dashboard_invalidation_clears_role_scoped_cache(self):
        dashboard_key = f'dashboard_TEST_{id(self)}'
        role_key = dashboard_key + '_SCM'
        self.assertEqual(get_cached_(role_key, 60, lambda: 'stale'), 'stale')

        invalidate_cache_([dashboard_key])

        self.assertEqual(get_cached_(role_key, 60, lambda: 'fresh'), 'fresh')
        invalidate_cache_([dashboard_key])


if __name__ == '__main__':
    unittest.main()
