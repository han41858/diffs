import TrashTools from './TrashTools';
import { folderCommandTitle, folderShortcutPlatform } from './FolderShortcuts';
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
  type ReactNode,
} from 'react';
import type { MenuCommand } from './EntryMenu';
import { createPortal } from 'react-dom';
import { FolderInput, FolderOutput } from 'lucide-react';

type Choice = {
  size: number;
  path: string;
  target: string;
  exists: boolean;
  directory?: boolean;
  parents?: string[];
  changed?: boolean;
  error?: string;
};
type Plan = { id: number; files: Choice[] };
export type Selection = { side: 'left' | 'right'; paths: Set<string> };
export type TransferCommands = {
  copy: MenuCommand;
  move: MenuCommand;
  trash: MenuCommand;
  destination: string;
  copyShortcut: 'copyRight' | 'copyLeft';
  moveShortcut: 'moveRight' | 'moveLeft';
};

const conflict = (item: Choice) => item.exists && !item.directory;

export default function CopyTools({
  selection,
  renameCommand,
  transferOnly,
  targets,
  recursive,
  filtering,
  roots,
  swapped,
  busy,
  clear,
  refresh,
  restoreFocus,
  transferSlot,
  onTransferChange,
  onPrepareChange,
  disabled,
  renderMenu,
}: {
  selection: Selection;
  renameCommand: MenuCommand;
  transferOnly: boolean;
  targets: string[];
  recursive: boolean;
  filtering: boolean;
  roots: [string, string];
  swapped: boolean;
  busy: boolean;
  clear: () => void;
  refresh: (id: number) => void;
  restoreFocus: () => void;
  transferSlot: HTMLDivElement | null;
  onTransferChange: (active: boolean) => void;
  onPrepareChange: (active: boolean) => void;
  disabled: boolean;
  renderMenu: (commands: TransferCommands) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState<{
    action: '복사' | '이동';
    paths: string[];
    selected: string[];
    recursive: boolean;
    filtering: boolean;
  }>();
  const operation = request?.action;
  const [transfer, setTransfer] = useState<{
    id: number;
    total: number;
    count: number;
    moving: boolean;
    includesFolders: boolean;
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
    plan?.files.filter((item) => conflict(item) && !item.error) ?? [];
  const hasConflicts = conflicts.length > 0;
  const ready =
    plan?.files.filter(
      (item) => !item.error && (!conflict(item) || overwrite.has(item.path)),
    ) ?? [];
  const directories = new Set(
    ready.filter((item) => item.directory).map((item) => item.target),
  );
  const implicit = [
    ...new Set(ready.flatMap((item) => item.parents ?? [])),
  ].filter((path) => !directories.has(path));
  const folderCount = ready.filter((item) => item.directory).length;
  const count = ready.length;
  const fileCount = count - folderCount;
  // Charge each full write without assuming any earlier space was freed.
  const total = ready.reduce((sum, item) => sum + item.size, 0);
  const overLimit = available != null && total > available;
  const [amount, unit] = capacityParts(total);
  const left = selection.side === 'left';
  const [from, to] = left ? roots : [roots[1], roots[0]];
  const destinationRight = left !== swapped;
  const destination = destinationRight ? '오른쪽' : '왼쪽';
  const copyShortcut = destinationRight ? 'copyRight' : 'copyLeft';
  const moveShortcut = destinationRight ? 'moveRight' : 'moveLeft';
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
    setTransfer({ id, total, count, moving, includesFolders: folderCount > 0 });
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
      if (transferSlot?.contains(document.activeElement)) restoreFocus();
      setTransfer(undefined);
      refresh(id);
      onTransferChange(false);
    }
  }
  const blocked = disabled || busy || !!transfer || !!request;
  const selectedCount = selection.paths.size;
  const cannotTransfer = blocked || !selectedCount || !targets.length;
  function start(action: '복사' | '이동') {
    if (cannotTransfer) return;
    onPrepareChange(true);
    setRequest({
      action,
      paths: targets,
      selected: [...selection.paths],
      recursive,
      filtering,
    });
  }
  return (
    <>
      <TrashTools
        from={from}
        other={to}
        side={destinationRight ? '왼쪽' : '오른쪽'}
        targets={targets}
        selected={selectedCount}
        filtering={filtering}
        disabled={blocked || transferOnly || !folderShortcutPlatform}
        lock={onPrepareChange}
        clear={clear}
        refresh={refresh}
        restoreFocus={restoreFocus}
        renderTrigger={(trash) => (
          <>
            <div
              className="folder-actions"
              data-empty={!selectedCount || undefined}
            >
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
                      disabled={cannotTransfer}
                      title={folderCommandTitle(
                        name,
                        action === '복사' ? copyShortcut : moveShortcut,
                        cannotTransfer,
                      )}
                      aria-label={name}
                      onClick={() => start(action)}
                    >
                      {destinationRight ? `${action} →` : `← ${action}`}
                    </button>
                  );
                })}
                <span className="folder-selection-count">
                  {selectedCount}개 선택
                </span>
                <button
                  type="button"
                  disabled={!selectedCount}
                  aria-label="복사 선택 해제"
                  onClick={() => {
                    clear();
                    restoreFocus();
                  }}
                >
                  선택 취소
                </button>
              </div>
              {!transferOnly && (
                <>
                  <button
                    type="button"
                    disabled={!selectedCount || renameCommand.disabled}
                    title={folderCommandTitle(
                      '이름 변경',
                      'rename',
                      !selectedCount || renameCommand.disabled,
                    )}
                    onClick={renameCommand.run}
                  >
                    이름 변경
                  </button>
                  <button
                    type="button"
                    disabled={!selectedCount || trash.disabled}
                    title={folderCommandTitle(
                      '휴지통으로 이동',
                      'trash',
                      !selectedCount || trash.disabled,
                    )}
                    onClick={trash.run}
                  >
                    휴지통으로 이동
                  </button>
                </>
              )}
            </div>
            {renderMenu({
              copy: { disabled: cannotTransfer, run: () => start('복사') },
              move: { disabled: cannotTransfer, run: () => start('이동') },
              trash,
              destination,
              copyShortcut,
              moveShortcut,
            })}
          </>
        )}
      />
      {transferSlot &&
        createPortal(
          <>
            {transfer && <TransferProgress {...transfer} />}
            <TransferNotice
              report={report}
              dismiss={dismissReport}
              restoreFocus={restoreFocus}
            />
          </>,
          transferSlot,
        )}
      <dialog
        className="copy-dialog"
        aria-labelledby="copy-title"
        ref={dialog}
        onCancel={(e) => {
          e.preventDefault();
          cancel();
        }}
      >
        <h2 id="copy-title">
          {request?.recursive ? '파일·폴더' : '파일'} {operation} 확인
        </h2>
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
          {moving && request?.recursive && (
            <p>전송을 마친 뒤 비어 있는 원본 폴더만 제거합니다.</p>
          )}
        </div>
        {request && (
          <>
            {(request.recursive || request.filtering) && (
              <p>
                선택 {request.selected.length}개:{' '}
                <bdi>{request.selected.join(', ')}</bdi>
                <br />
                {request.filtering
                  ? '현재 필터에 해당하는 항목만'
                  : '필터 제한 없음'}
                {request.recursive &&
                  ' · 접힌 하위 항목과 해당 범위의 빈 폴더 포함'}
              </p>
            )}
            {error ? (
              <p role="alert">{error}</p>
            ) : !plan ? (
              <p role="status">
                {request.recursive ? '항목' : '파일'} 확인 중…
              </p>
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
                        <th scope="col">
                          {request.recursive ? '항목' : '파일'}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.files.map((file, index) => {
                        const { path, target, exists, error, directory } = file;
                        const checkboxId =
                          conflict(file) && !error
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
                              ) : directory ? (
                                <small>
                                  {exists ? '기존 폴더 사용' : '새 폴더'}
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
                {implicit.length > 0 && (
                  <details>
                    <summary>자동 생성할 상위 폴더 {implicit.length}개</summary>
                    <ul>
                      {implicit.map((path) => (
                        <li key={path}>
                          <bdi>{path}</bdi>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
            <footer>
              <span aria-live="polite">
                {plan && (
                  <>
                    <span>
                      {count === 0 ? (
                        `${operation}할 ${request.recursive ? '항목' : '파일'} 없음`
                      ) : (
                        <>
                          {`${operation}할 파일 ${fileCount}개 · `}
                          {request.recursive && `폴더 ${folderCount}개 · `}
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
