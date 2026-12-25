import { invoke } from '@tauri-apps/api/core';
import { useId, useRef, useState, type ReactNode } from 'react';

type Item = { path: string; directory: boolean };
type Plan = { id: number; items: Item[] };
type Outcome = {
  path: string;
  status: 'trashed' | 'skipped' | 'failed';
  message: string;
};
const labels = { trashed: '이동 완료', skipped: '건너뜀', failed: '실패' };

export default function TrashTools({
  from,
  other,
  side,
  targets,
  selected,
  filtering,
  disabled,
  lock,
  clear,
  refresh,
  restoreFocus,
  renderTrigger,
}: {
  from: string;
  other: string;
  side: string;
  targets: string[];
  selected: number;
  filtering: boolean;
  disabled: boolean;
  lock: (active: boolean) => void;
  clear: () => void;
  refresh: (id: number) => void;
  restoreFocus: () => void;
  renderTrigger?: (command: {
    disabled: boolean;
    run: () => void;
  }) => ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const title = useId();
  const running = useRef(false);
  const [plan, setPlan] = useState<Plan>();
  const [results, setResults] = useState<Outcome[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = disabled || !targets.length;
  const request = useRef(0);
  async function open() {
    if (blocked || modal.current?.open || running.current) return;
    const token = ++request.current;
    lock(true);
    setError('');
    setResults(undefined);
    setPlan(undefined);
    modal.current!.showModal();
    try {
      const data = await invoke<Plan>('prepare_trash', {
        from,
        other,
        paths: targets,
      });
      if (token !== request.current) {
        await invoke('cancel_trash', { id: data.id });
        return;
      }
      setPlan(data);
    } catch (e) {
      if (token === request.current) setError(String(e));
    }
  }
  async function close() {
    if (running.current) return;
    ++request.current;
    if (plan && !results) {
      running.current = true;
      setBusy(true);
      try {
        await invoke('cancel_trash', { id: plan.id });
      } catch (e) {
        setError(String(e));
        setPlan(undefined);
        return;
      } finally {
        running.current = false;
        setBusy(false);
      }
    }
    modal.current?.close();
    lock(false);
    restoreFocus();
  }
  async function confirm() {
    if (!plan || running.current || results) return;
    running.current = true;
    setBusy(true);
    try {
      setResults(await invoke<Outcome[]>('execute_trash', { id: plan.id }));
    } catch (e) {
      setError(String(e));
      setResults([]);
    } finally {
      refresh(plan.id);
      clear();
      running.current = false;
      setBusy(false);
    }
  }
  const files = plan?.items.filter((i) => !i.directory).length ?? 0;
  const command = { disabled: blocked, run: () => void open() };
  return (
    <>
      {renderTrigger
        ? renderTrigger(command)
        : selected > 0 && (
            <button type="button" disabled={blocked} onClick={command.run}>
              휴지통으로 이동
            </button>
          )}
      <dialog
        className="copy-dialog trash-dialog"
        ref={modal}
        aria-labelledby={title}
        onCancel={(e) => {
          e.preventDefault();
          void close();
        }}
      >
        <h2 id={title}>{results ? '휴지통 이동 결과' : '휴지통 이동 확인'}</h2>
        <p>
          {side} · <bdi>{from}</bdi>
        </p>
        {error && <p role="alert">{error}</p>}
        {results ? (
          <>
            <p role="status">
              {results.length
                ? Object.entries(labels)
                    .map(
                      ([key, label]) =>
                        label +
                        ' ' +
                        results.filter((r) => r.status === key).length +
                        '개',
                    )
                    .join(' · ')
                : '처리 결과를 확인할 수 없습니다. 목록을 새로 고쳐 주세요.'}
            </p>
            <ul>
              {results.map((r) => (
                <li key={r.path}>
                  <bdi>{r.path}</bdi> — {labels[r.status]} {r.message}
                </li>
              ))}
            </ul>
          </>
        ) : plan ? (
          <>
            <p>
              파일 {files}개 · 폴더 {plan.items.length - files}개
            </p>
            <p>
              {filtering
                ? '현재 필터와 일치하는 항목만 처리합니다.'
                : '선택한 폴더의 하위 항목도 포함합니다.'}{' '}
              항목이 남은 폴더는 유지합니다.
            </p>
            <ul>
              {plan.items.map((i) => (
                <li key={i.path}>
                  {i.directory ? '폴더' : '파일'} · <bdi>{i.path}</bdi>
                </li>
              ))}
            </ul>
          </>
        ) : (
          !error && <p role="status">대상 확인 중…</p>
        )}
        <footer>
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => void close()}
          >
            {results || error ? '닫기' : '취소'}
          </button>
          {plan && !results && (
            <button
              type="button"
              className="copy-action"
              onClick={() => void confirm()}
              disabled={busy}
            >
              {busy ? '이동 중…' : '휴지통으로 이동'}
            </button>
          )}
        </footer>
      </dialog>
    </>
  );
}
