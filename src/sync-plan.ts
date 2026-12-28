import type { Row } from './files';
import type { PathScope } from './folder-filter';

export type SyncSide = 'left' | 'right';
export type SyncMode =
  'update-right' | 'update-left' | 'two-way' | 'mirror-left' | 'mirror-right';
export type SyncAction =
  'create' | 'overwrite' | 'delete' | 'skip' | 'conflict';
export type SyncEntry = {
  path: string;
  action: SyncAction;
  folder: boolean;
  from?: SyncSide;
  target?: SyncSide;
  bytes: number | null;
  reason?: string;
};
export type SyncSnapshot = {
  rows: readonly Row[];
  swapped: boolean;
  matchesPath: PathScope;
  partial: boolean;
  scanLimited: boolean;
  omitted: readonly string[];
  failedPaths: ReadonlySet<string>;
};

export const syncActions = [
  'create',
  'overwrite',
  'delete',
  'skip',
  'conflict',
] as const;

export const otherSide = (side: SyncSide): SyncSide =>
  side === 'left' ? 'right' : 'left';

export function mirrorSource(mode: SyncMode): SyncSide | undefined {
  if (mode === 'mirror-left') return 'left';
  if (mode === 'mirror-right') return 'right';
}

const parentOf = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf('/')));
const validInfo = (info: NonNullable<Row['left']>) =>
  Number.isSafeInteger(info.size) &&
  info.size >= 0 &&
  Number.isFinite(info.modified);

// Use the unprojected comparison snapshot, not summarized folder statuses or
// visible rows. The result is advisory and carries no execution authorization.
export function buildSyncPlan(
  snapshot: SyncSnapshot,
  mode: SyncMode,
  deletion: { requested: boolean; trashAvailable: boolean },
) {
  const {
    rows,
    swapped,
    matchesPath,
    partial,
    scanLimited,
    omitted,
    failedPaths,
  } = snapshot;
  const mirror = mirrorSource(mode);
  const updateSource =
    mode === 'update-right'
      ? 'left'
      : mode === 'update-left'
        ? 'right'
        : mirror;
  const deleteAllowed =
    !!mirror &&
    deletion.requested &&
    deletion.trashAvailable &&
    !partial &&
    !scanLimited &&
    !omitted.length;
  const physical = (side: SyncSide) => (swapped ? otherSide(side) : side);
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const omittedPaths = new Set(omitted);
  const paths = [
    ...new Set([...byPath.keys(), ...omitted, ...failedPaths]),
  ].sort();
  const plan = new Map<string, SyncEntry>();
  const blocked = new Set<string>();
  const dirsOn = (row: Row | undefined, side: SyncSide) =>
    row?.[`${physical(side)}_dir`];

  for (const path of paths) {
    const row = byPath.get(path);
    const parent = parentOf(path);
    const leftDir = dirsOn(row, 'left');
    const rightDir = dirsOn(row, 'right');
    const left = row?.[physical('left')];
    const right = row?.[physical('right')];
    const folder = Boolean(leftDir || rightDir);
    const leftPresent = leftDir || left;
    const rightPresent = rightDir || right;
    const only = leftPresent ? 'left' : 'right';
    const typeConflict = folder && Boolean(left || right);
    const parentBlocked =
      !!parent && (blocked.has(parent) || !byPath.has(parent));
    const omittedHere = omittedPaths.has(path);
    const unknown =
      !row ||
      !!row.scan ||
      !!row.error ||
      row.status === 'error' ||
      failedPaths.has(path) ||
      row.metadata_incomplete?.some(Boolean);
    if (omittedHere || parentBlocked || typeConflict || unknown)
      blocked.add(path);

    function add(
      action: SyncAction,
      reason?: string,
      target?: SyncSide,
      from?: SyncSide,
      bytes: number | null = null,
    ) {
      plan.set(path, { path, folder, action, reason, from, target, bytes });
    }

    if (omittedHere) add('skip', '탐색 생략');
    else if (!matchesPath || !matchesPath(path)) add('skip', '경로 범위 밖');
    else if (partial) add('skip', '탐색 진행 중');
    else if (parentBlocked) add('conflict', '상위 경로 미확정 또는 충돌');
    else if (typeConflict) add('conflict', '파일과 폴더 충돌');
    else if (unknown || (!leftPresent && !rightPresent)) {
      add('conflict', '항목 정보 미확정');
    } else if ((left && !validInfo(left)) || (right && !validInfo(right))) {
      add('conflict', '파일 크기 또는 수정 일시 미확정');
    } else if (leftPresent && rightPresent) {
      if (leftDir && rightDir) add('skip', '양쪽에 있는 폴더');
      else if (row.status === 'same') add('skip', '내용 동일');
      else if (row.status !== 'changed' || !left || !right) {
        add('conflict', '내용 비교 미확정');
      } else if (left.modified === right.modified) {
        add('conflict', '수정 일시는 같지만 내용 다름');
      } else {
        const newer = left.modified > right.modified ? 'left' : 'right';
        if (!mirror && updateSource && newer !== updateSource) {
          add('skip', '대상이 더 최신', otherSide(updateSource), updateSource);
        } else {
          const from = mirror ?? newer;
          add(
            'overwrite',
            undefined,
            otherSide(from),
            from,
            (from === 'left' ? left : right).size,
          );
        }
      }
    } else if (row.status !== physical(only) || row.scopeIncomplete) {
      add('conflict', '한쪽의 존재 여부 또는 하위 탐색 범위 미확정');
    } else if (updateSource && only !== updateSource) {
      if (!mirror) add('skip', '업데이트 대상에만 있음', only);
      else if (!deleteAllowed) add('skip', '미러 삭제 후보 표시 안 함', only);
      else
        add('delete', undefined, only, undefined, (left ?? right)?.size ?? 0);
    } else {
      const target = otherSide(only);
      const parentPlan = plan.get(parent);
      if (
        parent &&
        !dirsOn(byPath.get(parent), target) &&
        !(
          parentPlan?.action === 'create' &&
          parentPlan.folder &&
          parentPlan.target === target
        )
      ) {
        add('skip', '대상 상위 폴더가 생성 범위에 없음', target, only);
      } else add('create', undefined, target, only, (left ?? right)?.size ?? 0);
    }
  }

  // A directory candidate represents a future empty-directory operation only.
  // Every retained or unverified descendant keeps its ancestors in place.
  const retained = new Set<string>();
  for (let i = paths.length - 1; i >= 0; i--) {
    const path = paths[i];
    const entry = plan.get(path)!;
    if (entry.action === 'delete' && entry.folder && retained.has(path)) {
      plan.set(path, {
        ...entry,
        action: 'skip',
        bytes: null,
        reason: '유지할 하위 항목이 있음',
      });
    } else if (entry.action === 'delete') continue;
    for (let parent = parentOf(path); parent; parent = parentOf(parent)) {
      retained.add(parent);
      if (plan.has(parent)) break;
    }
  }

  const entries = [...plan.values()];
  const totals = {
    create: { count: 0, bytes: 0 },
    overwrite: { count: 0, bytes: 0 },
    delete: { count: 0, bytes: 0 },
    skip: { count: 0, bytes: 0 },
    conflict: { count: 0, bytes: 0 },
  };
  for (const { action, bytes } of entries) {
    totals[action].count++;
    totals[action].bytes += bytes ?? 0;
  }
  return { mode, mirror, entries, totals };
}
