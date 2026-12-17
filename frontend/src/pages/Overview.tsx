import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  BarChart,
  PieChart,
  Pie,
  Bar,
  Legend,
  LabelList,
  Cell
} from 'recharts';
import {
  Search,
  SlidersHorizontal,
  X,
  Download,
  ChevronDown,
  FileText,
  FileSpreadsheet,
  FileDown,
  Clock,
  UserCheck,
  CheckCircle2,
  XCircle,
  CalendarDays,
  CalendarRange,
  BarChart3,
  Loader2,
  Table2,
  Trash2,
  type LucideIcon
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
import {
  ApiError,
  callApi,
  convertInactiveToDiscontinue,
  listBranches,
  searchConvertibleInactive,
  type ConvertibleInactiveStudent,
  type InactiveConversionFields,
  type ReasonScreenshot
} from '@/lib/apiClient';
import { readOverviewFilters, writeOverviewFilters } from '@/lib/sessionState';
import { sortBranchNames } from '@/lib/branchOrder';
import { formatIstDateTime, getIstDateStamp } from '@/lib/dateTime';
import { useAuth } from '@/context/AuthContext';
import GlobalMidSearch from '@/components/GlobalMidSearch';
import type { DashboardData, DashboardWorkflow } from '@/types';

type OverviewMetric = 'pending' | 'awaitingAdminApproval' | 'approved' | 'rejected' | 'todaysEntries' | 'monthlyEntries';

const CARD_DEFS: {
  key: OverviewMetric;
  label: string;
  accent: string;
  tint: string;
  icon: LucideIcon;
}[] = [
  { key: 'pending', label: 'Pending', accent: 'text-amber', tint: 'bg-amber-light/50', icon: Clock },
  { key: 'awaitingAdminApproval', label: 'Awaiting Admin', accent: 'text-amber', tint: 'bg-amber-light/50', icon: UserCheck },
  { key: 'approved', label: 'Approved', accent: 'text-approve', tint: 'bg-approve-light/50', icon: CheckCircle2 },
  { key: 'rejected', label: 'Rejected', accent: 'text-reject', tint: 'bg-reject-light/50', icon: XCircle },
  { key: 'todaysEntries', label: "Today's Entries", accent: 'text-ink', tint: 'bg-ink-50', icon: CalendarDays },
  { key: 'monthlyEntries', label: 'This Month', accent: 'text-ink', tint: 'bg-ink-50', icon: CalendarRange }
];

interface DashboardRow {
  slNo: number | string;
  mid: string;
  studentName: string;
  branch: string;
  workflow: 'Discontinue' | 'Inactive' | 'Transfer';
  currentStatus: string;
  tab: 'active' | 'completed';
}

interface DashboardRowsResult {
  total: number;
  rows: (DashboardRow | DashboardActivityRow)[];
}

interface DashboardActivityRow {
  timestamp: string;
  userEmail: string;
  action: 'CREATE' | 'UPDATE' | 'STAGE_TRANSITION';
  details: string;
  branch: string;
}

interface DashboardExportData {
  columns: string[];
  rows: Record<string, string | number | null>[];
}

interface AreaConversionReport {
  columns: string[];
  rows: Record<string, string | number | null>[];
}

type DashboardSelection =
  | { kind: 'metric'; metric: OverviewMetric }
  | { kind: 'status'; workflow: DashboardWorkflow; status: string }
  | { kind: 'branchEntries'; branch: string }
  | { kind: 'branchWorkflow'; branch: string; category: string; monthly: boolean }
  | { kind: 'branchActivity'; branch: string };

type ActivitySortKey = 'timestamp' | 'userEmail' | 'action' | 'details';
const ACTIVITY_ACTIONS: DashboardActivityRow['action'][] = ['CREATE', 'UPDATE', 'STAGE_TRANSITION'];

function isDashboardActivityRow(row: DashboardRow | DashboardActivityRow): row is DashboardActivityRow {
  return 'action' in row;
}

// Shared blue scale for any chart shaded by rank: darkest = highest value,
// lightest = lowest. Capped at a mid-light blue (not the palest tint) so the
// smallest bar/segment stays legible against a white card.
const BLUE_SHADES = ['#0B3B66', '#0E4E85', '#1568A6', '#2685C4', '#3E93C9', '#6EB3E0', '#8FC3E5'];
function shadeForRank(index: number) {
  return BLUE_SHADES[Math.min(index, BLUE_SHADES.length - 1)];
}
function conversionErrorText(error: unknown) {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      AUTH_FORBIDDEN: 'This student is not eligible for conversion, or you do not have permission.',
      MID_CONFIRMATION_MISMATCH: 'The MID confirmation did not match.',
      MID_ALREADY_EXISTS: 'This MID already has another workflow record.',
      STUDENT_NOT_FOUND: 'This inactive student is no longer available for conversion.',
      BAD_REQUEST: 'Enter the matching MID and a discontinuation reason.'
    };
    return messages[error.code] || `Could not convert the student (${error.code}).`;
  }
  return 'Could not convert the student. Please try again.';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(',')[1] || '');
    reader.onerror = () => reject(new Error('Could not read screenshot'));
    reader.readAsDataURL(file);
  });
}

const EMPTY_CONVERSION_FIELDS: InactiveConversionFields = {
  studentName: '',
  batchName: '',
  facultyName: '',
  phone1: '',
  phone2: '',
  phone3: '',
  totalBilled: '',
  totalPaid: '',
  lastPresentDay: '',
  reason: ''
};

/**
 * Builds a one-page PDF summary of the dashboard (KPI cards, status
 * distribution, and - when viewing every branch - the branch comparison
 * table) and triggers a browser download.
 */
function downloadOverviewPdf(
  data: DashboardData,
  branchLabel: string,
  dateRangeLabel: string | null
) {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });

  doc.setFontSize(16);
  doc.text('Student Discontinuation - Overview', 40, 44);
  doc.setFontSize(10);
  doc.setTextColor(110);
  doc.text(`Branch: ${branchLabel}`, 40, 62);
  doc.text(
    dateRangeLabel ? `Period: ${dateRangeLabel}` : `Generated ${formatIstDateTime(new Date())}`,
    40,
    76
  );

  autoTable(doc, {
    startY: 92,
    head: [['Metric', 'Value']],
    body: CARD_DEFS.map(({ key, label }) => [label, String(data.cards[key])]),
    styles: { fontSize: 9, cellPadding: 6 },
    headStyles: { fillColor: [18, 22, 63], textColor: 255 },
    margin: { left: 40, right: 40 },
    theme: 'striped'
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let nextY = (doc as any).lastAutoTable.finalY + 24;

  const statusRows = (['Discontinue', 'Inactive', 'Transfer'] as const).flatMap((wf) =>
    data.charts.statusDistribution[wf].map((s) => [`${wf}: ${s.status}`, String(s.count)])
  );
  if (statusRows.length > 0) {
    doc.setFontSize(11);
    doc.setTextColor(20);
    doc.text('Status distribution', 40, nextY);
    autoTable(doc, {
      startY: nextY + 8,
      head: [['Status', 'Count']],
      body: statusRows,
      styles: { fontSize: 9, cellPadding: 6 },
      headStyles: { fillColor: [18, 22, 63], textColor: 255 },
      margin: { left: 40, right: 40 },
      theme: 'striped'
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    nextY = (doc as any).lastAutoTable.finalY + 24;
  }

  if (data.charts.branchComparison.length > 0) {
    doc.setFontSize(11);
    doc.setTextColor(20);
    doc.text('Entries by branch', 40, nextY);
    autoTable(doc, {
      startY: nextY + 8,
      head: [['Branch', 'Count']],
      body: data.charts.branchComparison.map((b) => [b.branch, String(b.total)]),
      styles: { fontSize: 9, cellPadding: 6 },
      headStyles: { fillColor: [18, 22, 63], textColor: 255 },
      margin: { left: 40, right: 40 },
      theme: 'striped'
    });
  }

  const safeBranch = branchLabel.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  doc.save(`overview-${safeBranch}-${getIstDateStamp()}.pdf`);
}

function downloadDashboardDataFile(format: 'csv' | 'xlsx' | 'pdf', data: DashboardExportData) {
  const fileBase = `sdms_data_${getIstDateStamp()}`;
  const values = data.rows.map((row) => data.columns.map((column) => row[column] ?? ''));
  if (format === 'csv') {
    const escape = (value: string | number) => {
      const text = String(value);
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const csvRows = [data.columns, ...values].map((row) => row.map(escape).join(','));
    const blob = new Blob([csvRows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${fileBase}.csv`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (format === 'xlsx') {
    const worksheet = XLSX.utils.aoa_to_sheet([data.columns, ...values]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Data');
    XLSX.writeFile(workbook, `${fileBase}.xlsx`);
    return;
  }

  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a3' });
  doc.setFontSize(14);
  doc.text('Student Workflow Data', 24, 28);
  autoTable(doc, {
    startY: 40,
    head: [data.columns],
    body: values.map((row) => row.map((value) => String(value))),
    styles: { fontSize: 5, cellPadding: 2, overflow: 'linebreak' },
    headStyles: { fillColor: [18, 22, 63], textColor: 255 },
    margin: { left: 18, right: 18, top: 40, bottom: 18 },
    horizontalPageBreak: true,
    horizontalPageBreakRepeat: ['Workflow', 'MID', 'Student Name'],
    theme: 'striped'
  });
  doc.save(`${fileBase}.pdf`);
}

export default function Overview() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Admin and Head Office can select branches; other roles remain restricted
  // to their own branch and can filter workflows and dates.
  const hasFullVisibility = user?.role === 'Admin' || user?.role === 'Head Office';
  const canDownloadData = user?.role === 'Admin' || user?.role === 'Head Office' || user?.role === 'SCM';
  const visibleCardDefs = CARD_DEFS.filter(({ key }) => key !== 'rejected' || hasFullVisibility);

  const [savedFilters] = useState(readOverviewFilters);
  const [branchFilters, setBranchFilters] = useState(savedFilters.branches);
  const [workflowFilters, setWorkflowFilters] = useState(savedFilters.workflows);
  const [dateFrom, setDateFrom] = useState(savedFilters.dateFrom);
  const [dateTo, setDateTo] = useState(savedFilters.dateTo);
  const [dashboardSelection, setDashboardSelection] = useState<DashboardSelection | null>(null);
  const [openColumnFilter, setOpenColumnFilter] = useState<'branch' | 'workflow' | 'status' | 'action' | null>(null);
  const [selectedBranches, setSelectedBranches] = useState<string[]>([]);
  const [selectedWorkflows, setSelectedWorkflows] = useState<string[]>([]);
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>([]);
  const [selectedActivityActions, setSelectedActivityActions] = useState<string[]>([]);
  const [activitySearch, setActivitySearch] = useState('');
  const [activitySort, setActivitySort] = useState<{ key: ActivitySortKey; direction: 'asc' | 'desc' }>({ key: 'timestamp', direction: 'desc' });
  const columnFilterMenuRef = useRef<HTMLDivElement>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [downloadMenuLevel, setDownloadMenuLevel] = useState<'root' | 'dashboard' | 'data'>('root');
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [inactiveMidSearch, setInactiveMidSearch] = useState('');
  const [conversionTarget, setConversionTarget] = useState<ConvertibleInactiveStudent | null>(null);
  const [conversionStep, setConversionStep] = useState<'details' | 'verify' | 'reason'>('details');
  const [conversionMid, setConversionMid] = useState('');
  const tableWorkflows = (['Discontinue', 'Inactive', 'Transfer'] as const)
    .filter((workflow) => !workflowFilters.length || workflowFilters.includes(workflow));
  const isHeadOfficeUser = hasFullVisibility && user?.role === 'Head Office';
  const tableCountColumns = isHeadOfficeUser
    ? ['Admin + HO Active', 'Approved', 'Admin + HO Rejected', 'Total']
    : ['Active', 'Approved', 'Rejected', 'Total'];
  const [tableCountMode, setTableCountMode] = useState<'monthly' | 'total'>('monthly');
  const [branchWorkflowView, setBranchWorkflowView] = useState<'table' | 'chart'>(
    hasFullVisibility ? 'chart' : 'table'
  );
  const [conversionFields, setConversionFields] = useState<InactiveConversionFields>(EMPTY_CONVERSION_FIELDS);
  const [conversionScreenshots, setConversionScreenshots] = useState<File[]>([]);
  const [conversionScreenshotPreviews, setConversionScreenshotPreviews] = useState<string[]>([]);
  const [conversionError, setConversionError] = useState('');

  // The Filters panel edits these "draft" copies and only commits them to
  // the real filter state (which actually re-queries) when "Apply filters"
  // is clicked - same pattern as the Students page.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draftBranches, setDraftBranches] = useState<string[]>([]);
  const [draftWorkflows, setDraftWorkflows] = useState<string[]>([]);
  const [draftDateFrom, setDraftDateFrom] = useState('');
  const [draftDateTo, setDraftDateTo] = useState('');

  function openFilters() {
    setDraftBranches(branchFilters);
    setDraftWorkflows(workflowFilters);
    setDraftDateFrom(dateFrom);
    setDraftDateTo(dateTo);
    setFiltersOpen(true);
  }

  function applyFilters() {
    setBranchFilters(draftBranches);
    setWorkflowFilters(draftWorkflows);
    setDateFrom(draftDateFrom);
    setDateTo(draftDateTo);
    writeOverviewFilters({
      branches: draftBranches,
      workflows: draftWorkflows,
      dateFrom: draftDateFrom,
      dateTo: draftDateTo
    });
    setFiltersOpen(false);
  }

  function clearDraftFilters() {
    setDraftBranches([]);
    setDraftWorkflows([]);
    setDraftDateFrom('');
    setDraftDateTo('');
  }

  function clearAllFilters() {
    setBranchFilters([]);
    setWorkflowFilters([]);
    setDateFrom('');
    setDateTo('');
    writeOverviewFilters({ branches: [], workflows: [], dateFrom: '', dateTo: '' });
  }

  const activeFilterCount = [
    hasFullVisibility && branchFilters.length > 0,
    workflowFilters.length > 0,
    !!dateFrom,
    !!dateTo
  ].filter(Boolean).length;

  const branchesQuery = useQuery({
    queryKey: ['branches'],
    queryFn: listBranches,
    enabled: hasFullVisibility
  });

  const convertibleSearchQuery = useQuery({
    queryKey: ['inactive-convertible-search', inactiveMidSearch.trim()],
    queryFn: () => searchConvertibleInactive(inactiveMidSearch.trim()),
    enabled: user?.role === 'SCM' && inactiveMidSearch.trim().length >= 2
  });

  const conversionMutation = useMutation({
    mutationFn: async () => {
      const screenshots: ReasonScreenshot[] = await Promise.all(
        conversionScreenshots.map(async (file) => ({
          base64: await fileToBase64(file),
          mimeType: file.type
        }))
      );
      return convertInactiveToDiscontinue(
        conversionTarget!.MID,
        conversionMid,
        conversionFields,
        screenshots
      );
    },
    onSuccess: () => {
      conversionScreenshotPreviews.forEach((url) => URL.revokeObjectURL(url));
      setConversionTarget(null);
      setConversionStep('details');
      setConversionMid('');
      setConversionFields(EMPTY_CONVERSION_FIELDS);
      setConversionScreenshots([]);
      setConversionScreenshotPreviews([]);
      setConversionError('');
      setInactiveMidSearch('');
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['inactive'] });
      queryClient.invalidateQueries({ queryKey: ['students'] });
      queryClient.invalidateQueries({ queryKey: ['inactive-convertible-search'] });
    },
    onError: (error) => setConversionError(conversionErrorText(error))
  });

  function openConversion(student: ConvertibleInactiveStudent) {
    setConversionTarget(student);
    setConversionStep('details');
    setConversionMid('');
    setConversionFields({
      studentName: student['Student Name'] || '',
      batchName: student['Batch Name'] || '',
      facultyName: student['Faculty Name'] || '',
      phone1: student['Phone Number 1'] || '',
      phone2: student['Phone Number 2'] || '',
      phone3: student['Phone Number 3'] || '',
      totalBilled: student['Total Billed'] === '' ? '' : String(student['Total Billed'] ?? ''),
      totalPaid: student['Total Paid'] === '' ? '' : String(student['Total Paid'] ?? ''),
      lastPresentDay: student['Last Present Day']?.slice(0, 10) || '',
      reason: ''
    });
    setConversionScreenshots([]);
    setConversionScreenshotPreviews([]);
    setConversionError('');
  }

  function closeConversion() {
    if (conversionMutation.isPending) return;
    conversionScreenshotPreviews.forEach((url) => URL.revokeObjectURL(url));
    setConversionTarget(null);
    setConversionStep('details');
    setConversionMid('');
    setConversionFields(EMPTY_CONVERSION_FIELDS);
    setConversionScreenshots([]);
    setConversionScreenshotPreviews([]);
    setConversionError('');
  }

  function updateConversionField<K extends keyof InactiveConversionFields>(
    key: K,
    value: InactiveConversionFields[K]
  ) {
    setConversionFields((current) => ({ ...current, [key]: value }));
    setConversionError('');
  }

  function addConversionScreenshots(files: FileList | null) {
    if (!files) return;
    const selected = Array.from(files);
    if (conversionScreenshots.length + selected.length > 6) {
      setConversionError('You can attach up to 6 screenshots.');
      return;
    }
    if (selected.some((file) => !['image/jpeg', 'image/png'].includes(file.type))) {
      setConversionError('Only JPG and PNG screenshots are allowed.');
      return;
    }
    if (selected.some((file) => file.size > 8 * 1024 * 1024)) {
      setConversionError('Each screenshot must be under 8MB.');
      return;
    }
    setConversionScreenshots((current) => [...current, ...selected]);
    setConversionScreenshotPreviews((current) => [
      ...current,
      ...selected.map((file) => URL.createObjectURL(file))
    ]);
    setConversionError('');
  }

  function removeConversionScreenshot(index: number) {
    const preview = conversionScreenshotPreviews[index];
    if (preview) URL.revokeObjectURL(preview);
    setConversionScreenshots((current) => current.filter((_, itemIndex) => itemIndex !== index));
    setConversionScreenshotPreviews((current) => current.filter((_, itemIndex) => itemIndex !== index));
  }

  function validateConversionDetails() {
    if (!conversionFields.studentName.trim() || !conversionFields.phone1.trim() || !conversionFields.phone2.trim()) {
      return 'Student name, Phone 1 (student) and Phone 2 (parent 1) are required.';
    }
    const phones = [conversionFields.phone1, conversionFields.phone2, conversionFields.phone3].filter(Boolean);
    if (phones.some((phone) => !/^\d{10}$/.test(phone))) {
      return 'Each phone number must contain exactly 10 digits.';
    }
    const amounts = [conversionFields.totalBilled, conversionFields.totalPaid].filter(Boolean);
    if (amounts.some((amount) => !Number.isFinite(Number(amount)) || Number(amount) < 0)) {
      return 'Total billed and total paid must be valid non-negative amounts.';
    }
    return null;
  }

  // Item 9: Admin dashboard "System / Important Links" now lives at
  // its own page (/admin/links, Admin-only) - see SystemLinks.tsx.

  const { data, isLoading, isError } = useQuery({
    queryKey: ['dashboard', hasFullVisibility ? branchFilters : user?.branch, dateFrom, dateTo, workflowFilters],
    queryFn: () =>
      callApi<DashboardData>('dashboard.get', {
        ...(hasFullVisibility && branchFilters.length ? { branches: branchFilters } : {}),
        ...(workflowFilters.length ? { workflows: workflowFilters } : {}),
        ...(dateFrom ? { dateFrom } : {}),
        ...(dateTo ? { dateTo } : {})
      })
  });

  const dashboardRowsQuery = useQuery({
    queryKey: ['dashboard-rows', dashboardSelection, branchFilters, workflowFilters, dateFrom, dateTo],
    queryFn: () => {
      const selectionParams = dashboardSelection?.kind === 'branchWorkflow'
        ? {
            metric: 'branchWorkflow',
            branch: dashboardSelection.branch,
            category: dashboardSelection.category,
            monthly: dashboardSelection.monthly,
          }
        : dashboardSelection?.kind === 'status'
        ? { metric: 'statusDistribution', workflow: dashboardSelection.workflow, status: dashboardSelection.status }
        : dashboardSelection?.kind === 'branchEntries'
          ? { metric: 'monthlyEntries', branch: dashboardSelection.branch }
          : dashboardSelection?.kind === 'branchActivity'
            ? { metric: 'branchActivity', branch: dashboardSelection.branch }
            : { metric: dashboardSelection?.kind === 'metric' ? dashboardSelection.metric : '' };
      return callApi<DashboardRowsResult>('dashboard.rows', {
        ...selectionParams,
        ...(dashboardSelection?.kind !== 'branchEntries' && dashboardSelection?.kind !== 'branchActivity' && dashboardSelection?.kind !== 'branchWorkflow' && hasFullVisibility && branchFilters.length ? { branches: branchFilters } : {}),
        ...(dashboardSelection?.kind !== 'status' && workflowFilters.length ? { workflows: workflowFilters } : {}),
        ...(dateFrom ? { dateFrom } : {}),
        ...(dateTo ? { dateTo } : {})
      });
    },
    enabled: !!dashboardSelection && (
      hasFullVisibility ||
      user?.role === 'SCM' ||
      dashboardSelection.kind === 'branchEntries' ||
      dashboardSelection.kind === 'branchWorkflow'
    )
  });
  const dashboardRows = dashboardRowsQuery.data?.rows ?? [];
  const recordRows = dashboardRows.filter((row): row is DashboardRow => !isDashboardActivityRow(row));
  const activityRows = dashboardRows.filter(isDashboardActivityRow);
  const visibleDashboardRows = recordRows.filter((row) =>
    (!selectedBranches.length || selectedBranches.includes(row.branch)) &&
    (!selectedWorkflows.length || selectedWorkflows.includes(row.workflow)) &&
    (!selectedStatuses.length || selectedStatuses.includes(row.currentStatus))
  );
  const branchOptions = sortBranchNames([...new Set(recordRows.map((row) => row.branch))]);
  const workflowOptions = [...new Set(recordRows.map((row) => row.workflow))];
  const statusOptions = [...new Set(recordRows.map((row) => row.currentStatus))];
  const branchCounts = recordRows.reduce<Record<string, number>>((counts, row) => {
    counts[row.branch] = (counts[row.branch] || 0) + 1;
    return counts;
  }, {});
  const workflowCounts = recordRows.reduce<Record<string, number>>((counts, row) => {
    counts[row.workflow] = (counts[row.workflow] || 0) + 1;
    return counts;
  }, {});
  const statusCounts = recordRows.reduce<Record<string, number>>((counts, row) => {
    counts[row.currentStatus] = (counts[row.currentStatus] || 0) + 1;
    return counts;
  }, {});
  const toggleSelection = (value: string, selected: string[], update: (next: string[]) => void) => {
    update(selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value]);
  };
  const searchTerm = activitySearch.trim().toLocaleLowerCase();
  const visibleActivityRows = activityRows
    .filter((row) =>
      (!selectedActivityActions.length || selectedActivityActions.includes(row.action)) &&
      (!searchTerm || `${row.timestamp} ${row.userEmail} ${row.action} ${row.details}`.toLocaleLowerCase().includes(searchTerm))
    )
    .sort((left, right) => {
      const comparison = activitySort.key === 'timestamp'
        ? Date.parse(left.timestamp) - Date.parse(right.timestamp)
        : left[activitySort.key].localeCompare(right[activitySort.key], undefined, { numeric: true, sensitivity: 'base' });
      return activitySort.direction === 'asc' ? comparison : -comparison;
    });
  const toggleActivitySort = (key: ActivitySortKey) => {
    setActivitySort((current) => ({
      key,
      direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc'
    }));
  };

  useEffect(() => {
    if (!openColumnFilter) return;
    function closeColumnFilterOnOutsideClick(event: MouseEvent) {
      if (event.target instanceof Node && !columnFilterMenuRef.current?.contains(event.target)) {
        setOpenColumnFilter(null);
      }
    }
    document.addEventListener('mousedown', closeColumnFilterOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeColumnFilterOnOutsideClick);
  }, [openColumnFilter]);

  const branchLabel = hasFullVisibility
    ? branchFilters.length ? branchFilters.join(', ') : 'All branches'
    : user?.branch || 'My branch';
  const branchWorkflowChartData = (data?.charts.branchWorkflowCount ?? []).map((entry) => {
    const totals = tableWorkflows.reduce(
      (result, workflow) => {
        const counts = entry.workflows[workflow];
        if (hasFullVisibility && user?.role === 'Head Office') {
          result.adminActive += tableCountMode === 'monthly'
            ? counts?.monthlyAdminActive ?? 0
            : counts?.adminActive ?? 0;
          result.headOfficeActive += tableCountMode === 'monthly'
            ? counts?.monthlyHeadOfficeActive ?? 0
            : counts?.headOfficeActive ?? 0;
        } else {
          result.active += tableCountMode === 'monthly'
            ? counts?.monthlyActive ?? 0
            : counts?.active ?? 0;
        }
        result.approved += tableCountMode === 'monthly'
          ? counts?.monthlyApproved ?? 0
          : counts?.approved ?? 0;
        if (hasFullVisibility && user?.role === 'Head Office') {
          result.adminRejected += tableCountMode === 'monthly'
            ? counts?.monthlyAdminRejected ?? 0
            : counts?.adminRejected ?? 0;
          result.headOfficeRejected += tableCountMode === 'monthly'
            ? counts?.monthlyHeadOfficeRejected ?? 0
            : counts?.headOfficeRejected ?? 0;
        }
        return result;
      },
      {
        active: 0,
        adminActive: 0,
        headOfficeActive: 0,
        approved: 0,
        adminRejected: 0,
        headOfficeRejected: 0,
      },
    );
    const activeTotal = user?.role === 'Head Office'
      ? totals.adminActive + totals.headOfficeActive
      : totals.active;
    const rejectedTotal = user?.role === 'Head Office'
      ? totals.adminRejected + totals.headOfficeRejected
      : 0;
    return {
      branch: entry.branch,
      ...totals,
      stackTotal: activeTotal + totals.approved + rejectedTotal,
    };
  });
  const workflowLabel = workflowFilters.length ? workflowFilters.join(', ') : 'All workflows';
  const workflowPath = (workflow: string) => {
    if (workflow === 'Inactive') return '/inactive';
    if (workflow === 'Transfer') return '/transfer';
    return '/students';
  };
  const openWorkflowPage = (workflow: string, tab: 'active' | 'completed') => {
    navigate(`${workflowPath(workflow)}?tab=${tab}`);
  };
  const openStatusDistribution = (workflow: DashboardWorkflow, status: string) => {
    setOpenColumnFilter(null);
    setSelectedBranches([]);
    setSelectedWorkflows([]);
    setSelectedStatuses([]);
    setSelectedActivityActions([]);
    setActivitySearch('');
    setDashboardSelection({ kind: 'status', workflow, status });
  };
  const openBranchEntries = (branch: string) => {
    setOpenColumnFilter(null);
    setSelectedBranches([]);
    setSelectedWorkflows([]);
    setSelectedStatuses([]);
    setDashboardSelection({ kind: 'branchEntries', branch });
  };
  const openBranchWorkflowDetails = (entry: unknown, category: string) => {
    if (typeof entry !== 'object' || entry === null) return;
    const chartEntry = entry as { branch?: unknown; payload?: { branch?: unknown } };
    const branch = typeof chartEntry.branch === 'string'
      ? chartEntry.branch
      : typeof chartEntry.payload?.branch === 'string'
        ? chartEntry.payload.branch
        : '';
    if (!branch) return;
    setOpenColumnFilter(null);
    setSelectedBranches([]);
    setSelectedWorkflows([]);
    setSelectedStatuses([]);
    setDashboardSelection({
      kind: 'branchWorkflow',
      branch,
      category,
      monthly: tableCountMode === 'monthly',
    });
  };
  const openBranchActivity = (branch: string) => {
    setOpenColumnFilter(null);
    setSelectedActivityActions([]);
    setActivitySearch('');
    setActivitySort({ key: 'timestamp', direction: 'desc' });
    setDashboardSelection({ kind: 'branchActivity', branch });
  };
  const openDashboardRow = (row: DashboardRow) => {
    const tab = row.tab === 'completed' ? 'completed' : 'active';
    navigate(`${workflowPath(row.workflow)}?tab=${tab}&search=${encodeURIComponent(row.mid)}&openMid=${encodeURIComponent(row.mid)}`);
    setDashboardSelection(null);
  };
  const dateRangeLabel =
    dateFrom || dateTo ? `${dateFrom || 'Start'} to ${dateTo || 'Today'}` : null;

  function handleDownload(format: 'csv' | 'xlsx' | 'pdf') {
    if (!data) return;
    setDownloading(true);
    setDownloadOpen(false);
    setDownloadMenuLevel('root');
    setDownloadError(null);
    try {
      const base = `sdms_dashboard_${getIstDateStamp()}`;
      const rows = [
        ...visibleCardDefs.map(({ key, label }) => ({ Section: 'KPI', Item: label, Pending: '', Active: '', Approved: '', Rejected: '', Total: String(data.cards[key]) })),
        ...data.charts.workflowComparison.map((w) => ({ Section: 'Workflow', Item: w.workflow, Pending: '', Active: String(w.active), Approved: String(w.approved), Rejected: hasFullVisibility ? String(w.rejected) : '', Total: String(w.total) })),
        ...data.charts.branchComparison.map((b) => ({ Section: 'Branch', Item: b.branch, Pending: String(b.pending), Active: '', Approved: String(b.approved), Rejected: '', Total: String(b.total) }))
      ];
      if (format === 'csv') {
        const headers = Object.keys(rows[0]);
        const esc = (v: unknown) => { const x = v == null ? '' : String(v); return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
        const csv = [headers.join(','), ...rows.map(r => headers.map(h => esc(r[h as keyof typeof r])).join(','))].join('\n');
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' })); a.download = `${base}.csv`; a.click();
      } else if (format === 'xlsx') {
        const ws = XLSX.utils.json_to_sheet(rows); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Dashboard'); XLSX.writeFile(wb, `${base}.xlsx`);
      } else {
        downloadOverviewPdf(data, branchLabel, dateRangeLabel);
      }
    } finally {
      setDownloading(false);
    }
  }

  async function handleDataDownload(format: 'csv' | 'xlsx' | 'pdf') {
    setDownloading(true);
    setDownloadOpen(false);
    setDownloadMenuLevel('root');
    setDownloadError(null);
    try {
      const exportData = await callApi<DashboardExportData>('dashboard.exportData', {
        ...(hasFullVisibility && branchFilters.length ? { branches: branchFilters } : {}),
        ...(dateFrom ? { dateFrom } : {}),
        ...(dateTo ? { dateTo } : {})
      });
      downloadDashboardDataFile(format, exportData);
    } catch (error) {
      const detail = error instanceof ApiError
        ? error.code
        : error instanceof Error ? error.message : 'Unexpected error';
      setDownloadError(`Could not download data: ${detail}`);
    } finally {
      setDownloading(false);
    }
  }

  async function handleAreaConversionDownload() {
    setDownloading(true);
    setDownloadOpen(false);
    setDownloadError(null);
    try {
      const report = await callApi<AreaConversionReport>('dashboard.conversionReport', {
        ...(hasFullVisibility && branchFilters.length ? { branches: branchFilters } : {}),
        ...(dateFrom ? { dateFrom } : {}),
        ...(dateTo ? { dateTo } : {})
      });
      const worksheet = XLSX.utils.aoa_to_sheet([
        report.columns,
        ...report.rows.map((row) => report.columns.map((column) => row[column] ?? ''))
      ]);
      const rateColumn = report.columns.indexOf('Conversion Rate');
      if (rateColumn >= 0) {
        report.rows.forEach((_, index) => {
          const address = XLSX.utils.encode_cell({ r: index + 1, c: rateColumn });
          if (worksheet[address]) worksheet[address].z = '0.00%';
        });
      }
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Conversion by Area');
      XLSX.writeFile(
        workbook,
        `area_wise_conversion_report_${getIstDateStamp()}.xlsx`
      );
    } catch (error) {
      const detail = error instanceof ApiError
        ? error.code
        : error instanceof Error ? error.message : 'Unexpected error';
      setDownloadError(`Could not download conversion report: ${detail}`);
    } finally {
      setDownloading(false);
    }
  }

  function toggleDownloadMenu() {
    if (downloadOpen) {
      setDownloadOpen(false);
      return;
    }
    setDownloadMenuLevel(canDownloadData ? 'root' : 'dashboard');
    setDownloadError(null);
    setDownloadOpen(true);
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 pb-4 border-b border-ink-100 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg">Welcome, {user?.name}</h2>
          <p className="text-xs text-ink-700/60 mt-0.5">
            {hasFullVisibility
              ? branchFilters.length
                ? `Overview for ${branchFilters.join(', ')}.`
                : 'Overview across every branch.'
              : `Overview for ${user?.branch}.`}
            {workflowFilters.length ? ` Workflow: ${workflowLabel}.` : ''}
            {dateRangeLabel ? ` Filtered ${dateRangeLabel}.` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          {hasFullVisibility && <GlobalMidSearch />}
          <button
            onClick={openFilters}
            className="flex items-center gap-1.5 rounded-md border border-ink-200 px-3 py-1.5 text-xs text-ink-700/80 hover:bg-paper transition-colors"
          >
            <SlidersHorizontal size={13} />
            Filters
            {activeFilterCount > 0 && (
              <span className="ml-0.5 inline-flex items-center justify-center h-5 min-w-[20px] px-1 rounded-full bg-amber text-white text-xs font-medium">
                {activeFilterCount}
              </span>
            )}
          </button>

          <div className="relative z-30">
            <button
              onClick={toggleDownloadMenu}
              disabled={!data || downloading}
              aria-label="Download"
              title="Download"
              className="flex items-center gap-1.5 rounded-md bg-ink-900 text-paper px-3 py-1.5 text-xs hover:bg-ink-700 transition-colors disabled:opacity-60"
            >
              <Download size={13} />
              {user?.role !== 'SCM' && (downloading ? 'Preparing…' : 'Download')}
              <ChevronDown size={12} className={downloadOpen ? 'rotate-180' : ''} />
            </button>
            {downloadOpen && (
              <div className="absolute right-0 mt-2 w-52 rounded-md border border-ink-100 bg-white shadow-panel py-1.5 z-30">
                {downloadMenuLevel === 'root' && canDownloadData ? (
                  <>
                    <button onClick={() => setDownloadMenuLevel('dashboard')} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-paper">
                      <FileText size={15} /> Dashboard
                    </button>
                    <button onClick={() => setDownloadMenuLevel('data')} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-paper">
                      <FileSpreadsheet size={15} /> Data
                    </button>
                    <button onClick={() => void handleAreaConversionDownload()} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-paper">
                      <FileSpreadsheet size={15} /> Area Conversion (.xlsx)
                    </button>
                  </>
                ) : (
                  <>
                    {canDownloadData && (
                      <button onClick={() => setDownloadMenuLevel('root')} className="w-full px-3 py-2 text-xs text-left text-ink-700/60 hover:bg-paper">
                        ← Dashboard / Data
                      </button>
                    )}
                    <p className="px-3 py-1 text-xs font-medium text-ink-700/60">
                      {downloadMenuLevel === 'data' ? 'Download data as' : 'Download dashboard as'}
                    </p>
                    <button
                      onClick={() => downloadMenuLevel === 'data' ? void handleDataDownload('csv') : handleDownload('csv')}
                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-paper"
                    >
                      <FileText size={15} /> CSV (.csv)
                    </button>
                    <button
                      onClick={() => downloadMenuLevel === 'data' ? void handleDataDownload('xlsx') : handleDownload('xlsx')}
                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-paper"
                    >
                      <FileSpreadsheet size={15} /> Excel (.xlsx)
                    </button>
                    <button
                      onClick={() => downloadMenuLevel === 'data' ? void handleDataDownload('pdf') : handleDownload('pdf')}
                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-paper"
                    >
                      <FileDown size={15} /> PDF (.pdf)
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {activeFilterCount > 0 && (
            <button
              onClick={clearAllFilters}
              className="flex items-center gap-1 text-sm text-ink-700/50 hover:text-ink-700 transition-colors px-1"
            >
              <X size={13} />
              Clear filters
            </button>
          )}

          {downloadError && <p role="alert" className="basis-full text-right text-xs text-reject">{downloadError}</p>}

        </div>
      </div>

      {/* Filters slide-over panel */}
      <div className={`fixed inset-x-0 top-12 bottom-0 z-40 ${filtersOpen ? '' : 'pointer-events-none'}`} aria-hidden={!filtersOpen}>
        <div
          onClick={() => setFiltersOpen(false)}
          className={`absolute inset-0 bg-ink-950/40 transition-opacity duration-200 ${
            filtersOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />
        <div
          className={`absolute right-0 top-0 h-full w-full max-w-sm bg-white shadow-panel flex flex-col transition-transform duration-300 ${
            filtersOpen ? 'translate-x-0' : 'translate-x-full'
          }`}
        >
          <div className="flex items-start justify-between px-5 py-4 border-b border-ink-100">
            <div>
              <h3 className="font-display text-lg">Filters</h3>
              <p className="text-xs text-ink-700/60 mt-0.5">
                Narrow the report by branch, workflow, and date range.
              </p>
            </div>
            <button
              onClick={() => setFiltersOpen(false)}
              className="text-ink-700/50 hover:text-ink-900 transition-colors"
            >
              <X size={18} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
            {hasFullVisibility && (
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="block text-xs font-medium text-ink-700/70">Branches</label>
                  <button type="button" onClick={() => setDraftBranches([])} className="text-xs text-ink-700/60 hover:text-ink-900">
                    All branches
                  </button>
                </div>
                <div className="max-h-48 overflow-y-auto rounded-md border border-ink-200 p-2">
                  {(branchesQuery.data || []).map((branch) => (
                    <label key={branch} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-paper">
                      <input
                        type="checkbox"
                        checked={draftBranches.includes(branch)}
                        onChange={() => toggleSelection(branch, draftBranches, setDraftBranches)}
                      />
                      <span>{branch}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="block text-xs font-medium text-ink-700/70">Workflows</label>
                <button type="button" onClick={() => setDraftWorkflows([])} className="text-xs text-ink-700/60 hover:text-ink-900">
                  All workflows
                </button>
              </div>
              <div className="rounded-md border border-ink-200 p-2">
                {(['Discontinue', 'Inactive', 'Transfer'] as const).map((workflow) => (
                  <label key={workflow} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-paper">
                    <input
                      type="checkbox"
                      checked={draftWorkflows.includes(workflow)}
                      onChange={() => toggleSelection(workflow, draftWorkflows, setDraftWorkflows)}
                    />
                    <span>{workflow}</span>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-ink-700/70 mb-1.5">Date range</label>
              <div className="flex items-center gap-2">
                <input
                  type="date"
                  value={draftDateFrom}
                  max={draftDateTo || undefined}
                  onChange={(e) => setDraftDateFrom(e.target.value)}
                  className="w-full rounded-md border border-ink-200 px-2.5 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-ink-900"
                />
                <span className="text-xs text-ink-700/40 shrink-0">to</span>
                <input
                  type="date"
                  value={draftDateTo}
                  min={draftDateFrom || undefined}
                  onChange={(e) => setDraftDateTo(e.target.value)}
                  className="w-full rounded-md border border-ink-200 px-2.5 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-ink-900"
                />
              </div>
            </div>
          </div>

          <div className="flex items-center gap-3 px-5 py-4 border-t border-ink-100">
            <button
              onClick={clearDraftFilters}
              className="flex-1 rounded-md border border-ink-200 py-2.5 text-sm text-ink-700/80 hover:bg-paper transition-colors"
            >
              Clear all
            </button>
            <button
              onClick={applyFilters}
              className="flex-1 rounded-md bg-ink-900 text-paper py-2.5 text-sm hover:bg-ink-700 transition-colors"
            >
              Apply filters
            </button>
          </div>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto pt-6 pr-6 space-y-8">
        {isLoading && <p className="text-sm text-ink-700/60">Loading dashboard…</p>}
        {isError && (
          <p className="text-sm text-reject">Couldn&rsquo;t load dashboard data. Please refresh.</p>
        )}

        {user?.role === 'SCM' && (
          <section className="rounded-lg border border-ink-100 bg-white p-5 shadow-panel">
            <h3 className="text-sm font-medium">Find an inactive student to discontinue</h3>
            <p className="mt-1 text-xs text-ink-700/60">
              Search approved inactive students by MID. Results are limited to your branch.
            </p>
            <div className="relative mt-3 max-w-xl">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-700/40" />
              <input
                type="search"
                value={inactiveMidSearch}
                onChange={(event) => setInactiveMidSearch(event.target.value)}
                placeholder="Enter at least 2 MID characters"
                className="w-full rounded-md border border-ink-200 py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900"
              />
            </div>
            {inactiveMidSearch.trim().length === 1 && (
              <p className="mt-2 text-xs text-ink-700/50">Enter at least 2 characters to search.</p>
            )}
            {convertibleSearchQuery.isFetching && (
              <p className="mt-3 flex items-center gap-2 text-sm text-ink-700/60">
                <Loader2 size={15} className="animate-spin" /> Searching…
              </p>
            )}
            {convertibleSearchQuery.isError && (
              <p className="mt-3 text-sm text-reject">Couldn&rsquo;t search inactive students. Please try again.</p>
            )}
            {convertibleSearchQuery.data && (
              convertibleSearchQuery.data.length > 0 ? (
                <ul className="mt-3 max-w-xl divide-y divide-ink-100 rounded-md border border-ink-100">
                  {convertibleSearchQuery.data.map((student) => (
                    <li key={student.MID}>
                      <button
                        type="button"
                        onClick={() => openConversion(student)}
                        className="w-full px-3 py-2.5 text-left hover:bg-paper"
                      >
                        <span className="block text-sm font-medium">{student['Student Name']}</span>
                        <span className="mt-0.5 block font-mono text-xs text-ink-700/60">{student.MID}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-sm text-ink-700/60">No approved inactive students in your branch match that MID.</p>
              )
            )}
          </section>
        )}

        {data && (
          <>
          <div className={`grid grid-cols-2 md:grid-cols-3 ${hasFullVisibility ? 'lg:grid-cols-6' : 'lg:grid-cols-5'} gap-4`}>
            {visibleCardDefs.map(({ key, label, accent, tint, icon: Icon }) => (
              hasFullVisibility || (user?.role === 'SCM' && key === 'approved') ? (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDashboardSelection({ kind: 'metric', metric: key })}
                  aria-label={`View ${label.toLowerCase()} records`}
                  className="text-left bg-white rounded-lg border border-ink-100 shadow-panel px-4 py-4 flex flex-col gap-3 hover:border-ink-300 hover:shadow-md transition-shadow"
                >
                  <div className="flex items-center justify-between">
                    <p className="text-xs text-ink-700/60">{label}</p>
                    <span className={`flex items-center justify-center h-7 w-7 rounded-md ${tint} ${accent}`}>
                      <Icon size={14} />
                    </span>
                  </div>
                  <p className={`font-display text-3xl ${accent}`}>{data.cards[key]}</p>
                </button>
              ) : (
                <div
                  key={key}
                  className="bg-white rounded-lg border border-ink-100 shadow-panel px-4 py-4 flex flex-col gap-3"
                >
                <div className="flex items-center justify-between">
                  <p className="text-xs text-ink-700/60">{label}</p>
                  <span className={`flex items-center justify-center h-7 w-7 rounded-md ${tint} ${accent}`}>
                    <Icon size={14} />
                  </span>
                </div>
                <p className={`font-display text-3xl ${accent}`}>{data.cards[key]}</p>
                </div>
              )
            ))}
          </div>

          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              {data.charts.workflowComparison.map((w) => (
                <div key={w.workflow} className="bg-white rounded-lg border border-ink-100 shadow-panel p-4">
                  <p className="text-sm font-medium">{w.workflow}</p>
                  <div className={`grid ${hasFullVisibility ? 'grid-cols-4' : 'grid-cols-3'} gap-2 mt-3 text-center`}>
                    <button type="button" onClick={() => openWorkflowPage(w.workflow, 'active')} aria-label={`Open ${w.workflow} active records`} className="rounded hover:bg-paper focus:outline-none focus:ring-2 focus:ring-ink-900">
                      <p className="text-xs text-ink-700/50">Pending</p>
                      <p className="font-display text-xl text-amber">{w.pending}</p>
                      {hasFullVisibility && (
                        <p className="mt-1 text-[10px] leading-4 text-ink-700/60">
                          Admin: {w.pendingAdmin}<br />Head Office: {w.pendingHeadOffice}
                        </p>
                      )}
                    </button>
                    <button type="button" onClick={() => openWorkflowPage(w.workflow, 'completed')} aria-label={`Open ${w.workflow} approved records`} className="rounded hover:bg-paper focus:outline-none focus:ring-2 focus:ring-ink-900">
                      <p className="text-xs text-ink-700/50">Approved</p><p className="font-display text-xl text-approve">{w.approved}</p>
                    </button>
                    {hasFullVisibility && (
                      <div>
                        <p className="text-xs text-ink-700/50">Rejected</p><p className="font-display text-xl text-reject">{w.rejected}</p>
                      </div>
                    )}
                    <button type="button" onClick={() => openWorkflowPage(w.workflow, 'active')} aria-label={`Open ${w.workflow} records`} className="rounded hover:bg-paper focus:outline-none focus:ring-2 focus:ring-ink-900">
                      <p className="text-xs text-ink-700/50">Total</p><p className="font-display text-xl">{w.total}</p>
                    </button>
                  </div>
                </div>
              ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
            <div className="bg-white rounded-lg border border-ink-100 shadow-panel p-5 flex flex-col min-w-0 lg:col-span-2">
              <div className="flex items-center justify-between mb-3 shrink-0">
                <div>
                  <h3 className="text-sm font-medium">Records by branch and workflow</h3>
                  {branchWorkflowView === 'chart' && (
                    <p className="mt-1 text-[11px] text-ink-700/50">Select a bar to view its records</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <div className="inline-flex rounded-md border border-ink-200 bg-paper p-0.5" role="group" aria-label="Count period">
                    {(['monthly', 'total'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setTableCountMode(mode)}
                        aria-pressed={tableCountMode === mode}
                        className={`rounded px-3 py-1 text-xs font-medium transition-colors ${
                          tableCountMode === mode
                            ? 'bg-ink-900 text-white'
                            : 'text-ink-700/60 hover:text-ink-900'
                        }`}
                      >
                        {mode === 'monthly' ? 'Monthly' : 'Total'}
                      </button>
                    ))}
                  </div>
                  <div className="inline-flex rounded-md border border-ink-200 bg-paper p-0.5" role="group" aria-label="Display mode">
                    <button
                      type="button"
                      onClick={() => setBranchWorkflowView('table')}
                      aria-pressed={branchWorkflowView === 'table'}
                      className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition-colors ${
                        branchWorkflowView === 'table'
                          ? 'bg-ink-900 text-white'
                          : 'text-ink-700/60 hover:text-ink-900'
                      }`}
                    >
                      <Table2 size={13} />
                      Table
                    </button>
                    <button
                      type="button"
                      onClick={() => setBranchWorkflowView('chart')}
                      aria-pressed={branchWorkflowView === 'chart'}
                      className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition-colors ${
                        branchWorkflowView === 'chart'
                          ? 'bg-ink-900 text-white'
                          : 'text-ink-700/60 hover:text-ink-900'
                      }`}
                    >
                      <BarChart3 size={13} />
                      Chart
                    </button>
                  </div>
                </div>
              </div>
              {branchWorkflowView === 'table' ? (
              <div className="branch-workflow-scroll relative max-h-[448px] overflow-y-auto overflow-x-auto bg-white">
                <table className="branch-workflow-table w-full min-w-[760px] border-separate border-spacing-0 text-xs text-right">
                  <thead className="sticky top-0 z-30 bg-white">
                    <tr className="bg-white">
                      <th rowSpan={2} className="branch-workflow-branch-header h-8 border-b border-ink-100 bg-white px-2 py-0 text-left font-medium">
                        Branch
                      </th>
                      {tableWorkflows.map((workflow) => (
                        <th key={workflow} colSpan={tableCountColumns.length} className="h-8 border-b border-ink-100 bg-white px-2 py-0 text-center font-medium">
                          {workflow}
                        </th>
                      ))}
                    </tr>
                    <tr className="bg-white text-ink-700/60">
                      {tableWorkflows.flatMap((workflow) => (
                        tableCountColumns.map((label) => (
                          <th key={`${workflow}-${label}`} className="h-8 border-b border-ink-100 bg-white px-2 py-0 font-medium">
                            {label}
                          </th>
                        ))
                      ))}
                      <th className="h-8 whitespace-nowrap border-b border-ink-100 bg-white px-2 py-0 text-center font-medium">
                        Grand Total
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.charts.branchWorkflowCount.map((entry) => (
                      <tr key={entry.branch} className="h-8 border-b border-ink-50 last:border-0">
                        <th className="branch-workflow-branch-cell h-8 px-2 py-0 text-left font-medium whitespace-nowrap">{entry.branch}</th>
                        {tableWorkflows.flatMap((workflow) => {
                            const counts = entry.workflows[workflow];
                            const active = tableCountMode === 'monthly'
                              ? isHeadOfficeUser
                                ? (counts?.monthlyAdminActive ?? 0) + (counts?.monthlyHeadOfficeActive ?? 0)
                                : counts?.monthlyActive ?? 0
                              : isHeadOfficeUser
                                ? (counts?.adminActive ?? 0) + (counts?.headOfficeActive ?? 0)
                                : counts?.active ?? 0;
                            const approved = tableCountMode === 'monthly'
                              ? counts?.monthlyApproved ?? 0
                              : counts?.approved ?? 0;
                            const rejected = tableCountMode === 'monthly'
                              ? counts?.monthlyRejected ?? 0
                              : counts?.rejected ?? 0;
                            const total = tableCountMode === 'monthly'
                              ? counts?.monthlyTotal ?? 0
                              : counts?.total ?? 0;
                            const workflowCounts = [
                              <td key={`${workflow}-active`} className="h-8 px-2 py-0">{active}</td>,
                              <td key={`${workflow}-approved`} className="h-8 px-2 py-0">{approved}</td>,
                              <td key={`${workflow}-rejected`} className="h-8 px-2 py-0 text-reject">{rejected}</td>,
                              <td key={`${workflow}-total`} className="h-8 px-2 py-0 font-medium">{total}</td>
                            ];
                            return workflowCounts;
                          })}
                        <td className="h-8 px-2 py-0 font-semibold">
                          {tableWorkflows.reduce(
                            (total, workflow) => total + (
                              tableCountMode === 'monthly'
                                ? entry.workflows[workflow]?.monthlyTotal ?? 0
                                : entry.workflows[workflow]?.total ?? 0
                            ),
                            0,
                          )}
                        </td>
                      </tr>
                    ))}
                    {data.charts.branchWorkflowCount.length === 0 && (
                      <tr>
                        <td colSpan={2 + tableCountColumns.length * tableWorkflows.length} className="px-2 py-6 text-center text-ink-700/50">
                          No branch records found.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              ) : (
                <div className="branch-workflow-scroll max-h-[448px] overflow-y-auto overflow-x-hidden bg-white">
                  {branchWorkflowChartData.length ? (
                    <div
                      style={{
                        width: Math.max(700, branchWorkflowChartData.length * 58),
                        height: 360,
                      }}
                    >
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart
                          data={branchWorkflowChartData}
                          margin={{ top: 20, right: 20, bottom: 16, left: 8 }}
                        >
                          <CartesianGrid strokeDasharray="3 3" />
                          <XAxis
                            dataKey="branch"
                            tick={{ fontSize: 10 }}
                            interval={0}
                            angle={-35}
                            textAnchor="end"
                            height={64}
                          />
                          <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                          <Tooltip
                            cursor={{ fill: 'rgba(15, 23, 42, 0.04)' }}
                            content={({ active, payload, label }) => {
                              if (!active || !payload?.length) return null;
                              const visibleItems = payload.filter((item) => item.value !== undefined);
                              const total = visibleItems.reduce(
                                (sum, item) => sum + Number(item.value ?? 0),
                                0,
                              );
                              return (
                                <div className="min-w-[180px] rounded-lg border border-ink-100 bg-white p-3 shadow-panel">
                                  <p className="mb-2 border-b border-ink-100 pb-2 text-sm font-semibold text-ink-900">
                                    {label}
                                  </p>
                                  <div className="space-y-1.5">
                                    {visibleItems.map((item) => (
                                      <div key={item.dataKey} className="flex items-center justify-between gap-5 text-xs">
                                        <span className="flex items-center gap-2 text-ink-700/70">
                                          <span
                                            className="h-2 w-2 rounded-full"
                                            style={{ backgroundColor: item.color }}
                                          />
                                          {item.name}
                                        </span>
                                        <span className="font-semibold tabular-nums text-ink-900">
                                          {item.value}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                  <div className="mt-2 flex items-center justify-between border-t border-ink-100 pt-2 text-xs">
                                    <span className="font-medium text-ink-700">Stack total</span>
                                    <span className="font-semibold tabular-nums text-ink-900">{total}</span>
                                  </div>
                                </div>
                              );
                            }}
                          />
                          <Legend />
                          {user?.role === 'Head Office' ? (
                            <>
                              <Bar dataKey="adminActive" name="Admin Active" stackId="records" fill="#3478d4" style={{ cursor: 'pointer' }} onClick={(entry: unknown) => openBranchWorkflowDetails(entry, 'adminActive')} />
                              <Bar dataKey="headOfficeActive" name="Head Office Active" stackId="records" fill="#22a699" style={{ cursor: 'pointer' }} onClick={(entry: unknown) => openBranchWorkflowDetails(entry, 'headOfficeActive')} />
                            </>
                          ) : (
                            <Bar dataKey="active" name="Active" stackId="records" fill="#3478d4" style={{ cursor: 'pointer' }} onClick={(entry: unknown) => openBranchWorkflowDetails(entry, 'active')} />
                          )}
                          <Bar dataKey="approved" name="Approved" stackId="records" fill="#ed6b3b" style={{ cursor: 'pointer' }} onClick={(entry: unknown) => openBranchWorkflowDetails(entry, 'approved')} />
                          {user?.role === 'Head Office' ? (
                            <>
                              <Bar dataKey="adminRejected" name="Admin Rejected" stackId="records" fill="#dc2626" style={{ cursor: 'pointer' }} onClick={(entry: unknown) => openBranchWorkflowDetails(entry, 'adminRejected')} />
                              <Bar dataKey="headOfficeRejected" name="Head Office Rejected" stackId="records" fill="#9333ea" style={{ cursor: 'pointer' }} onClick={(entry: unknown) => openBranchWorkflowDetails(entry, 'headOfficeRejected')}>
                                <LabelList
                                  dataKey="stackTotal"
                                  position="top"
                                  fill="#374151"
                                  fontSize={10}
                                  formatter={(value: number) => value || ''}
                                />
                              </Bar>
                            </>
                          ) : (
                            null
                          )}
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  ) : (
                    <p className="py-6 text-center text-xs text-ink-700/50">No branch records found.</p>
                  )}
                </div>
              )}
            </div>

            {(['Discontinue', 'Inactive', 'Transfer'] as const)
              .filter((workflow) => !workflowFilters.length || workflowFilters.includes(workflow))
              .map((workflow) => {
              const rows = data.charts.statusDistribution[workflow];
              const statusTotal = rows.reduce((total, entry) => total + entry.count, 0);
              return (
                <div key={workflow} className={`bg-white rounded-lg border border-ink-100 shadow-panel p-5 flex flex-col ${workflow === 'Discontinue' ? 'lg:col-span-2' : ''}`}>
                  <div className="mb-3 flex items-center justify-between gap-3 shrink-0">
                    <h3 className="text-sm font-medium">Status distribution — {workflow}</h3>
                    <span className="rounded-full bg-paper px-2.5 py-1 text-[11px] font-medium tabular-nums text-ink-700/70">
                      Total: {statusTotal}
                    </span>
                  </div>
                  <div className="h-[300px] w-full">
                    {rows.length ? (
                      workflow === 'Discontinue' ? (
                        <ResponsiveContainer width="100%" height="100%">
                          <BarChart data={rows} margin={{ left: 8, right: 24, top: 12, bottom: 36 }}>
                            <CartesianGrid strokeDasharray="3 3" stroke="#eee" horizontal={false} />
                            <XAxis
                              dataKey="status"
                              tick={{ fontSize: 10 }}
                              angle={-30}
                              textAnchor="end"
                              height={72}
                              interval={0}
                            />
                            <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                            <Tooltip />
                            <Bar
                              dataKey="count"
                              radius={[4, 4, 0, 0]}
                              barSize={28}
                              cursor={hasFullVisibility ? 'pointer' : 'default'}
                              onClick={hasFullVisibility
                                ? (entry) => openStatusDistribution(workflow, String(entry.status ?? ''))
                                : undefined}
                            >
                              <LabelList dataKey="count" position="top" fill="#0E1230" fontSize={10} />
                              {rows.map((entry, index) => (
                                <Cell key={entry.status} fill={shadeForRank(index)} />
                              ))}
                            </Bar>
                          </BarChart>
                        </ResponsiveContainer>
                      ) : (
                        <ResponsiveContainer width="100%" height="100%">
                          <PieChart margin={{ top: 20, right: 56, bottom: 20, left: 56 }}>
                            <Tooltip />
                            <Pie
                              data={rows}
                              dataKey="count"
                              nameKey="status"
                              cx="50%"
                              cy="50%"
                              outerRadius="64%"
                              label={({ x, cx, y, name, percent }) => {
                                const labelX = Number(x ?? 0);
                                return (
                                  <text
                                    x={labelX}
                                    y={Number(y ?? 0)}
                                    textAnchor={labelX > Number(cx ?? 0) ? 'start' : 'end'}
                                    fill="#0E1230"
                                    fontSize={10}
                                    fontWeight={500}
                                  >
                                    <tspan x={labelX} dy="-0.2em">{name}</tspan>
                                    <tspan x={labelX} dy="1.25em">{Math.round(Number(percent ?? 0) * 100)}%</tspan>
                                  </text>
                                );
                              }}
                              labelLine={{ stroke: '#64748b', strokeWidth: 1 }}
                              cursor={hasFullVisibility ? 'pointer' : 'default'}
                              onClick={hasFullVisibility
                                ? (entry) => openStatusDistribution(workflow, String(entry.status ?? ''))
                                : undefined}
                            >
                              {rows.map((entry, index) => (
                                <Cell key={entry.status} fill={shadeForRank(index)} />
                              ))}
                            </Pie>
                          </PieChart>
                        </ResponsiveContainer>
                      )
                    ) : (
                      <p className="py-6 text-center text-xs text-ink-700/50">No status counts found.</p>
                    )}
                  </div>
                </div>
              );
              })}

            {hasFullVisibility && (
              <div className="bg-white rounded-lg border border-ink-100 shadow-panel p-5 flex flex-col">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h3 className="text-sm font-medium shrink-0">Today&rsquo;s Branch Activity</h3>
                  <span className="text-xs text-ink-700/50">Click a bar to view logs</span>
                </div>
                <div className="flex-1 min-h-[220px]">
                  {data.charts.dailyBranchCount.length ? (
                    <ResponsiveContainer width="100%" height={260}>
                      <BarChart data={data.charts.dailyBranchCount} margin={{ bottom: 8 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#eee" />
                        <XAxis dataKey="branch" tick={{ fontSize: 10 }} interval={0} angle={-30} textAnchor="end" height={60} />
                        <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                        <Tooltip formatter={(value: number) => [value, 'Activities']} />
                        <Bar
                          dataKey="count"
                          name="Activities"
                          radius={[4, 4, 0, 0]}
                          cursor="pointer"
                          onClick={(entry: { branch?: string }) => entry?.branch && openBranchActivity(entry.branch)}
                        >
                          {data.charts.dailyBranchCount.map((entry, index) => (
                            <Cell key={entry.branch} fill={shadeForRank(index)} />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  ) : (
                    <div className="flex h-[260px] items-center justify-center text-sm text-ink-700/50">
                      No branch activity today
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="bg-white rounded-lg border border-ink-100 shadow-panel p-5 flex flex-col">
              <h3 className="text-sm font-medium mb-3 shrink-0">Monthly chart</h3>
              <div className="flex-1 min-h-[220px]">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={data.charts.monthlyTrend}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#eee" />
                    <XAxis dataKey="label" tick={{ fontSize: 10 }} interval={2} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                    <Tooltip />
                    <Line type="monotone" dataKey="count" stroke="#12163F" strokeWidth={2} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white rounded-lg border border-ink-100 shadow-panel p-5 flex flex-col lg:col-span-2">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium shrink-0">Entries this month by branch</h3>
                <span className="text-xs text-ink-700/50">Click a bar to view entries</span>
              </div>
              <div className="flex-1 min-h-[220px]">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={data.charts.monthlyBranchCount} margin={{ bottom: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#eee" />
                    <XAxis dataKey="branch" tick={{ fontSize: 10 }} interval={0} angle={-30} textAnchor="end" height={60} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                    <Tooltip formatter={(value: number) => [value, 'Entries']} />
                    <Bar
                      dataKey="count"
                      name="Entries"
                      radius={[4, 4, 0, 0]}
                      cursor="pointer"
                      onClick={(entry: { branch?: string }) => entry?.branch && openBranchEntries(entry.branch)}
                    >
                      {data.charts.monthlyBranchCount.map((entry, index) => (
                        <Cell key={entry.branch} fill={shadeForRank(index)} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            {hasFullVisibility && !branchFilters.length && data.charts.branchComparison.length > 0 && (() => {
              // Sort highest -> lowest so the shade scale and the bar order agree.
              const sortedBranches = [...data.charts.branchComparison].sort((a, b) => b.total - a.total);
              return (
                <div className="bg-white rounded-lg border border-ink-100 shadow-panel p-5 lg:col-span-2">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-medium">Entries by branch</h3>
                    <p className="text-xs text-ink-700/50">Click a bar or row to drill into that branch</p>
                  </div>
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={sortedBranches}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#eee" />
                      <XAxis dataKey="branch" tick={{ fontSize: 10 }} interval={0} angle={-30} textAnchor="end" height={60} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                      <Tooltip />
                      <Bar
                        dataKey="total"
                        radius={[4, 4, 0, 0]}
                        cursor="pointer"
                        onClick={(bar: { branch?: string }) => {
                          if (!bar?.branch) return;
                          setBranchFilters([bar.branch]);
                        }}
                      >
                        {sortedBranches.map((entry, index) => (
                          <Cell key={entry.branch} fill={shadeForRank(index)} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              );
            })()}

            {/* Once branches are selected (via the table/chart above, or the
                Filters panel), show a way back to every branch without
                having to reopen Filters - keeps the drill-down a single
                click each way. */}
            {hasFullVisibility && branchFilters.length > 0 && (
              <div className="bg-white rounded-lg border border-ink-100 shadow-panel p-4 lg:col-span-2 flex items-center justify-between">
                <p className="text-sm">
                  Viewing selected branches: <span className="font-medium">{branchFilters.join(', ')}</span>.
                </p>
                <button
                  onClick={() => setBranchFilters([])}
                  className="flex items-center gap-1 text-sm text-ink-700/60 hover:text-ink-900 transition-colors"
                >
                  <X size={13} />
                  Back to all branches
                </button>
              </div>
            )}
          </div>
        </>
        )}
      </div>

      {dashboardSelection && (
        <div className="fixed inset-0 z-50 bg-ink-950/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div
            className="w-[80vw] min-w-[min(95vw,36rem)] h-[80vh] min-h-[18rem] max-w-[95vw] max-h-[90vh] resize overflow-hidden bg-white rounded-lg shadow-panel flex flex-col"
            style={{ resize: 'both' }}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-ink-100">
              <div>
                <h3 className="font-display text-lg">
                  {dashboardSelection.kind === 'metric'
                    ? `${CARD_DEFS.find((card) => card.key === dashboardSelection.metric)?.label} records`
                    : dashboardSelection.kind === 'status'
                      ? `${dashboardSelection.workflow} — ${dashboardSelection.status} records`
                      : dashboardSelection.kind === 'branchEntries'
                        ? `${dashboardSelection.branch} — entries this month`
                        : dashboardSelection.kind === 'branchActivity'
                          ? `${dashboardSelection.branch} — today’s activity`
                          : `${dashboardSelection.branch} — ${
                              {
                                active: 'Active',
                                adminActive: 'Admin Active',
                                headOfficeActive: 'Head Office Active',
                                approved: 'Approved',
                                adminRejected: 'Admin Rejected',
                                headOfficeRejected: 'Head Office Rejected',
                              }[dashboardSelection.category] ?? 'Workflow'
                            } records${dashboardSelection.monthly ? ' this month' : ''}`}
                </h3>
                <p className="text-xs text-ink-700/60 mt-0.5">
                  {dashboardRowsQuery.data
                    ? dashboardSelection.kind === 'branchActivity'
                      ? `${visibleActivityRows.length} of ${dashboardRowsQuery.data.total} activity log(s)`
                      : `${visibleDashboardRows.length} of ${dashboardRowsQuery.data.total} record(s)`
                    : 'Matching the current overview filters'}
                </p>
              </div>
              <button type="button" onClick={() => setDashboardSelection(null)} aria-label="Close records" className="text-ink-700/50 hover:text-ink-900">
                <X size={18} />
              </button>
            </div>
            <div className="flex flex-1 min-h-0 flex-col overflow-x-auto px-5 pb-5">
              {dashboardRowsQuery.isLoading && <p className="text-sm text-ink-700/60">Loading records…</p>}
              {dashboardRowsQuery.isError && <p className="text-sm text-reject">Couldn&rsquo;t load records. Please close and try again.</p>}
              {dashboardRowsQuery.data && dashboardRowsQuery.data.rows.length === 0 && (
                <p className="text-sm text-ink-700/60">
                  {dashboardSelection.kind === 'branchActivity'
                    ? 'No branch activity logs match this selection.'
                    : 'No records match this selection and the current filters.'}
                </p>
              )}
              {dashboardSelection.kind === 'branchActivity' && dashboardRowsQuery.data && dashboardRowsQuery.data.rows.length > 0 && (
                <div className="flex h-full min-h-0 min-w-[760px] flex-col">
                  <div className="flex flex-wrap items-center gap-3 border-b border-ink-100 py-3">
                    <div className="relative min-w-[220px] flex-1">
                      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-700/40" />
                      <input
                        type="search"
                        value={activitySearch}
                        onChange={(event) => setActivitySearch(event.target.value)}
                        placeholder="Search user, action, or details"
                        aria-label="Search activity logs"
                        className="w-full rounded-md border border-ink-200 py-2 pl-9 pr-3 text-xs focus:outline-none focus:ring-2 focus:ring-ink-900"
                      />
                    </div>
                    <div className="relative" ref={columnFilterMenuRef}>
                      <button
                        type="button"
                        onClick={() => setOpenColumnFilter(openColumnFilter === 'action' ? null : 'action')}
                        aria-expanded={openColumnFilter === 'action'}
                        className="rounded-md border border-ink-200 px-3 py-2 text-xs hover:bg-paper"
                      >
                        Actions {selectedActivityActions.length > 0 && `(${selectedActivityActions.length})`} ▾
                      </button>
                      {openColumnFilter === 'action' && (
                        <div className="overview-filter-menu absolute right-0 top-full z-50 mt-1 w-56 rounded-md border border-ink-200 bg-white p-2 shadow-panel">
                          <div className="flex justify-between border-b border-ink-100 px-2 pb-2">
                            <span className="text-[11px] text-ink-700/60">Filter actions</span>
                            <button type="button" onClick={() => setSelectedActivityActions([])} className="text-[11px] text-ink-700/60 hover:text-ink-900">Clear</button>
                          </div>
                          {ACTIVITY_ACTIONS.map((action) => (
                            <label key={action} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-paper">
                              <input
                                type="checkbox"
                                checked={selectedActivityActions.includes(action)}
                                onChange={() => toggleSelection(action, selectedActivityActions, setSelectedActivityActions)}
                              />
                              <span>{action.replace(/_/g, ' ')}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto">
                    <table className="w-full min-w-[760px] text-sm text-left">
                      <thead className="sticky top-0 z-10 bg-white text-xs text-ink-700/70 shadow-sm">
                        <tr>
                          {([
                            ['timestamp', 'When'],
                            ['userEmail', 'User'],
                            ['action', 'Action'],
                            ['details', 'Details']
                          ] as const).map(([key, label]) => (
                            <th key={key} className="bg-white px-3 py-2 font-medium">
                              <button type="button" onClick={() => toggleActivitySort(key)} className="hover:text-ink-900">
                                {label} {activitySort.key === key ? (activitySort.direction === 'asc' ? '↑' : '↓') : '↕'}
                              </button>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-ink-100">
                        {visibleActivityRows.map((row, index) => (
                          <tr key={`${row.timestamp}-${row.action}-${index}`} className="hover:bg-paper/70">
                            <td className="whitespace-nowrap px-3 py-2 align-top">
                              {new Date(row.timestamp).toLocaleString('en-IN', {
                                timeZone: 'Asia/Kolkata',
                                dateStyle: 'medium',
                                timeStyle: 'short'
                              })}
                            </td>
                            <td className="break-all px-3 py-2 align-top">{row.userEmail || '—'}</td>
                            <td className="whitespace-nowrap px-3 py-2 align-top">{row.action.replace(/_/g, ' ')}</td>
                            <td className="break-words px-3 py-2 align-top">{row.details || '—'}</td>
                          </tr>
                        ))}
                        {visibleActivityRows.length === 0 && (
                          <tr><td colSpan={4} className="px-3 py-8 text-center text-sm text-ink-700/60">No activity logs match these filters.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {dashboardSelection.kind !== 'branchActivity' && dashboardRowsQuery.data && dashboardRowsQuery.data.rows.length > 0 && (
                <div className="flex h-full min-h-0 min-w-[900px] flex-col">
                  <table className="w-full table-fixed text-sm text-left">
                    <colgroup>
                      <col className="w-16" /><col className="w-36" /><col className="w-1/5" />
                      <col className="w-36" /><col className="w-32" /><col /><col className="w-32" />
                    </colgroup>
                    <thead className="relative z-20 bg-white text-xs text-ink-700/70 shadow-sm">
                      <tr>
                      <th className="bg-white px-3 py-2 font-medium">Sl No</th>
                      <th className="bg-white px-3 py-2 font-medium">MID</th>
                      <th className="bg-white px-3 py-2 font-medium">Student Name</th>
                      <th className="relative bg-white px-3 py-2 font-medium">
                        <button type="button" onClick={() => setOpenColumnFilter(openColumnFilter === 'branch' ? null : 'branch')} aria-expanded={openColumnFilter === 'branch'} className="inline-flex items-center gap-1 hover:text-ink-900">
                          Branch <span aria-hidden="true">▾</span>
                          {selectedBranches.length > 0 && <span className="rounded-full bg-ink-900 px-1.5 text-white">{selectedBranches.length}</span>}
                        </button>
                        {openColumnFilter === 'branch' && (
                          <div ref={columnFilterMenuRef} className="overview-filter-menu absolute left-0 top-full z-50 mt-1 max-h-64 w-56 overflow-y-auto rounded-md border border-ink-200 bg-white p-2 shadow-panel">
                            <div className="flex justify-between border-b border-ink-100 px-2 pb-2">
                              <span className="text-[11px] text-ink-700/60">Select branches</span>
                              <button type="button" onClick={() => setSelectedBranches([])} className="text-[11px] text-ink-700/60 hover:text-ink-900">Clear</button>
                            </div>
                            {branchOptions.map((option) => (
                              <label key={option} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-paper">
                                <input type="checkbox" checked={selectedBranches.includes(option)} onChange={() => toggleSelection(option, selectedBranches, setSelectedBranches)} />
                                <span className="flex-1 text-left">{option}</span><span className="text-ink-700/50">{branchCounts[option]}</span>
                              </label>
                            ))}
                          </div>
                        )}
                      </th>
                      <th className="relative bg-white px-3 py-2 font-medium">
                        <button type="button" onClick={() => setOpenColumnFilter(openColumnFilter === 'workflow' ? null : 'workflow')} aria-expanded={openColumnFilter === 'workflow'} className="inline-flex items-center gap-1 hover:text-ink-900">
                          Workflow <span aria-hidden="true">▾</span>
                          {selectedWorkflows.length > 0 && <span className="rounded-full bg-ink-900 px-1.5 text-white">{selectedWorkflows.length}</span>}
                        </button>
                        {openColumnFilter === 'workflow' && (
                          <div ref={columnFilterMenuRef} className="overview-filter-menu absolute left-0 top-full z-50 mt-1 max-h-64 w-56 overflow-y-auto rounded-md border border-ink-200 bg-white p-2 shadow-panel">
                            <div className="flex justify-between border-b border-ink-100 px-2 pb-2">
                              <span className="text-[11px] text-ink-700/60">Select workflows</span>
                              <button type="button" onClick={() => setSelectedWorkflows([])} className="text-[11px] text-ink-700/60 hover:text-ink-900">Clear</button>
                            </div>
                            {workflowOptions.map((option) => (
                              <label key={option} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-paper">
                                <input type="checkbox" checked={selectedWorkflows.includes(option)} onChange={() => toggleSelection(option, selectedWorkflows, setSelectedWorkflows)} />
                                <span className="flex-1 text-left">{option}</span><span className="text-ink-700/50">{workflowCounts[option]}</span>
                              </label>
                            ))}
                          </div>
                        )}
                      </th>
                      <th className="relative bg-white px-3 py-2 font-medium">
                        <button type="button" onClick={() => setOpenColumnFilter(openColumnFilter === 'status' ? null : 'status')} aria-expanded={openColumnFilter === 'status'} className="inline-flex items-center gap-1 hover:text-ink-900">
                          Current Status <span aria-hidden="true">▾</span>
                          {selectedStatuses.length > 0 && <span className="rounded-full bg-ink-900 px-1.5 text-white">{selectedStatuses.length}</span>}
                        </button>
                        {openColumnFilter === 'status' && (
                          <div ref={columnFilterMenuRef} className="overview-filter-menu absolute left-0 top-full z-50 mt-1 max-h-64 w-64 overflow-y-auto rounded-md border border-ink-200 bg-white p-2 shadow-panel">
                            <div className="flex justify-between border-b border-ink-100 px-2 pb-2">
                              <span className="text-[11px] text-ink-700/60">Select statuses</span>
                              <button type="button" onClick={() => setSelectedStatuses([])} className="text-[11px] text-ink-700/60 hover:text-ink-900">Clear</button>
                            </div>
                            {statusOptions.map((option) => (
                              <label key={option} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-paper">
                                <input type="checkbox" checked={selectedStatuses.includes(option)} onChange={() => toggleSelection(option, selectedStatuses, setSelectedStatuses)} />
                                <span className="flex-1 text-left">{option}</span><span className="text-ink-700/50">{statusCounts[option]}</span>
                              </label>
                            ))}
                          </div>
                        )}
                      </th>
                      <th className="bg-white px-3 py-2 font-medium">Actions</th>
                      </tr>
                    </thead>
                  </table>
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <table className="w-full table-fixed text-sm text-left">
                      <colgroup>
                        <col className="w-16" /><col className="w-36" /><col className="w-1/5" />
                        <col className="w-36" /><col className="w-32" /><col /><col className="w-32" />
                      </colgroup>
                      <tbody className="divide-y divide-ink-100">
                    {visibleDashboardRows.map((row, index) => (
                      <tr key={`${row.workflow}-${row.mid}`} className="hover:bg-paper/70">
                        <td className="px-3 py-2 align-top">{index + 1}</td>
                        <td className="break-all px-3 py-2 align-top font-medium">{row.mid}</td>
                        <td className="break-words px-3 py-2 align-top">{row.studentName}</td>
                        <td className="break-words px-3 py-2 align-top">{row.branch}</td>
                        <td className="break-words px-3 py-2 align-top">{row.workflow}</td>
                        <td className="break-words px-3 py-2 align-top">{row.currentStatus}</td>
                        <td className="px-3 py-2 align-top">
                          <button
                            type="button"
                            onClick={() => openDashboardRow(row)}
                            aria-label={`View details for ${row.studentName} (${row.mid})`}
                            className="rounded-md bg-ink-900 px-3 py-1.5 text-xs text-white hover:bg-ink-700"
                          >
                            View details
                          </button>
                        </td>
                      </tr>
                    ))}
                    {visibleDashboardRows.length === 0 && (
                      <tr>
                        <td colSpan={7} className="px-3 py-8 text-center text-sm text-ink-700/60">No records match the selected branch, workflow, and status.</td>
                      </tr>
                    )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {conversionTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/45 p-4" role="dialog" aria-modal="true">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white shadow-panel">
            <div className="flex items-start justify-between border-b border-ink-100 px-5 py-4">
              <div>
                <h3 className="font-display text-lg">Discontinue inactive student</h3>
                <p className="mt-0.5 text-xs text-ink-700/60">{conversionTarget['Student Name']} · {conversionTarget.MID}</p>
              </div>
              <button type="button" onClick={closeConversion} aria-label="Close" className="text-ink-700/50 hover:text-ink-900">
                <X size={18} />
              </button>
            </div>
            <div className="space-y-4 p-5">
              {conversionStep === 'details' && (
                <>
                  <p className="text-sm text-ink-700/70">
                    Review and complete the information required for discontinuation. MID and branch remain fixed to the inactive record.
                  </p>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">MID</span>
                      <input value={conversionTarget.MID} readOnly className="w-full rounded-md border border-ink-200 bg-paper px-3 py-2 font-mono text-sm" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Branch</span>
                      <input value={conversionTarget.Branch} readOnly className="w-full rounded-md border border-ink-200 bg-paper px-3 py-2 text-sm" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Student name <span className="text-reject">*</span></span>
                      <input required value={conversionFields.studentName} onChange={(event) => updateConversionField('studentName', event.target.value)} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Batch name</span>
                      <input value={conversionFields.batchName} onChange={(event) => updateConversionField('batchName', event.target.value)} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Faculty name</span>
                      <input value={conversionFields.facultyName} onChange={(event) => updateConversionField('facultyName', event.target.value)} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Last present day</span>
                      <input type="date" value={conversionFields.lastPresentDay} onChange={(event) => updateConversionField('lastPresentDay', event.target.value)} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Phone 1 (student) <span className="text-reject">*</span></span>
                      <input required maxLength={10} inputMode="numeric" pattern="[0-9]{10}" value={conversionFields.phone1} onChange={(event) => updateConversionField('phone1', event.target.value.replace(/\D/g, '').slice(0, 10))} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Phone 2 (parent 1) <span className="text-reject">*</span></span>
                      <input required maxLength={10} inputMode="numeric" pattern="[0-9]{10}" value={conversionFields.phone2} onChange={(event) => updateConversionField('phone2', event.target.value.replace(/\D/g, '').slice(0, 10))} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Phone 3 (parent 2)</span>
                      <input maxLength={10} inputMode="numeric" pattern="[0-9]{10}" value={conversionFields.phone3} onChange={(event) => updateConversionField('phone3', event.target.value.replace(/\D/g, '').slice(0, 10))} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Total billed</span>
                      <input type="number" min="0" step="any" value={conversionFields.totalBilled} onChange={(event) => updateConversionField('totalBilled', event.target.value)} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Total paid</span>
                      <input type="number" min="0" step="any" value={conversionFields.totalPaid} onChange={(event) => updateConversionField('totalPaid', event.target.value)} className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900" />
                    </label>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={closeConversion} className="rounded-md border border-ink-200 px-4 py-2 text-sm">Cancel</button>
                    <button
                      type="button"
                      onClick={() => {
                        const message = validateConversionDetails();
                        if (message) {
                          setConversionError(message);
                          return;
                        }
                        setConversionError('');
                        setConversionStep('verify');
                      }}
                      className="rounded-md bg-ink-900 px-4 py-2 text-sm text-white"
                    >
                      Discontinue
                    </button>
                  </div>
                </>
              )}
              {conversionStep === 'verify' && (
                <>
                  <label className="block text-sm">
                    Type the student&rsquo;s MID to verify this action.
                    <input
                      autoFocus
                      value={conversionMid}
                      onChange={(event) => { setConversionMid(event.target.value); setConversionError(''); }}
                      placeholder={conversionTarget.MID}
                      className="mt-2 w-full rounded-md border border-ink-200 px-3 py-2 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-ink-900"
                    />
                  </label>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => setConversionStep('details')} className="rounded-md border border-ink-200 px-4 py-2 text-sm">Back</button>
                    <button
                      type="button"
                      onClick={() => {
                        if (conversionMid.trim() !== conversionTarget.MID) {
                          setConversionError('The MID does not match. Please type it exactly as shown.');
                          return;
                        }
                        setConversionError('');
                        setConversionStep('reason');
                      }}
                      disabled={conversionMid.trim() !== conversionTarget.MID}
                      className="rounded-md bg-ink-900 px-4 py-2 text-sm text-white disabled:opacity-40"
                    >
                      Continue
                    </button>
                  </div>
                </>
              )}
              {conversionStep === 'reason' && (
                <>
                  <label className="block text-sm">
                    Discontinuation reason
                    <textarea
                      autoFocus
                      value={conversionFields.reason}
                      onChange={(event) => { updateConversionField('reason', event.target.value); setConversionError(''); }}
                      rows={5}
                      placeholder="Enter the reason for discontinuation"
                      className="mt-2 w-full resize-y rounded-md border border-ink-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ink-900"
                    />
                  </label>
                  <div>
                    <label className="block text-sm font-medium">Call log screenshots (optional)</label>
                    <p className="mt-1 text-xs text-ink-700/60">Attach up to 6 JPG or PNG images to support the discontinuation reason.</p>
                    <input
                      type="file"
                      accept="image/jpeg,image/png"
                      multiple
                      onChange={(event) => { addConversionScreenshots(event.target.files); event.currentTarget.value = ''; }}
                      className="mt-2 block w-full text-sm text-ink-700/80 file:mr-3 file:rounded-md file:border-0 file:bg-ink-900 file:px-3 file:py-2 file:text-sm file:text-white"
                    />
                    {conversionScreenshotPreviews.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {conversionScreenshotPreviews.map((preview, index) => (
                          <div key={preview} className="relative">
                            <img src={preview} alt={`Call log screenshot ${index + 1}`} className="h-20 w-20 rounded-md border border-ink-200 object-cover" />
                            <button
                              type="button"
                              onClick={() => removeConversionScreenshot(index)}
                              aria-label={`Remove screenshot ${index + 1}`}
                              className="absolute -right-1.5 -top-1.5 rounded-full bg-white p-1 text-reject shadow"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-ink-700/60">
                    The new entry starts at Pending HOF &amp; Manager. Their approval steps remain unchanged.
                  </p>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => setConversionStep('verify')} disabled={conversionMutation.isPending} className="rounded-md border border-ink-200 px-4 py-2 text-sm">Back</button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!conversionFields.reason.trim()) {
                          setConversionError('Discontinuation reason is required.');
                          return;
                        }
                        conversionMutation.mutate();
                      }}
                      disabled={!conversionFields.reason.trim() || conversionMutation.isPending}
                      className="inline-flex items-center gap-2 rounded-md bg-ink-900 px-4 py-2 text-sm text-white disabled:opacity-40"
                    >
                      {conversionMutation.isPending && <Loader2 size={15} className="animate-spin" />}
                      {conversionMutation.isPending ? 'Submitting…' : 'Submit for approval'}
                    </button>
                  </div>
                </>
              )}
              {conversionError && <p role="alert" className="text-sm text-reject">{conversionError}</p>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}