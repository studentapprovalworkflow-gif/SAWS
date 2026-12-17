import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Search,
  X,
  Check,
  XCircle,
  Clock,
  Pencil,
  Trash2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  ChevronDown,
  Download,
  FileText,
  FileSpreadsheet,
  FileDown,
  Copy,
  CheckCheck,
  ImageIcon
} from 'lucide-react';
import {
  listInactive,
  listBranches,
  submitInactive,
  scmCorrectInactive,
  headOfficeApproveInactive,
  headOfficeUpdateInactive,
  headOfficeRejectInactive,
  approveInactive,
  rejectInactive,
  deleteInactive,
  getInactiveScreenshotUrl,
  ApiError
} from '@/lib/apiClient';
import { useAuth } from '@/context/AuthContext';
import {
  ALL_ROWS_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  BranchFilter,
  BatchFilter,
  DownloadMenu,
  ListFooter,
  SortableTh,
  STICKY_HEAD_CLASS,
  nextSortState,
  type PageSizeOption
} from '@/components/ListControls';
import type { InactiveEntry, InactiveStatus } from '@/types';
import { INACTIVE_STATUS_LABELS } from '@/types';
import { rejectionHistoryForRecord } from '@/lib/rejectionHistory';
import { formatIstDateTime } from '@/lib/dateTime';
import { getIstDateStamp } from '@/lib/dateTime';
import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

const STATUS_STYLES: Record<InactiveStatus, string> = {
  INACTIVE_PENDING_HEAD_OFFICE: 'bg-amber-light text-amber',
  INACTIVE_PENDING_ADMIN: 'bg-amber-light text-amber',
  INACTIVE_APPROVED: 'bg-approve-light text-approve',
  INACTIVE_PENDING_SCM: 'bg-reject-light text-reject'
};

function inactiveStatusDisplay(row: InactiveEntry): string {
  if (
    row.Status === 'INACTIVE_PENDING_SCM' &&
    row['Last Rejection Reason'] &&
    row['Last Rejected Stage']
  ) {
    return `${row['Last Rejected Stage']} Rejected`;
  }
  return INACTIVE_STATUS_LABELS[row.Status] || row.Status;
}

function browser() {
  return typeof navigator !== 'undefined' ? navigator.userAgent : '';
}

function errorText(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      AUTH_FORBIDDEN: "You don't have permission to do this, or this request has already moved to another stage.",
      STUDENT_NOT_FOUND: 'This inactive request could not be found.',
      MID_ALREADY_EXISTS: 'An inactive request already exists for this MID.',
      BAD_REQUEST: 'Please check the entered information.',
      AUTH_INVALID_TOKEN: 'Your session has expired. Please sign in again.'
    };
    return messages[error.code] || `${fallback} (${error.code})`;
  }
  return fallback;
}

type FormValues = {
  mid: string;
  studentName: string;
  phone1: string;
  phone2: string;
  phone3: string;
  inactiveFrom: string;
  reason: string;
};

const EMPTY_FORM: FormValues = {
  mid: '',
  studentName: '',
  phone1: '',
  phone2: '',
  phone3: '',
  inactiveFrom: '',
  reason: ''
};

function toForm(row: InactiveEntry): FormValues {
  return {
    mid: row.MID || '',
    studentName: row['Student Name'] || '',
    phone1: row['Phone Number 1'] || '',
    phone2: row['Phone Number 2'] || '',
    phone3: row['Phone Number 3'] || '',
    inactiveFrom: row['Last Present Day'] || '',
    reason: row.Reason || ''
  };
}

function Modal({
  title,
  children,
  onClose,
  width = '36rem'
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  width?: string;
}) {
  // Closing is via the X button only - the backdrop never closes this
  // popup, since that was misfiring when a user resized/stretched it.
  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4">
      <div
        className="w-full max-w-[95vw] max-h-[90vh] min-w-[300px] min-h-[160px] resize overflow-hidden rounded-lg bg-white border border-ink-100 shadow-panel flex flex-col"
        style={{ width }}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-ink-100 shrink-0">
          <h2 className="font-display text-lg">{title}</h2>
          <button onClick={onClose} className="p-1.5 rounded-md hover:bg-paper">
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto flex-1 min-h-0">
          {children}
        </div>
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  required = false,
  disabled = false,
  placeholder
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-ink-700/70 mb-1">{label}{required ? ' *' : ''}</span>
      <input
        type={type}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-md border border-ink-100 bg-white px-3 py-2 text-sm outline-none focus:border-ink-400 disabled:bg-paper disabled:text-ink-700/40"
      />
    </label>
  );
}

function Form({
  value,
  setValue,
  onSubmit,
  submitting,
  submitLabel
}: {
  value: FormValues;
  setValue: React.Dispatch<React.SetStateAction<FormValues>>;
  onSubmit: () => void;
  submitting: boolean;
  submitLabel: string;
}) {
  const set = (key: keyof FormValues) => (v: string) =>
    setValue((old) => ({ ...old, [key]: v }));

  return (
    <div className="p-5 space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Field label="MID" value={value.mid} onChange={set('mid')} required />
        <Field label="Student Name" value={value.studentName} onChange={set('studentName')} required />
        <Field label="Phone Number 1" value={value.phone1} onChange={set('phone1')} required />
        <Field label="Phone Number 2" value={value.phone2} onChange={set('phone2')} />
        <Field label="Phone Number 3" value={value.phone3} onChange={set('phone3')} />
        <div />
        <Field label="Last Present Day" value={value.inactiveFrom} onChange={set('inactiveFrom')} type="date" required />
      </div>

      <label className="block">
        <span className="block text-xs font-medium text-ink-700/70 mb-1">Reason *</span>
        <textarea
          value={value.reason}
          onChange={(e) => set('reason')(e.target.value)}
          rows={5}
          className="w-full rounded-md border border-ink-100 bg-white px-3 py-2 text-sm outline-none focus:border-ink-400 resize-y min-h-[120px]"
        />
      </label>

      <div className="flex justify-end gap-2 pt-2">
        <button
          type="button"
          onClick={onSubmit}
          disabled={submitting}
          className="inline-flex items-center gap-2 rounded-md bg-ink-900 text-white px-4 py-2 text-sm hover:bg-ink-800 disabled:opacity-50"
        >
          {submitting && <Loader2 size={15} className="animate-spin" />}
          {submitLabel}
        </button>
      </div>
    </div>
  );
}


function ModalShell({children,onClose}:{children:React.ReactNode;onClose:()=>void}) {
  // Closing is via the X button only - the backdrop never closes this
  // popup, since that was misfiring when a user resized/stretched it.
  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-ink-950/40 px-4 py-8 overflow-y-auto">
      <div
        className="relative w-full flex flex-col bg-white rounded-lg shadow-panel border border-ink-100 my-auto resize overflow-hidden max-w-[95vw] max-h-[90vh] min-w-[300px] min-h-[160px]"
        style={{ width: 'min(42rem, 95vw)' }}
      >
        <div className="flex justify-end px-4 pt-3 pb-1 shrink-0">
          <button onClick={onClose} aria-label="Close" className="rounded-md p-1 text-ink-700/40 hover:text-ink-700 hover:bg-paper transition-colors">
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto flex-1 min-h-0 px-6 pb-6 -mt-2">
          {children}
        </div>
      </div>
    </div>
  );
}

function ImagePreviewModal({ urls, initialIndex = 0, onClose }: { urls: string[]; initialIndex?: number; onClose: () => void }) {
  const [index, setIndex] = useState(initialIndex);
  const [scale, setScale] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const dragState = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  function resetZoom() { setScale(1); setPos({ x: 0, y: 0 }); }
  function goTo(next: number) {
    setIndex((next + urls.length) % urls.length);
    resetZoom();
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && urls.length > 1) goTo(index - 1);
      if (e.key === 'ArrowRight' && urls.length > 1) goTo(index + 1);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, index, urls.length]);

  function clampScale(next: number) { return Math.min(6, Math.max(1, next)); }
  function handleWheel(e: React.WheelEvent) {
    e.preventDefault();
    setScale((s) => { const next = clampScale(s - e.deltaY * 0.0018); if (next === 1) setPos({ x: 0, y: 0 }); return next; });
  }
  function handleMouseDown(e: React.MouseEvent) {
    if (scale <= 1) return;
    dragState.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
    setDragging(true);
  }
  function handleMouseMove(e: React.MouseEvent) {
    if (!dragState.current) return;
    setPos({ x: dragState.current.origX + (e.clientX - dragState.current.startX), y: dragState.current.origY + (e.clientY - dragState.current.startY) });
  }
  function stopDrag() { dragState.current = null; setDragging(false); }

  return (
    <div className="fixed inset-0 z-[100] bg-black/85 flex flex-col">
      <div className="flex items-center justify-end gap-2 px-4 py-3" onClick={(e) => e.stopPropagation()}>
        {urls.length > 1 && <span className="text-white/70 text-xs mr-2">{index + 1} / {urls.length}</span>}
        <button type="button" onClick={() => setScale((s) => clampScale(s - 0.25))} className="rounded-md bg-white/90 hover:bg-white px-2.5 py-1.5 text-sm font-medium">−</button>
        <input type="range" min={1} max={6} step={0.1} value={scale} onChange={(e) => setScale(clampScale(Number(e.target.value)))} className="w-32 accent-ink-900" aria-label="Zoom level" />
        <button type="button" onClick={() => setScale((s) => clampScale(s + 0.25))} className="rounded-md bg-white/90 hover:bg-white px-2.5 py-1.5 text-sm font-medium">+</button>
        <span className="text-white/70 text-xs w-10 text-center">{Math.round(scale * 100)}%</span>
        <button type="button" onClick={resetZoom} className="rounded-md bg-white/90 hover:bg-white px-2.5 py-1.5 text-sm font-medium">Reset</button>
        <button type="button" onClick={onClose} className="rounded-md bg-white/90 hover:bg-white p-1.5" aria-label="Close"><X size={18} /></button>
      </div>
      <div
        className="relative flex-1 overflow-hidden flex items-center justify-center select-none"
        onWheel={handleWheel} onMouseDown={handleMouseDown} onMouseMove={handleMouseMove} onMouseUp={stopDrag} onMouseLeave={stopDrag}
        onClick={(e) => e.stopPropagation()}
      >
        {urls.length > 1 && (
          <button type="button" onClick={() => goTo(index - 1)} aria-label="Previous image" className="absolute left-3 top-1/2 -translate-y-1/2 rounded-full bg-white/90 hover:bg-white p-2 z-10">
            <ChevronLeft size={20} />
          </button>
        )}
        <img
          src={urls[index]}
          alt="Attachment"
          draggable={false}
          style={{ transform: `translate(${pos.x}px, ${pos.y}px) scale(${scale})`, cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'default' }}
          className="max-w-[95vw] max-h-[80vh] object-contain"
        />
        {urls.length > 1 && (
          <button type="button" onClick={() => goTo(index + 1)} aria-label="Next image" className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full bg-white/90 hover:bg-white p-2 z-10">
            <ChevronRight size={20} />
          </button>
        )}
      </div>
    </div>
  );
}

function ViewAttachmentButton({ mid, sheet }: { mid: string; sheet: 'response' | 'completed' }) {
  const [loading, setLoading] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<string[] | null>(null);

  async function handleClick() {
    setLoading(true);
    try {
      const { urls } = await getInactiveScreenshotUrl(mid, sheet);
      setPreviewUrls(urls);
    } catch {
      alert('Could not load the image. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        disabled={loading}
        title="View attached image(s)"
        className="inline-flex items-center gap-1 text-xs text-ink-700/60 hover:text-ink-900 disabled:opacity-50"
      >
        <ImageIcon size={14} /> {loading ? 'Loading…' : 'View image'}
      </button>
      {previewUrls && previewUrls.length > 0 && <ImagePreviewModal urls={previewUrls} onClose={() => setPreviewUrls(null)} />}
    </>
  );
}

function ViewAttachmentButtonIcon({ mid, sheet }: { mid: string; sheet: 'response' | 'completed' }) {
  const [loading, setLoading] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<string[] | null>(null);

  async function handleClick() {
    setLoading(true);
    try {
      const { urls } = await getInactiveScreenshotUrl(mid, sheet);
      setPreviewUrls(urls);
    } catch {
      alert('Could not load the image. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <button type="button" onClick={handleClick} disabled={loading} title="View attached image(s)" className="shrink-0 text-ink-700/50 hover:text-ink-900 disabled:opacity-50">
        {loading ? <Loader2 size={14} className="animate-spin"/> : <ImageIcon size={14} />}
      </button>
      {previewUrls && previewUrls.length > 0 && <ImagePreviewModal urls={previewUrls} onClose={() => setPreviewUrls(null)} />}
    </>
  );
}

function InactiveDetailsModal({
  row, userRole, sheet, onEdit, onApproveHeadOffice, onReject, onApproveAdmin, onDelete, onClose
}: {
  row: InactiveEntry;
  userRole?: string;
  sheet: 'response' | 'completed';
  onEdit: () => void;
  onApproveHeadOffice: () => void;
  onReject: () => void;
  onApproveAdmin: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  async function copy(phone?: string) {
    if (!phone) return;
    try { await navigator.clipboard.writeText(phone); setCopied(phone); setTimeout(() => setCopied(null), 1200); } catch {}
  }
  const isHO = userRole === 'Head Office';
  const isAdmin = userRole === 'Admin';
  return (
    <ModalShell onClose={onClose}>
      <div className="space-y-5">
        <div>
          <h2 className="font-display text-xl mb-1">{row['Student Name']}</h2>
          <p className="text-sm text-ink-700/60">{row.MID}</p>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="rounded-lg border border-ink-100 bg-white p-4">
            <p className="text-xs uppercase tracking-wide text-ink-700/50 mb-2">Student details</p>
            <div className="space-y-1.5 text-sm">
              <p><span className="text-ink-700/50">MID:</span> <span className="font-mono">{row.MID}</span></p>
              <p><span className="text-ink-700/50">Name:</span> {row['Student Name']}</p>
              <p><span className="text-ink-700/50">Branch:</span> {row.Branch}</p>
              <p><span className="text-ink-700/50">Batch Name:</span> {row['Batch Name'] || '—'}</p>
              <p><span className="text-ink-700/50">Faculty Name:</span> {row['Faculty Name'] || '—'}</p>
              <p><span className="text-ink-700/50">Status:</span> {inactiveStatusDisplay(row)}</p>
            </div>
          </div>
          <div className="rounded-lg border border-ink-100 bg-white p-4">
            <p className="text-xs uppercase tracking-wide text-ink-700/50 mb-2">Phone numbers</p>
            {[['Phone 1 — Student', row['Phone Number 1']], ['Phone 2 — Parent 1', row['Phone Number 2']], ['Phone 3 — Parent 2', row['Phone Number 3']]].map(([label, phone]) => phone ? (
              <div key={String(label)} className="flex items-center justify-between py-1.5">
                <div><span className="block text-xs text-ink-700/50">{label}</span><span className="font-mono text-sm">{phone}</span></div>
                <button onClick={(e) => { e.stopPropagation(); copy(String(phone)); }} className="inline-flex items-center gap-1 text-xs text-ink-700/60 hover:text-ink-900">
                  {copied === phone ? <CheckCheck size={14} className="text-approve" /> : <Copy size={14} />}
                  {copied === phone ? 'Copied' : 'Copy'}
                </button>
              </div>
            ) : null)}
          </div>
          <div className="rounded-lg border border-ink-100 bg-white p-4">
            <p className="text-xs uppercase tracking-wide text-ink-700/50 mb-2">Inactive period</p>
            <p className="text-sm">Last Present Day: {row['Last Present Day'] || '—'}</p>
            <p className="text-sm">Days Since Last Present: {row['Days Since Last Present'] ?? '—'}</p>
            <p className="text-sm">Entry date: {row['Entry Date'] || '—'}</p>
          </div>
        </div>
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-xs uppercase tracking-wide text-ink-700/50">Reasons</p>
            {(isAdmin||isHO) && row['Screenshot Uploaded'] && <ViewAttachmentButton mid={row.MID} sheet={sheet}/>}
          </div>
          <ReasonBoxInactive label="Reason" value={row.Reason} defaultOpen={isAdmin||isHO} />
          {rejectionHistoryForRecord(row).map((rejection, index) => (
            <ReasonBoxInactive
              key={`${rejection.rejectedAt}-${index}`}
              label={`${index === 0 ? 'Last rejection' : `Previous rejection ${index}`} — ${rejection.rejectedBy || 'Unknown'} (${rejection.rejectedRole || '—'})`}
              value={rejection.reason}
              defaultOpen
              updatedAt={rejection.rejectedAt}
              forRoles={rejection.forRoles}
            />
          ))}
        </div>
        <div className="flex flex-wrap gap-2 pt-4 border-t border-ink-100">
          {isHO && row.canHeadOfficeApprove && <button onClick={() => onApproveHeadOffice()} className="inline-flex items-center gap-1.5 rounded-md bg-approve text-white px-3 py-1.5 text-sm"><Check size={14}/>Approve</button>}
          {isHO && row.canHeadOfficeReject && <button onClick={() => onReject()} className="inline-flex items-center gap-1.5 rounded-md bg-reject text-white px-3 py-1.5 text-sm"><XCircle size={14}/>Reject</button>}
          {isHO && row.canHeadOfficeApprove && <button onClick={() => onEdit()} className="inline-flex items-center gap-1.5 rounded-md border border-ink-200 px-3 py-1.5 text-sm"><Pencil size={14}/>Edit full record</button>}
          {isAdmin && row.canAdminApprove && <button onClick={() => onApproveAdmin()} className="inline-flex items-center gap-1.5 rounded-md bg-approve text-white px-3 py-1.5 text-sm"><Check size={14}/>Approve</button>}
          {isAdmin && row.canAdminReject && <button onClick={() => onReject()} className="inline-flex items-center gap-1.5 rounded-md bg-reject text-white px-3 py-1.5 text-sm"><XCircle size={14}/>Reject</button>}
          {row.canEdit && userRole === 'SCM' && <button onClick={() => onEdit()} className="inline-flex items-center gap-1.5 rounded-md border border-ink-200 px-3 py-1.5 text-sm"><Pencil size={14}/>Correct & resubmit</button>}
          {(isAdmin || isHO) && row.canDelete && <button onClick={() => onDelete()} className="inline-flex items-center gap-1.5 rounded-md border border-reject/30 text-reject px-3 py-1.5 text-sm"><Trash2 size={14}/>Delete</button>}
        </div>
      </div>
    </ModalShell>
  );
}

function formatRejectionDate(value?: string) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatIstDateTime(date);
}

function ReasonBoxInactive({label,value,defaultOpen,updatedAt,forRoles}:{label:string;value?:string;defaultOpen?:boolean;updatedAt?:string;forRoles?:string[]}) {
  const rejectedOn = formatRejectionDate(updatedAt);
  return <details open={defaultOpen} className="rounded-lg border border-ink-100 bg-white overflow-hidden">
    <summary className="cursor-pointer px-4 py-3 text-sm font-medium flex items-center justify-between hover:bg-paper"><span>{label}</span><ChevronDown size={16} className="text-ink-700/40"/></summary>
    <div className="border-t border-ink-100 p-3">{rejectedOn && <p className="text-xs text-ink-700/40 mb-1.5">Rejected on: {rejectedOn}</p>}{forRoles?.length ? <p className="text-xs text-ink-700/60 mb-1.5">For: {forRoles.join(', ')}</p> : null}<div className="max-h-48 min-h-[80px] overflow-y-auto resize-y whitespace-pre-wrap break-words text-sm leading-6 text-ink-700/80">{value?.trim() || <span className="italic text-ink-700/30">Not yet provided</span>}</div></div>
  </details>;
}

export default function Inactive() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [tab, setTab] = useState<'active' | 'completed'>(
    searchParams.get('tab') === 'completed' ? 'completed' : 'active'
  );
  const [search, setSearch] = useState(searchParams.get('search') || '');
  const [branchFilters, setBranchFilters] = useState<string[]>([]);
  const [batchFilter, setBatchFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSizeOption>(DEFAULT_PAGE_SIZE);
  const effectivePageSize = pageSize === 'all' ? ALL_ROWS_PAGE_SIZE : pageSize;
  const [sortBy, setSortBy] = useState('');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  function toggleSort(field: string) {
    const next = nextSortState(field, sortBy, sortDir);
    setSortBy(next.sortBy);
    setSortDir(next.sortDir);
    setPage(1);
  }

  const [form, setForm] = useState<FormValues>(EMPTY_FORM);
  const [editTarget, setEditTarget] = useState<InactiveEntry | null>(null);
  const [rejectTarget, setRejectTarget] = useState<InactiveEntry | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<InactiveEntry | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [selectedInactive, setSelectedInactive] = useState<InactiveEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    }
    if (exportMenuOpen) document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [exportMenuOpen]);

  useEffect(() => {
    const urlTab = searchParams.get('tab') === 'completed' ? 'completed' : 'active';
    if (urlTab !== tab) {
      setTab(urlTab);
      setPage(1);
    }
    const urlSearch = searchParams.get('search') || '';
    if (urlSearch !== search) {
      setSearch(urlSearch);
      setPage(1);
    }
  }, [searchParams]); // eslint-disable-line react-hooks/exhaustive-deps

  function selectTab(next: 'active' | 'completed') {
    setTab(next);
    setPage(1);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'completed') nextParams.set('tab', 'completed');
    else nextParams.delete('tab');
    setSearchParams(nextParams, { replace: true });
  }

  const branchesQuery = useQuery({
    queryKey: ['branches'],
    queryFn: listBranches,
    enabled: user?.role === 'Admin' || user?.role === 'Head Office'
  });

  const params = useMemo(
    () => ({
      search: search.trim() || undefined,
      branches: branchFilters.length ? branchFilters : undefined,
      batch: batchFilter || undefined,
      sortBy: sortBy || undefined,
      sortDir: sortBy ? sortDir : undefined,
      page,
      pageSize: effectivePageSize
    }),
    [search, branchFilters, batchFilter, sortBy, sortDir, page, effectivePageSize]
  );

  const listQuery = useQuery({
    queryKey: ['inactive', tab, params],
    queryFn: () => listInactive(tab === 'completed' ? 'completed' : 'response', params),
    enabled: !!user
  });

  useEffect(() => {
    const mid = searchParams.get('openMid');
    if (!mid || listQuery.isFetching) return;
    const row = listQuery.data?.rows.find((entry) => entry.MID === mid);
    if (!row) return;
    setSelectedInactive(row);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('openMid');
    setSearchParams(nextParams, { replace: true });
  }, [listQuery.data, listQuery.isFetching, searchParams, setSearchParams]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['inactive'] });
  };

  const submitMutation = useMutation({
    mutationFn: () => submitInactive({
      ...form,
      phone2: form.phone2 || undefined,
      phone3: form.phone3 || undefined
    }),
    onSuccess: () => {
      setForm(EMPTY_FORM);
      setPage(1);
      refresh();
    },
    onError: (e) => setError(errorText(e, 'Could not submit the inactive request.'))
  });

  const correctionMutation = useMutation({
    mutationFn: () => scmCorrectInactive(editTarget!.MID, {
      MID: form.mid,
      'Student Name': form.studentName,
      'Phone Number 1': form.phone1,
      'Phone Number 2': form.phone2,
      'Phone Number 3': form.phone3,
      'Last Present Day': form.inactiveFrom,
      Reason: form.reason
    }),
    onSuccess: () => {
      setEditTarget(null);
      setForm(EMPTY_FORM);
      refresh();
    },
    onError: (e) => setError(errorText(e, 'Could not resubmit the correction.'))
  });
  const headOfficeEditMutation = useMutation({
    mutationFn: () => headOfficeUpdateInactive(editTarget!.MID, {
      MID: form.mid,
      'Student Name': form.studentName,
      'Phone Number 1': form.phone1,
      'Phone Number 2': form.phone2 || undefined,
      'Phone Number 3': form.phone3 || undefined,
      'Last Present Day': form.inactiveFrom,
      Reason: form.reason
    }),
    onSuccess: () => {
      setEditTarget(null);
      setForm(EMPTY_FORM);
      refresh();
    },
    onError: (e) => setError(errorText(e, 'Could not save the Head Office edit.'))
  });

  const approveHoMutation = useMutation({
    mutationFn: (mid: string) => headOfficeApproveInactive(mid),
    onSuccess: refresh,
    onError: (e) => setError(errorText(e, 'Could not approve the request.'))
  });

  const approveAdminMutation = useMutation({
    mutationFn: (mid: string) => approveInactive(mid),
    onSuccess: () => {
      refresh();
      if (tab === 'active') setPage(1);
    },
    onError: (e) => setError(errorText(e, 'Could not approve the request.'))
  });

  const rejectMutation = useMutation({
    mutationFn: () => tab === 'active' && rejectTarget
      ? (user?.role === 'Head Office'
          ? headOfficeRejectInactive(rejectTarget.MID, rejectReason)
          : rejectInactive(rejectTarget.MID, rejectReason))
      : Promise.reject(new Error('Invalid rejection target')),
    onSuccess: () => {
      setRejectTarget(null);
      setRejectReason('');
      refresh();
    },
    onError: (e) => setError(errorText(e, 'Could not reject the request.'))
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteInactive(deleteTarget!.MID, tab === 'completed' ? 'completed' : 'response', deleteConfirmText.trim()),
    onSuccess: () => {
      setDeleteTarget(null);
      setDeleteConfirmText('');
      refresh();
    },
    onError: (e) => setError(errorText(e, 'Could not delete the request.'))
  });

  function openEdit(row: InactiveEntry) {
    setEditTarget(row);
    setForm(toForm(row));
  }

  const rows = listQuery.data?.rows || [];
  const total = listQuery.data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / effectivePageSize));

  // Inactive downloads are available only to Head Office and Admin,
  // on both Active and Approved tabs.
  const canExport = user?.role === 'Admin' || user?.role === 'Head Office';

  async function handleExport(format: 'csv' | 'xlsx' | 'pdf') {
    if (!canExport) return;
    setExporting(true);
    setExportMenuOpen(false);
    setError(null);
    try {
      const source = tab === 'completed' ? 'completed' : 'response';
      const allRows: InactiveEntry[] = [];
      let exportPage = 1;
      let totalRows = 0;

      do {
        const result = await listInactive(source, {
          search: search.trim() || undefined,
          branches: branchFilters.length ? branchFilters : undefined,
          batch: batchFilter || undefined,
          page: exportPage,
          pageSize: 200
        });
        allRows.push(...result.rows);
        totalRows = result.total;
        exportPage += 1;
        if (result.rows.length === 0) break;
      } while (allRows.length < totalRows);

      const exportRows = allRows.map((row) => ({
        'Sl No': row['Sl No'],
        Branch: row.Branch,
        MID: row.MID,
        'Student Name': row['Student Name'],
        'Phone Number 1': row['Phone Number 1'],
        'Phone Number 2': row['Phone Number 2'] || '',
        'Phone Number 3': row['Phone Number 3'] || '',
        'Last Present Day': row['Last Present Day'],
        Reason: row.Reason,
        Status: inactiveStatusDisplay(row),
        'Entry Date': row['Entry Date'] || '',
        'Head Office Decision': row['Head Office Decision'] || '',
        'Head Office Name': row['Head Office Name'] || '',
        'Head Office Date': row['Head Office Date'] || '',
        'Admin Approval': row['Admin Approval'] || '',
        'Admin Name': row['Admin Name'] || '',
        'Approval Date': row['Approval Date'] || '',
        'Last Rejection Reason': row['Last Rejection Reason'] || '',
        'Last Rejected By': row['Last Rejected By'] || '',
        'Last Rejected Stage': row['Last Rejected Stage'] || '',
        'Last Rejected Date': row['Last Rejected Date'] || ''
      }));

      if (exportRows.length === 0) {
        setError('There are no records to download for the current filters.');
        return;
      }

      const baseName = `inactive_${tab === 'completed' ? 'approved' : 'active'}_${getIstDateStamp()}`;

      if (format === 'csv') {
        const headers = Object.keys(exportRows[0]);
        const escape = (v: unknown) => {
          const s = v == null ? '' : String(v);
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const csv = [
          headers.join(','),
          ...exportRows.map((r) => headers.map((h) => escape(r[h as keyof typeof r])).join(','))
        ].join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${baseName}.csv`;
        link.click();
        URL.revokeObjectURL(url);
      } else if (format === 'xlsx') {
        const worksheet = XLSX.utils.json_to_sheet(exportRows);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, tab === 'completed' ? 'Approved' : 'Active');
        XLSX.writeFile(workbook, `${baseName}.xlsx`);
      } else {
        const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
        autoTable(doc, {
          head: [Object.keys(exportRows[0])],
          body: exportRows.map((r) => Object.values(r)),
          styles: { fontSize: 6 },
          headStyles: { fontSize: 6 },
          margin: { top: 12, right: 5, bottom: 10, left: 5 }
        });
        doc.save(`${baseName}.pdf`);
      }
    } catch (e) {
      setError(errorText(e, 'Could not export. Please try again.'));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      <div className="shrink-0 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl">{tab === 'completed' ? 'Approved' : 'Inactive'}</h2>
          <p className="text-sm text-ink-700/60 mt-1">
            {canExport ? 'Every branch.' : `${user?.branch} branch.`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canExport && <DownloadMenu exporting={exporting} onExport={handleExport} />}
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-reject/20 bg-reject-light px-4 py-3 text-sm text-reject flex items-center justify-between">
          <span>{error}</span>
          <button onClick={() => setError(null)}><X size={16} /></button>
        </div>
      )}

      <div className="shrink-0 flex flex-wrap items-center gap-3">
        <div className="relative w-72">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-700/40" />
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
              const next = new URLSearchParams(searchParams);
              if (e.target.value) next.set('search', e.target.value);
              else next.delete('search');
              setSearchParams(next, { replace: true });
            }}
            placeholder="Search by name, MID, or phone number"
            className="w-full rounded-md border border-ink-200 pl-8 pr-2 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-ink-900"
          />
        </div>

        {canExport && (
          <BranchFilter
            value={branchFilters}
            onChange={(branches) => {
              setBranchFilters(branches);
              setPage(1);
            }}
            branches={branchesQuery.data || []}
          />
        )}

        {canExport && (
          <BatchFilter
            value={batchFilter}
            onChange={(b) => {
              setBatchFilter(b);
              setPage(1);
            }}
          />
        )}

        {(search || branchFilters.length > 0 || batchFilter) && (
          <button
            onClick={() => {
              setSearch('');
              setBranchFilters([]);
              setBatchFilter('');
              setPage(1);
              const next = new URLSearchParams(searchParams);
              next.delete('search');
              setSearchParams(next, { replace: true });
            }}
            className="flex items-center gap-1 text-sm text-ink-700/50 hover:text-ink-700 transition-colors px-1"
          >
            <X size={13} />
            Clear filters
          </button>
        )}
      </div>

      {listQuery.isLoading && (
        <p className="text-sm text-ink-700/60 px-1">Loading&hellip;</p>
      )}
      {listQuery.isError && (
        <p className="text-sm text-reject px-1">Couldn&rsquo;t load the list. Please refresh.</p>
      )}

      {listQuery.data && (() => {
        // Split into a "Needs Your Attention" table (entries actually
        // awaiting THIS user's action) and the regular table with
        // everything else. Only relevant on the Active tab - the Approved
        // tab is finished work, so it only ever has the single table.
        const attentionRows = tab === 'active' ? rows.filter((r) => r['Awaiting My Action']) : [];
        const hasAttention = attentionRows.length > 0;
        const mainRows = hasAttention ? rows.filter((r) => !r['Awaiting My Action']) : rows;
        const showWorkflowFields = user?.role === 'Admin' || user?.role === 'Head Office';

        const renderHead = () => (
          <thead className={STICKY_HEAD_CLASS}>
            <tr className="text-left text-xs uppercase tracking-wide text-ink-700/50">
              <th className="px-3 py-1.5 font-medium">#</th>
              <SortableTh label="MID" sortKey="MID" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} />
              <SortableTh label="Student" sortKey="Student Name" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} />
              <SortableTh label="Branch" sortKey="Branch" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} />
              {showWorkflowFields && (
                <>
                  <SortableTh label="Batch Name" sortKey="Batch Name" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} />
                  <SortableTh label="Faculty Name" sortKey="Faculty Name" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} />
                </>
              )}
              <th className="px-3 py-1.5 font-medium">Phone numbers</th>
              <SortableTh label="Status" sortKey="Status" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} />
              <th className="px-3 py-1.5 font-medium" aria-hidden="true"></th>
              <th className="px-3 py-1.5 font-medium text-right">Actions</th>
            </tr>
          </thead>
        );

        const renderRows = (list: InactiveEntry[], emptyMessage: string) => (
          <tbody>
            {list.map((row, index) => {
              const awaitingMyAction = canExport && !!row['Awaiting My Action'];
              const phones = [row['Phone Number 1'], row['Phone Number 2'], row['Phone Number 3']].filter(Boolean) as string[];
              return (
                <tr
                  key={`${row.MID}-${row['Sl No']}`}
                  onClick={() => setSelectedInactive(row)}
                  className={`border-b border-ink-100 align-top cursor-pointer hover:bg-paper/60 ${
                    awaitingMyAction ? 'bg-amber-light/40 border-l-2 border-l-amber' : ''
                  }`}
                >
                  <td className="px-3 py-1.5 text-ink-700/50">{(page - 1) * effectivePageSize + index + 1}</td>
                  <td className="px-3 py-1.5 font-mono text-xs">{row.MID}</td>
                  <td className="px-3 py-1.5 font-medium">{row['Student Name']}</td>
                  <td className="px-3 py-1.5 text-ink-700/70">{row.Branch || '—'}</td>
                  {showWorkflowFields && (
                    <>
                      <td className="px-3 py-1.5 text-ink-700/70">{row['Batch Name'] || '—'}</td>
                      <td className="px-3 py-1.5 text-ink-700/70">{row['Faculty Name'] || '—'}</td>
                    </>
                  )}
                  <td className="px-3 py-1.5 text-ink-700/70">
                    {phones.length
                      ? phones.map((p, j) => <div key={j} className="font-mono text-xs">{p}</div>)
                      : <span className="text-ink-700/30 italic">—</span>}
                  </td>
                  <td className="px-3 py-1.5">
                    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs ${STATUS_STYLES[row.Status] || 'bg-paper text-ink-700'}`}>
                      {inactiveStatusDisplay(row)}
                    </span>
                    {awaitingMyAction && (
                      <span className="ml-1.5 inline-block rounded-full px-2 py-0.5 text-[10px] font-medium bg-amber text-white align-middle">
                        Needs your decision
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-1.5 text-ink-700/70">
                    {(user?.role === 'Admin' || user?.role === 'Head Office') && row['Screenshot Uploaded'] && (
                      <span onClick={(e) => e.stopPropagation()}>
                        <ViewAttachmentButtonIcon mid={row.MID} sheet={tab === 'completed' ? 'completed' : 'response'} />
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-1.5 text-right text-ink-700/40">→</td>
                </tr>
              );
            })}
            {list.length === 0 && (
              <tr>
                <td colSpan={8} className="px-5 py-8 text-center text-ink-700/50 text-sm">
                  {emptyMessage}
                </td>
              </tr>
            )}
          </tbody>
        );

        return (
          <div className="flex-1 min-h-0 overflow-auto pr-6 space-y-3">
            {hasAttention && (
              <div className="bg-white rounded-lg border-2 border-amber shadow-panel overflow-clip min-w-fit">
                <div className="px-3 py-1.5 bg-amber-light border-b border-amber/30">
                  <h3 className="text-sm font-semibold text-amber">
                    Needs Your Attention ({attentionRows.length})
                  </h3>
                </div>
                <table className="w-full text-sm min-w-[900px]">
                  {renderHead()}
                  {renderRows(attentionRows, 'Nothing here.')}
                </table>
              </div>
            )}

            <div className="bg-white rounded-lg border border-ink-100 shadow-panel overflow-clip min-w-fit">
              <table className="w-full text-sm min-w-[900px]">
                {renderHead()}
                {renderRows(mainRows, 'No entries match this search.')}
              </table>
            </div>
          </div>
        );
      })()}

      {listQuery.data && (
        <ListFooter
          page={page}
          totalPages={totalPages}
          total={total}
          pageSize={pageSize}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(1);
          }}
          onPageChange={setPage}
        />
      )}

      {selectedInactive && (
        <InactiveDetailsModal
          row={selectedInactive}
          userRole={user?.role}
          sheet={tab==='completed'?'completed':'response'}
          onEdit={() => { openEdit(selectedInactive); setSelectedInactive(null); }}
          onApproveHeadOffice={() => { approveHoMutation.mutate(selectedInactive.MID); setSelectedInactive(null); }}
          onReject={() => { setRejectTarget(selectedInactive); setRejectReason(''); setError(null); setSelectedInactive(null); }}
          onApproveAdmin={() => { approveAdminMutation.mutate(selectedInactive.MID); setSelectedInactive(null); }}
          onDelete={() => { setDeleteTarget(selectedInactive); setSelectedInactive(null); }}
          onClose={() => setSelectedInactive(null)}
        />
      )}

      {editTarget && (user?.role === 'SCM' || user?.role === 'Head Office') && (
        <Modal
          title={user?.role === 'Head Office' ? "Edit Inactive Request" : "Correct Inactive Request"}
          onClose={() => {
            setEditTarget(null);
            setForm(EMPTY_FORM);
          }}
        >
          <Form
            value={form}
            setValue={setForm}
            submitting={correctionMutation.isPending}
            submitLabel={user?.role === 'Head Office' ? 'Save changes' : 'Correct & Resubmit'}
            onSubmit={() => {
              setError(null);
              if (!form.mid.trim() || !form.studentName.trim() || !form.phone1.trim() ||
                  !form.phone2.trim() || !form.inactiveFrom || !form.reason.trim()) {
                setError('MID, name, Phone 1, Phone 2, Last Present Day and Reason are required.');
                return;
              }
              if (user?.role === 'Head Office') headOfficeEditMutation.mutate();
              else correctionMutation.mutate();
            }}
          />
        </Modal>
      )}

      {rejectTarget && (
        <Modal title="Reject Inactive Request" onClose={() => setRejectTarget(null)} width="32rem">
          <div className="p-5 space-y-4">
            <p className="text-sm text-ink-700/70">
              Reject <strong>{rejectTarget.MID}</strong> and return it to SCM?
            </p>
            <textarea
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              rows={5}
              placeholder="Enter rejection reason"
              className="w-full rounded-md border border-ink-100 px-3 py-2 text-sm resize-y min-h-[120px] outline-none focus:border-ink-400"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setRejectTarget(null)} className="rounded-md border border-ink-100 px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={() => {
                  if (!rejectReason.trim()) {
                    setError('Rejection reason is required.');
                    return;
                  }
                  rejectMutation.mutate();
                }}
                disabled={rejectMutation.isPending}
                className="rounded-md bg-reject text-white px-4 py-2 text-sm disabled:opacity-50"
              >
                Reject
              </button>
            </div>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <Modal title="Delete Inactive Request" onClose={() => { setDeleteTarget(null); setDeleteConfirmText(''); }} width="32rem">
          <div className="p-5 space-y-4">
            <p className="text-sm">
              Permanently delete inactive request <strong>{deleteTarget.MID}</strong>?
              This cannot be undone. Type the MID below to confirm.
            </p>
            <input
              required
              autoFocus
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              placeholder={deleteTarget.MID}
              className="w-full rounded-md border border-ink-200 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-reject"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => { setDeleteTarget(null); setDeleteConfirmText(''); }} className="rounded-md border border-ink-100 px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={() => deleteMutation.mutate()}
                disabled={deleteConfirmText.trim() !== deleteTarget.MID || deleteMutation.isPending}
                className="rounded-md bg-reject text-white px-4 py-2 text-sm disabled:opacity-40"
              >
                {deleteMutation.isPending ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}