import type { RejectionHistoryEntry } from '@/types';

interface RejectionHistoryRecord {
  'Rejection History'?: RejectionHistoryEntry[];
  'Last Rejection Reason'?: string;
  'Last Rejected By'?: string;
  'Last Rejected Stage'?: string;
  'Last Rejected Date'?: string;
  'Rejected Roles'?: string;
}

export function rejectionHistoryForRecord(record: RejectionHistoryRecord): RejectionHistoryEntry[] {
  if (record['Rejection History']?.length) {
    return [...record['Rejection History']].reverse();
  }
  if (!record['Last Rejection Reason']) return [];

  return [{
    rejectedAt: record['Last Rejected Date'] || '',
    rejectedBy: record['Last Rejected By'] || '',
    rejectedRole: record['Last Rejected Stage'] || '',
    forRoles: record['Last Rejected Stage'] === 'Head Office' && record['Rejected Roles']
      ? record['Rejected Roles'].split(',').map((role) => role.trim()).filter(Boolean)
      : undefined,
    reason: record['Last Rejection Reason'],
  }];
}
