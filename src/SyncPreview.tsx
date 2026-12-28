import { invoke } from '@tauri-apps/api/core';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { native } from './files';
import {
  buildSyncPlan,
  mirrorSource,
  otherSide,
  syncActions,
  type SyncEntry,
  type SyncMode,
  type SyncSide,
  type SyncSnapshot,
} from './sync-plan';
import { capacity } from './TransferProgress';

const labels = {
  create: '생성',
  overwrite: '덮어쓰기',
  delete: '삭제 후보',
  skip: '건너뜀',
  conflict: '충돌',
};
const sides = { left: '왼쪽', right: '오른쪽' } satisfies Record<
  SyncSide,
  string
>;
const pageSize = 100;
type Preview = {
  snapshot: SyncSnapshot;
  roots: [string, string];
  shared: boolean;
  baseline: string | null;
};

export type SyncApprovalHandler = (
  baseline: string,
  roots: [string, string],
  entries: readonly SyncEntry[],
  signal: AbortSignal,
) => Promise<void>;

type Approve = (
  entries: readonly SyncEntry[],
  signal: AbortSignal,
) => Promise<void>;

export default function SyncPreview({
  disabled,
  onApprove,
  ...inputs
}: Preview & { disabled: boolean; onApprove?: SyncApprovalHandler }) {
  const [preview, open] = useState<Preview>();
  return (
    <>
      <button type="button" disabled={disabled} onClick={() => open(inputs)}>
        동기화 미리보기
      </button>
      {preview && (
        <PreviewDialog
          {...preview}
          close={() => open(undefined)}
          approve={
            onApprove && preview.baseline && !preview.snapshot.scanLimited
              ? (entries, signal) => {
                  if (
                    disabled ||
                    preview.baseline !== inputs.baseline ||
                    preview.snapshot.rows !== inputs.snapshot.rows ||
                    preview.roots.some(
                      (root, index) => root !== inputs.roots[index],
                    )
                  )
                    throw Error(
                      '비교 목록이 달라졌습니다. 미리보기를 다시 여세요.',
                    );
                  return onApprove(
                    preview.baseline!,
                    preview.roots,
                    entries,
                    signal,
                  );
                }
              : undefined
          }
        />
      )}
    </>
  );
}

function PreviewDialog({
  snapshot,
  roots,
  shared,
  close,
  approve,
}: Preview & { close: () => void; approve?: Approve }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const processing = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<SyncMode>('update-right');
  const [requestDelete, setRequestDelete] = useState(false);
  const [approveDelete, setApproveDelete] = useState(false);
  const [trash, setTrash] = useState<'idle' | 'available' | 'unavailable'>(
    'idle',
  );
  const [page, setPage] = useState(0);
  const mirror = mirrorSource(mode);
  const unavailable = shared
    ? '공유 폴더에서는 삭제 후보를 만들 수 없습니다.'
    : !native || !/^(Mac|Win)/.test(navigator.platform)
      ? '이 환경에서는 휴지통을 지원하지 않습니다.'
      : snapshot.partial || snapshot.scanLimited || snapshot.omitted.length
        ? '탐색 범위가 제한되어 삭제 후보를 만들 수 없습니다.'
        : !snapshot.matchesPath
          ? 'Include·Exclude 패턴을 확인하세요.'
          : '';
  const safePlan = useMemo(
    () =>
      buildSyncPlan(snapshot, mode, {
        requested: false,
        trashAvailable: false,
      }),
    [snapshot, mode],
  );
  const draft = useMemo(
    () =>
      requestDelete && mirror && !unavailable
        ? buildSyncPlan(snapshot, mode, {
            requested: true,
            trashAvailable: true,
          })
        : null,
    [snapshot, mode, mirror, requestDelete, unavailable],
  );
  useLayoutEffect(() => {
    dialog.current?.showModal();
    return () => processing.current?.abort();
  }, []);
  useEffect(() => {
    if (!draft || !mirror) return;
    const paths = draft.entries
      .filter(({ action }) => action === 'delete')
      .map(({ path, folder }) => [path, folder]);
    if (!paths.length) return;
    let current = true;
    const target = otherSide(mirror) === 'left' ? 0 : 1;
    const checked = (available: boolean) => {
      if (current) setTrash(available ? 'available' : 'unavailable');
    };
    void invoke<boolean>('sync_trash_available', { roots, target, paths }).then(
      checked,
      () => checked(false),
    );
    return () => {
      current = false;
    };
  }, [draft, mirror, roots]);
  const plan = draft && trash === 'available' ? draft : safePlan;
  const checking = draft && draft.totals.delete.count > 0 && trash === 'idle';
  const pages = Math.max(1, Math.ceil(plan.entries.length / pageSize));
  const deleting = plan.totals.delete.count > 0;
  const canApprove =
    !!approve &&
    !saving &&
    !checking &&
    (!deleting || approveDelete) &&
    plan.totals.create.count +
      plan.totals.overwrite.count +
      plan.totals.delete.count >
      0;

  function dismiss() {
    processing.current?.abort();
    dialog.current?.close();
  }

  async function submit() {
    if (!approve || !canApprove || processing.current) return;
    const controller = new AbortController();
    processing.current = controller;
    setSaving(true);
    setError('');
    try {
      await approve(plan.entries, controller.signal);
      if (!controller.signal.aborted) dialog.current?.close();
    } catch (reason) {
      if (!controller.signal.aborted) setError(String(reason));
    } finally {
      processing.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="copy-dialog"
      aria-labelledby={title}
      onCancel={() => processing.current?.abort()}
      onClose={close}
    >
      <h2 id={title}>폴더 동기화 미리보기</h2>
      <p>
        {approve
          ? '승인하면 표시한 생성·덮어쓰기와 별도로 승인한 삭제만 순차 실행합니다.'
          : '비교 스냅샷 기준 · 파일을 변경하거나 대기열에 등록하지 않습니다.'}
      </p>
      {error && <p role="alert">{error}</p>}
      <p>
        왼쪽: <bdi>{roots[0]}</bdi>
        <br />
        오른쪽: <bdi>{roots[1]}</bdi>
      </p>
      <label>
        동기화 방향{' '}
        <select
          value={mode}
          disabled={saving}
          onChange={(event) => {
            setMode(event.currentTarget.value as SyncMode);
            setRequestDelete(false);
            setApproveDelete(false);
            setTrash('idle');
            setPage(0);
          }}
        >
          <option value="update-right">오른쪽 업데이트 (왼쪽 → 오른쪽)</option>
          <option value="update-left">왼쪽 업데이트 (오른쪽 → 왼쪽)</option>
          <option value="two-way">양방향 업데이트</option>
          <option value="mirror-left">왼쪽 기준 미러링</option>
          <option value="mirror-right">오른쪽 기준 미러링</option>
        </select>
      </label>
      {mirror && (
        <p>
          <label>
            <input
              type="checkbox"
              checked={requestDelete && trash !== 'unavailable'}
              disabled={
                saving || Boolean(unavailable) || trash === 'unavailable'
              }
              onChange={(event) => {
                setApproveDelete(false);
                setPage(0);
                setTrash('idle');
                setRequestDelete(event.currentTarget.checked);
              }}
            />{' '}
            미러 삭제 후보 포함
          </label>
          <span role="status">
            {unavailable
              ? ` · ${unavailable}`
              : checking
                ? ' · 휴지통 지원 확인 중…'
                : trash === 'unavailable'
                  ? ' · 로컬 휴지통 지원을 확인할 수 없습니다.'
                  : draft && !draft.totals.delete.count
                    ? ' · 삭제 후보가 없습니다.'
                    : ''}
          </span>
        </p>
      )}
      {!snapshot.matchesPath && <p role="alert">Include·Exclude 패턴 오류</p>}
      {(snapshot.partial ||
        snapshot.scanLimited ||
        snapshot.omitted.length > 0) && <p>확인된 탐색 범위만 표시합니다.</p>}
      <p aria-label="계획 집계" aria-live="polite">
        {syncActions
          .map((action) => {
            const { count, bytes } = plan.totals[action];
            return `${labels[action]} ${count}개${action === 'skip' || action === 'conflict' ? '' : ` (${capacity(bytes)})`}`;
          })
          .join(' · ')}
      </p>
      {!plan.entries.length ? (
        <p>검토할 경로가 없습니다.</p>
      ) : (
        <div
          className="copy-files"
          role="region"
          aria-label="동기화 경로별 계획"
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                <th scope="col">작업</th>
                <th scope="col">상대 경로</th>
                <th scope="col">방향</th>
                <th scope="col">용량</th>
              </tr>
            </thead>
            <tbody>
              {plan.entries
                .slice(page * pageSize, (page + 1) * pageSize)
                .map((entry) => (
                  <tr key={entry.path}>
                    <td>{labels[entry.action]}</td>
                    <td>
                      <bdi>{entry.path}</bdi>
                      {entry.folder && ' (폴더)'}
                      {entry.reason && <small>{entry.reason}</small>}
                    </td>
                    <td>
                      {entry.from && `${sides[entry.from]} → `}
                      {entry.target ? sides[entry.target] : '—'}
                    </td>
                    <td>
                      {entry.bytes === null ? '—' : capacity(entry.bytes)}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
      <footer>
        {pages > 1 && (
          <>
            <button
              type="button"
              disabled={page === 0}
              onClick={() => setPage(page - 1)}
            >
              이전
            </button>
            <span>
              {page + 1} / {pages}
            </span>
            <button
              type="button"
              disabled={page + 1 >= pages}
              onClick={() => setPage(page + 1)}
            >
              다음
            </button>
          </>
        )}
        {approve && deleting && (
          <label>
            <input
              type="checkbox"
              checked={approveDelete}
              disabled={saving}
              onChange={(event) =>
                setApproveDelete(event.currentTarget.checked)
              }
            />{' '}
            표시한 삭제 후보를 휴지통으로 이동하는 데 동의합니다
          </label>
        )}
        {approve && (
          <button
            type="button"
            disabled={!canApprove}
            onClick={() => void submit()}
          >
            {saving ? '승인 범위 확인 중…' : '계획 승인 및 실행'}
          </button>
        )}
        <button type="button" onClick={dismiss}>
          닫기
        </button>
      </footer>
    </dialog>
  );
}
