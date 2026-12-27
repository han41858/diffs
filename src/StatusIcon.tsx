import type { ReactNode } from 'react';
import type { Row } from './files';
import type { FolderSettings } from './recent';
import { isCommonFolder, type Entry } from './tree';

type Mode = FolderSettings['mode'];
export type ComparisonStatus =
  Row['status'] | 'structure' | 'structure-and-content';
type Status = Mode | ComparisonStatus;

export function comparisonStatus(
  row: Entry,
  partial: boolean,
): ComparisonStatus {
  if (row.scan) return 'pending';
  if (row.status === 'error' || !isCommonFolder(row)) return row.status;
  if (row.descendantStructureChanged)
    return row.contentChanged ? 'structure-and-content' : 'structure';
  if (row.contentChanged) return 'changed';
  return partial || row.waiting || row.status !== 'same' ? 'pending' : 'same';
}

export function comparisonStatusLabel(
  status: Exclude<ComparisonStatus, 'pending'>,
) {
  return status === 'structure-and-content'
    ? '구성 및 내용 다름'
    : statusLabels[status];
}

export const statusLabels: Record<Mode, string> = {
  all: '전체',
  diff: '차이만',
  structure: '구성 다름',
  changed: '내용 다름',
  left: '왼쪽에만',
  right: '오른쪽에만',
  same: '동일',
  error: '오류',
};

const icons: Record<Exclude<Status, 'structure-and-content'>, ReactNode> = {
  all: <path d="M2 3h12v10H2zM8 3v10" />,
  diff: <path d="M4 6h8M8 2v8M4 13h8" />,
  structure: <path d="M2 3h4v10H2zM10 3h4v10h-4zM2 6h4m4 4h4" />,
  changed: <path d="M3 6h10M3 10h10M11 3 5 13" />,
  left: (
    <>
      <path d="M2 5h4v6H2z" fill="currentColor" />
      <path d="M10 5h4v6h-4z" />
    </>
  ),
  right: (
    <>
      <path d="M2 5h4v6H2z" />
      <path d="M10 5h4v6h-4z" fill="currentColor" />
    </>
  ),
  same: <path d="M3 6h10M3 10h10" />,
  error: <path d="M8 3v6M8 13h.01" />,
  pending: <path d="M3 8h.01M8 8h.01M13 8h.01" />,
};

export default function StatusIcon({ status }: { status: Status }) {
  return (
    <svg
      className="status-icon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {icons[status === 'structure-and-content' ? 'structure' : status]}
    </svg>
  );
}
