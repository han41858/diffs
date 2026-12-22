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
  status: 'copied' | 'failed' | 'skipped' | 'cancelled';
  error?: string;
};
const labels = {
  copied: '성공',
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
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Plan>();
  const [results, setResults] = useState<Result[]>([]);
  const [overwrite, setOverwrite] = useState(new Set<string>());
  const [progress, setProgress] = useState<Progress>();
  const total =
    plan?.files.reduce(
      (sum, f) =>
        sum + (f.error || (f.exists && !overwrite.has(f.path)) ? 0 : f.size),
      0,
    ) ?? 0;
  const left = selection.side === 'left';
  const [from, to] = left ? roots : [roots[1], roots[0]];
  const direction = left !== swapped ? '오른쪽으로 복사 →' : '← 왼쪽으로 복사';
  useLayoutEffect(() => {
    if (!open) return;
    const modal = dialog.current!;
    modal.showModal();
    let valid = true;
    invoke<Plan>('prepare_copy', {
      from,
      to,
      paths: [...selection.paths],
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
  }, [open, from, to, selection.paths]);

  function close() {
    dialog.current?.close();
    setOpen(false);
    setError('');
    setPlan(undefined);
    setOverwrite(new Set());
  }
  async function copy() {
    if (!plan || working) return;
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
      setResults(
        plan.files.map(
          ({ path, error }) =>
            byPath.get(path) ?? {
              path,
              error: error || '결과를 확인할 수 없습니다.',
              status: 'failed',
            },
        ),
      );
    } catch (reason) {
      setResults(
        plan.files.map(({ path }) => ({
          path,
          status: 'failed',
          error: String(reason),
        })),
      );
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
          <button
            type="button"
            className="copy-action"
            disabled={busy}
            onClick={() => setOpen(true)}
          >
            {direction}
          </button>
          <span aria-live="polite">{selection.paths.size}개 선택</span>
          <button onClick={clear} aria-label="복사 선택 해제">
            <X size={15} />
          </button>
        </div>
      ) : (
        <div className="copy-hint">
          복사할 파일의 왼쪽 또는 오른쪽 칸을 선택하세요. 같은 쪽에서 여러 개를
          선택할 수 있습니다.
        </div>
      )}
      {results.length > 0 && (
        <details open className="copy-results">
          <summary>복사 결과 · {results.length}개</summary>
          <button aria-label="복사 결과 닫기" onClick={() => setResults([])}>
            <X size={14} />
          </button>
          <ul>
            {results.map(({ path, status, error }) => (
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
        <h2 id="copy-title">{working ? '파일 복사' : '파일 복사 확인'}</h2>
        <p>
          출발 폴더 <bdi>{from}</bdi>
        </p>
        <p>
          대상 폴더 <bdi>{to}</bdi>
        </p>
        {working && plan ? (
          <TransferProgress id={plan.id} total={total} progress={progress} />
        ) : (
          <>
            {error ? (
              <p role="alert">{error}</p>
            ) : !plan ? (
              <p role="status">파일 확인 중…</p>
            ) : (
              <>
                <p>기존 파일은 건너뜁니다. 덮어쓸 파일만 체크하세요.</p>
                <ul>
                  {plan.files.map(({ path, target, exists, error }) => (
                    <li key={path}>
                      <span>
                        <bdi>{path}</bdi>
                        {path !== target && (
                          <>
                            {' '}
                            → <bdi>{target}</bdi>
                          </>
                        )}
                      </span>
                      {error ? (
                        <span role="alert">{error}</span>
                      ) : exists ? (
                        <label>
                          <input
                            type="checkbox"
                            disabled={working}
                            checked={overwrite.has(path)}
                            aria-label={path + ' 덮어쓰기'}
                            onChange={(e) => {
                              const next = new Set(overwrite);
                              if (e.target.checked) next.add(path);
                              else next.delete(path);
                              setOverwrite(next);
                            }}
                          />
                          {overwrite.has(path) ? '덮어쓰기' : '건너뛰기'}
                        </label>
                      ) : (
                        <span>새 파일</span>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <footer>
              <span>복사 용량 {capacity(total)}</span>
              <button type="button" disabled={working} onClick={close}>
                취소
              </button>
              <button
                className="copy-action"
                type="button"
                disabled={working || !plan?.files.some((f) => !f.error)}
                onClick={() => void copy()}
              >
                복사 실행
              </button>
            </footer>
          </>
        )}
      </dialog>
    </>
  );
}
