import TransferNotice, {
  type TransferReport,
  type TransferResult,
} from './TransferNotice';
import TransferProgress, {
  capacityParts,
  spaceLabel,
  type Progress,
} from './TransferProgress';
import { Channel, invoke } from '@tauri-apps/api/core';
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { FolderInput, FolderOutput } from 'lucide-react';

type Choice = {
  size: number;
  path: string;
  target: string;
  exists: boolean;
  changed?: boolean;
  error?: string;
};
type Plan = { id: number; files: Choice[] };
export type Selection = { side: 'left' | 'right'; paths: Set<string> };

export default function CopyTools({
  selection,
  roots,
  swapped,
  busy,
  clear,
  refresh,
  restoreFocus,
  progressSlot,
  onTransferChange,
  onPrepareChange,
}: {
  selection: Selection;
  roots: [string, string];
  swapped: boolean;
  busy: boolean;
  clear: () => void;
  refresh: (id: number) => void;
  restoreFocus: () => void;
  progressSlot: RefObject<HTMLDivElement | null>;
  onTransferChange: (active: boolean) => void;
  onPrepareChange: (active: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState<{
    action: '복사' | '이동';
    paths: string[];
  }>();
  const operation = request?.action;
  const [transfer, setTransfer] = useState<{
    id: number;
    total: number;
    count: number;
    moving: boolean;
    progress?: Progress;
  }>();
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Plan>();
  const [available, setAvailable] = useState<number | null>();
  const [report, setReport] = useState<TransferReport>();
  const dismissReport = useCallback(() => setReport(undefined), []);
  const [overwrite, setOverwrite] = useState(new Set<string>());
  const overwritePrefix = useId();
  const conflicts =
    plan?.files.filter((file) => file.exists && !file.error) ?? [];
  const hasConflicts = conflicts.length > 0;
  let count = 0;
  let total = 0;
  for (const file of plan?.files ?? []) {
    if (file.error || (file.exists && !overwrite.has(file.path))) continue;
    count++;
    // Charge each full write without assuming any earlier space was freed.
    total += file.size;
  }
  const overLimit = available != null && total > available;
  const [amount, unit] = capacityParts(total);
  const left = selection.side === 'left';
  const [from, to] = left ? roots : [roots[1], roots[0]];
  const destinationRight = left !== swapped;
  const destination = destinationRight ? '오른쪽' : '왼쪽';
  const moving = operation === '이동';
  useLayoutEffect(() => {
    if (!request) return;
    const modal = dialog.current!;
    modal.showModal();
    let valid = true;
    invoke<Plan>('prepare_copy', {
      from,
      to,
      paths: request.paths,
      ...(moving ? { moving: true } : {}),
    }).then(
      (data) => {
        if (!valid) return;
        setPlan(data);
        if (data.files.some((file) => file.changed)) refresh(data.id);
      },
      (reason) => {
        if (valid) setError(String(reason));
      },
    );
    return () => {
      valid = false;
      modal.close();
    };
  }, [request, moving, from, to]);

  useLayoutEffect(() => {
    if (!request) return;
    let valid = true;
    setAvailable(undefined);
    void invoke<number>('available_space', { path: to }).then(
      (bytes) => {
        if (valid) setAvailable(bytes);
      },
      () => {
        if (valid) setAvailable(null);
      },
    );
    return () => {
      valid = false;
    };
  }, [request, to]);

  function selectConflicts() {
    setOverwrite(new Set(conflicts.map(({ path }) => path)));
  }
  function close() {
    dialog.current?.close();
    onPrepareChange(false);
    setRequest(undefined);
    setError('');
    setPlan(undefined);
    setOverwrite(new Set());
  }
  function cancel() {
    if (operation && plan?.files.some((file) => file.changed)) {
      setReport({
        operation,
        results: plan.files
          .filter((file) => file.changed)
          .map(({ path, error }) => ({ path, error, status: 'detected' })),
      });
    }
    close();
    restoreFocus();
  }
  async function execute() {
    if (!plan || !operation || transfer || busy || count === 0) return;
    const { id } = plan;
    const approved = [...overwrite];
    onTransferChange(true);
    setReport(undefined);
    setTransfer({ id, total, count, moving });
    close();
    restoreFocus();
    const progress = new Channel<Progress>((update) => {
      setTransfer((current) =>
        current?.id === id ? { ...current, progress: update } : current,
      );
    });
    try {
      const outcomes = await invoke<TransferResult[]>('execute_copy', {
        progress,
        id,
        overwrite: approved,
      });
      const byPath = new Map(outcomes.map((item) => [item.path, item]));
      setReport({
        operation,
        results: plan.files.map(
          ({ path, error, changed }) =>
            byPath.get(path) ?? {
              path,
              changed,
              error: error || '결과를 확인할 수 없습니다.',
              status: changed ? 'skipped' : 'failed',
            },
        ),
      });
    } catch (reason) {
      setReport({
        operation,
        results: plan.files.map(({ path, changed, error }) => ({
          path,
          changed,
          status: changed ? 'skipped' : 'failed',
          error: error || String(reason),
        })),
      });
    } finally {
      if (progressSlot.current?.contains(document.activeElement))
        restoreFocus();
      setTransfer(undefined);
      refresh(id);
      onTransferChange(false);
    }
  }
  return (
    <>
      {selection.paths.size > 0 && (
        <div
          className="copy-bar"
          data-source={destinationRight ? 'left' : 'right'}
        >
          {(['복사', '이동'] as const).map((action) => {
            const name = `${destination}으로 ${action}`;
            return (
              <button
                key={action}
                type="button"
                className="copy-action"
                disabled={busy || !!transfer}
                title={name}
                aria-label={name}
                onClick={() => {
                  onPrepareChange(true);
                  setRequest({ action, paths: [...selection.paths] });
                }}
              >
                {destinationRight ? `${action} →` : `← ${action}`}
              </button>
            );
          })}
          <span>{selection.paths.size}개 선택</span>
          <button type="button" onClick={clear} aria-label="복사 선택 해제">
            선택 취소
          </button>
        </div>
      )}
      {transfer &&
        progressSlot.current &&
        createPortal(<TransferProgress {...transfer} />, progressSlot.current)}
      <TransferNotice
        report={report}
        dismiss={dismissReport}
        restoreFocus={restoreFocus}
      />
      <dialog
        className="copy-dialog"
        aria-labelledby="copy-title"
        ref={dialog}
        onCancel={(e) => {
          e.preventDefault();
          cancel();
        }}
      >
        <h2 id="copy-title">파일 {operation} 확인</h2>
        <div className="copy-paths">
          <p>
            <FolderOutput size={16} aria-hidden="true" />
            출발 폴더 <bdi>{from}</bdi>
          </p>
          <p>
            <FolderInput size={16} aria-hidden="true" />
            대상 폴더 <bdi>{to}</bdi>
          </p>
          {moving && <p>이동에 성공한 파일은 출발 폴더에서 제거됩니다.</p>}
        </div>
        {request && (
          <>
            {error ? (
              <p role="alert">{error}</p>
            ) : !plan ? (
              <p role="status">파일 확인 중…</p>
            ) : (
              <>
                {hasConflicts && (
                  <>
                    <p className="copy-overwrite-hint">
                      기존 파일은 기본으로 건너뜁니다. 덮어쓸 파일만 체크하세요.
                    </p>
                    <div className="copy-overwrite-actions">
                      <button type="button" onClick={selectConflicts}>
                        모두 덮어쓰기
                      </button>
                      <button
                        type="button"
                        onClick={() => setOverwrite(new Set())}
                      >
                        모두 건너뛰기
                      </button>
                    </div>
                  </>
                )}
                <div className="copy-files">
                  <table>
                    <thead>
                      <tr>
                        {hasConflicts && <th scope="col">덮어쓰기</th>}
                        <th scope="col">파일</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.files.map((file, index) => {
                        const { path, target, exists, error } = file;
                        const checkboxId =
                          exists && !error
                            ? `${overwritePrefix}-${index}`
                            : undefined;
                        const names = (
                          <>
                            <bdi>{path}</bdi>
                            {path !== target && (
                              <>
                                {' '}
                                → <bdi>{target}</bdi>
                              </>
                            )}
                          </>
                        );
                        return (
                          <tr key={path}>
                            {hasConflicts && (
                              <td>
                                {checkboxId && (
                                  <input
                                    id={checkboxId}
                                    type="checkbox"
                                    checked={overwrite.has(path)}
                                    aria-label={path + ' 덮어쓰기'}
                                    onChange={(e) => {
                                      const next = new Set(overwrite);
                                      if (e.target.checked) next.add(path);
                                      else next.delete(path);
                                      setOverwrite(next);
                                    }}
                                  />
                                )}
                              </td>
                            )}
                            <td>
                              {checkboxId ? (
                                <label htmlFor={checkboxId}>{names}</label>
                              ) : (
                                names
                              )}
                              {error ? (
                                <small role="alert">
                                  {file.changed && '파일 변경 감지 · '}
                                  {error}
                                </small>
                              ) : (
                                !exists && <small>새 파일</small>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <footer>
              <span aria-live="polite">
                {plan && (
                  <>
                    <span>
                      {count === 0 ? (
                        `${operation}할 파일 없음`
                      ) : (
                        <>
                          {`${operation}할 파일 ${count}개 · `}
                          <span
                            className="copy-size-number"
                            data-over-limit={overLimit || undefined}
                          >
                            {amount}
                          </span>{' '}
                          {unit}
                        </>
                      )}
                    </span>
                    {' · '}
                  </>
                )}
                <span>
                  {available === undefined
                    ? '대상 여유 공간 확인 중…'
                    : spaceLabel(available, '대상 여유 공간')}
                </span>
              </span>
              <button type="button" onClick={cancel}>
                취소
              </button>
              <button
                className="copy-action"
                type="button"
                disabled={!!transfer || busy || count === 0}
                onClick={() => void execute()}
              >
                {operation}
              </button>
            </footer>
          </>
        )}
      </dialog>
    </>
  );
}
