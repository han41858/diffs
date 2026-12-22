import TransferProgress, { capacity, type Progress } from './TransferProgress';
import { Channel, invoke } from '@tauri-apps/api/core';
import { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

type Choice = {
  size: number;
  path: string;
  target: string;
  exists: boolean;
  error?: string;
};
type Plan = { id: number; files: Choice[] };
type Result = {
  path: string;
  status: 'copied' | 'moved' | 'failed' | 'skipped' | 'cancelled';
  error?: string;
};
const labels = {
  copied: '성공',
  moved: '성공',
  failed: '실패',
  skipped: '건너뜀',
  cancelled: '취소',
};
export type Selection = { side: 'left' | 'right'; paths: Set<string> };

export default function CopyTools({
  selection,
  roots,
  swapped,
  busy,
  clear,
  refresh,
}: {
  selection: Selection;
  roots: [string, string];
  swapped: boolean;
  busy: boolean;
  clear: () => void;
  refresh: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [operation, setOperation] = useState<'복사' | '이동'>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Plan>();
  const [report, setReport] = useState<{
    operation: '복사' | '이동';
    results: Result[];
  }>();
  const [overwrite, setOverwrite] = useState(new Set<string>());
  const [progress, setProgress] = useState<Progress>();
  const hasConflicts = plan?.files.some((file) => file.exists && !file.error);
  let count = 0;
  let total = 0;
  for (const file of plan?.files ?? []) {
    if (file.error || (file.exists && !overwrite.has(file.path))) continue;
    count++;
    total += file.size;
  }
  const left = selection.side === 'left';
  const [from, to] = left ? roots : [roots[1], roots[0]];
  const destinationRight = left !== swapped;
  const destination = destinationRight ? '오른쪽' : '왼쪽';
  const moving = operation === '이동';
  useLayoutEffect(() => {
    if (!operation) return;
    const modal = dialog.current!;
    modal.showModal();
    let valid = true;
    invoke<Plan>('prepare_copy', {
      from,
      to,
      paths: [...selection.paths],
      ...(moving ? { moving: true } : {}),
    }).then(
      (data) => {
        if (valid) setPlan(data);
      },
      (reason) => {
        if (valid) setError(String(reason));
      },
    );
    return () => {
      valid = false;
      modal.close();
    };
  }, [operation, moving, from, to, selection.paths]);

  function close() {
    dialog.current?.close();
    setOperation(undefined);
    setError('');
    setPlan(undefined);
    setOverwrite(new Set());
  }
  async function execute() {
    if (!plan || !operation || working || count === 0) return;
    setProgress(undefined);
    setWorking(true);
    const progress = new Channel<Progress>(setProgress);
    try {
      const outcomes = await invoke<Result[]>('execute_copy', {
        progress,
        id: plan.id,
        overwrite: [...overwrite],
      });
      const byPath = new Map(outcomes.map((item) => [item.path, item]));
      setReport({
        operation,
        results: plan.files.map(
          ({ path, error }) =>
            byPath.get(path) ?? {
              path,
              error: error || '결과를 확인할 수 없습니다.',
              status: 'failed',
            },
        ),
      });
    } catch (reason) {
      setReport({
        operation,
        results: plan.files.map(({ path }) => ({
          path,
          status: 'failed',
          error: String(reason),
        })),
      });
    } finally {
      setWorking(false);
      close();
      refresh();
    }
  }
  return (
    <>
      {selection.paths.size > 0 ? (
        <div className="copy-bar">
          {(['복사', '이동'] as const).map((action) => {
            const name = `${destination}으로 ${action}`;
            return (
              <button
                key={action}
                type="button"
                className="copy-action"
                disabled={busy}
                title={name}
                aria-label={name}
                onClick={() => setOperation(action)}
              >
                {destinationRight ? `${action} →` : `← ${action}`}
              </button>
            );
          })}
          <span aria-live="polite">{selection.paths.size}개 선택</span>
          <button onClick={clear} aria-label="복사 선택 해제">
            <X size={15} />
          </button>
        </div>
      ) : (
        <div className="copy-hint">
          복사하거나 이동할 파일의 왼쪽 또는 오른쪽 칸을 선택하세요. 같은 쪽에서
          여러 개를 선택할 수 있습니다.
        </div>
      )}
      {report && report.results.length > 0 && (
        <details open className="copy-results">
          <summary>
            {report.operation} 결과 · {report.results.length}개
          </summary>
          <button
            aria-label={`${report.operation} 결과 닫기`}
            onClick={() => setReport(undefined)}
          >
            <X size={14} />
          </button>
          <ul>
            {report.results.map(({ path, status, error }) => (
              <li key={path}>
                <strong className={status}>{labels[status]}</strong> {path}{' '}
                {error}
              </li>
            ))}
          </ul>
        </details>
      )}
      <dialog
        className="copy-dialog"
        aria-labelledby="copy-title"
        ref={dialog}
        onCancel={(e) => {
          e.preventDefault();
          if (!working) close();
        }}
      >
        <h2 id="copy-title">
          파일 {operation}
          {!working && ' 확인'}
        </h2>
        <div className="copy-paths">
          <p>
            출발 폴더 <bdi>{from}</bdi>
          </p>
          <p>
            대상 폴더 <bdi>{to}</bdi>
          </p>
          {moving && !working && (
            <p>이동에 성공한 파일은 출발 폴더에서 제거됩니다.</p>
          )}
        </div>
        {working && plan ? (
          <TransferProgress
            id={plan.id}
            total={total}
            progress={progress}
            moving={moving}
          />
        ) : (
          <>
            {error ? (
              <p role="alert">{error}</p>
            ) : !plan ? (
              <p role="status">파일 확인 중…</p>
            ) : (
              <>
                {hasConflicts && (
                  <p className="copy-overwrite-hint">
                    기존 파일은 기본으로 건너뜁니다. 덮어쓸 파일만 체크하세요.
                  </p>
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
                      {plan.files.map(({ path, target, exists, error }) => (
                        <tr key={path}>
                          {hasConflicts && (
                            <td>
                              {exists && !error && (
                                <input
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
                            <bdi>{path}</bdi>
                            {path !== target && (
                              <>
                                {' '}
                                → <bdi>{target}</bdi>
                              </>
                            )}
                            {error ? (
                              <small role="alert">{error}</small>
                            ) : (
                              !exists && <small>새 파일</small>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <footer>
              {plan && (
                <span aria-live="polite">
                  {count === 0
                    ? `${operation}할 파일 없음`
                    : `${operation}할 파일 ${count}개 · ${capacity(total)}`}
                </span>
              )}
              <button type="button" disabled={working} onClick={close}>
                취소
              </button>
              <button
                className="copy-action"
                type="button"
                disabled={working || count === 0}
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
