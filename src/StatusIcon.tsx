import type { ReactNode } from 'react';
import type { Row } from './files';
import type { FolderSettings } from './recent';
import { isCommonFolder, pendingMetadata, type Entry } from './tree';

type Mode = FolderSettings['mode'];
type MetadataStatus = NonNullable<ReturnType<typeof pendingMetadata>>;
export type ComparisonStatus =
  Row['status'] | MetadataStatus | 'structure' | 'structure-and-content';
type Status = Mode | ComparisonStatus;

export function comparisonStatus(
  row: Entry,
  partial: boolean,
  showMetadata = false,
): ComparisonStatus {
  if (row.scan) return 'pending';
  if (row.status === 'error' || !isCommonFolder(row))
    return (showMetadata && pendingMetadata(row)) || row.status;
  if (row.descendantStructureChanged)
    return row.contentChanged ? 'structure-and-content' : 'structure';
  if (row.contentChanged) return 'changed';
  if (!partial && row.status === 'limited') return 'limited';
  return partial || row.waiting || row.status !== 'same' ? 'pending' : 'same';
}

export function comparisonStatusLabel(
  status: Exclude<ComparisonStatus, 'pending'>,
) {
  if (status === 'structure-and-content') return '구성 및 내용 다름';
  if (status === 'limited') return '하위 탐색 일부 생략';
  if (status === 'metadata-same' || status === 'metadata-different')
    return `${statusLabels[status]} · 내용 미판정`;
  return statusLabels[status];
}

export const statusLabels: Record<Mode, string> = {
  all: '전체',
  diff: '차이만',
  structure: '구성 다름',
  changed: '내용 다름',
  left: '왼쪽에만',
  right: '오른쪽에만',
  'left-newer': '왼쪽이 최신',
  'right-newer': '오른쪽이 최신',
  'modified-different': '수정 일시 다름',
  same: '동일',
  'metadata-same': '메타데이터 일치',
  'metadata-different': '메타데이터 차이',
  pending: '미판정',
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
  'left-newer': <path d="M2 8a6 6 0 1 0 12 0A6 6 0 0 0 2 8zM8 4v4H5" />,
  'right-newer': <path d="M2 8a6 6 0 1 0 12 0A6 6 0 0 0 2 8zM8 4v4h3" />,
  'modified-different': (
    <path d="M2 8a6 6 0 1 0 12 0A6 6 0 0 0 2 8zM8 4v4l2 2" />
  ),
  same: <path d="M3 6h10M3 10h10" />,
  'metadata-same': <path d="M3 2h10v12H3zM6 7h4M6 10h4" />,
  'metadata-different': <path d="M3 2h10v12H3zM6 7h4M6 10h4M10 5l-4 7" />,
  error: <path d="M8 3v6M8 13h.01" />,
  pending: <path d="M3 8h.01M8 8h.01M13 8h.01" />,
  limited: <path d="M2 3h12v10H2zM5 11l6-6" />,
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
