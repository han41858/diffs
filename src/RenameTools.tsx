import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Selection } from './CopyTools';

export type RenameTarget = { path: string; side: Selection['side'] };
export type RenameEntry = (
  target: RenameTarget,
  name: string,
  committed: (path: string) => void,
) => Promise<void>;

export default function RenameTools({
  target,
  disabled,
  rename,
  onPrepareChange,
  restoreFocus,
  selectRenamed,
  renderTrigger,
}: {
  target?: RenameTarget;
  disabled: boolean;
  rename: RenameEntry;
  onPrepareChange: (active: boolean) => void;
  restoreFocus: () => void;
  selectRenamed: (target: RenameTarget, path: string) => void;
  renderTrigger?: (command: {
    disabled: boolean;
    run: () => void;
  }) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const title = useId();
  const [entry, setEntry] = useState<RenameTarget>();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const original = entry?.path.split('/').pop();

  useLayoutEffect(() => {
    if (!entry) return;
    const modal = dialog.current!;
    modal.showModal();
    input.current?.select();
    return () => modal.close();
  }, [entry]);

  function openRename() {
    if (disabled || !target || dialog.current?.open) return;
    onPrepareChange(true);
    setName(target.path.split('/').pop()!);
    setError('');
    setEntry(target);
  }

  function cancel() {
    if (!entry || submitting.current) return;
    dialog.current?.close();
    setEntry(undefined);
    onPrepareChange(false);
    restoreFocus();
  }

  async function confirm() {
    if (!entry || submitting.current || !name.trim() || name === original)
      return;
    submitting.current = true;
    setSaving(true);
    setError('');
    try {
      await rename(entry, name, (path) => {
        dialog.current?.close();
        setEntry(undefined);
        selectRenamed(entry, path);
      });
      onPrepareChange(false);
    } catch (reason) {
      setError(String(reason));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  const command = { disabled: disabled || !target, run: openRename };
  return (
    <>
      {renderTrigger ? (
        renderTrigger(command)
      ) : (
        <button type="button" disabled={command.disabled} onClick={command.run}>
          이름 변경
        </button>
      )}
      <dialog
        ref={dialog}
        className="copy-dialog"
        aria-labelledby={title}
        onCancel={(event) => {
          event.preventDefault();
          cancel();
        }}
      >
        <h2 id={title}>이름 변경</h2>
        <p>
          <bdi>{entry?.path}</bdi>
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void confirm();
          }}
        >
          <label>
            새 이름{' '}
            <input
              ref={input}
              type="text"
              value={name}
              readOnly={saving}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <footer>
            <button type="button" disabled={saving} onClick={cancel}>
              취소
            </button>
            <button
              type="submit"
              disabled={saving || !name.trim() || name === original}
            >
              확인
            </button>
          </footer>
        </form>
      </dialog>
    </>
  );
}
