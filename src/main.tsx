import {
  lazy,
  startTransition,
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
  useId,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  Check,
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  ArrowLeft,
  X,
} from 'lucide-react';
import {
  cancelComparison,
  fileName,
  fromFiles,
  fromPath,
  native,
  pick,
  read,
  resolveComparison,
  startComparison,
  textTarget,
  type ComparisonProgress,
  type TextSnapshot,
  type Source,
  type Row,
} from './files';
import CopyTools, { type Selection, type TransferCommands } from './CopyTools';
import EntryMenu, {
  copyEntryPath,
  type EntryAction,
  type MenuCommand,
} from './EntryMenu';
import RenameTools, {
  type RenameEntry,
  type RenameTarget,
} from './RenameTools';
import FolderPath from './FolderPath';
import StatusIcon, { statusLabels } from './StatusIcon';
import { FileTypeIcon, useVisibleFileTypeIcons } from './file-type-icons';
import { PrecisionQueue, viewportRows, type PrecisionView } from './precision';
import { capacity, spaceLabel } from './TransferProgress';
import ImageView from './ImageView';
import { imageType } from './image-format';
import {
  filterFolder,
  hasFilter,
  scheduleFolderFilter,
  type FilterInput,
} from './folder-filter';
import { buildTree, visibleRows, type Entry, type TreeSort } from './tree';
import { FolderProjection } from './visible-folder-rows';
import {
  defaultSettings,
  loadRecent,
  recentKey,
  remember,
  statusModes,
  type FolderSettings,
} from './recent';
import type { TextFile, TextSide } from './Text';
import './style.css';
const Text = lazy(() => import('./Text'));
type Pair = [Source | null, Source | null];
type PrecisionProgress = {
  total: number;
  running: boolean;
  startedAt?: number;
};

function pairError(a: Source, b: Source) {
  if (a.folder !== b.folder) {
    return '폴더와 파일은 함께 비교할 수 없습니다. 파일끼리 또는 폴더끼리 선택하세요.';
  }
  if (!a.folder && Boolean(imageType(a.path)) !== Boolean(imageType(b.path))) {
    return '이미지와 텍스트는 함께 비교할 수 없습니다. PNG, JPEG, WebP 정지 이미지 두 개 또는 텍스트 두 개를 선택하세요.';
  }
  return '';
}

function checkDropLimit(count: number) {
  if (count > 2) throw Error('한 번에 최대 두 항목만 놓을 수 있습니다.');
}

function opposite<T extends string>(value: T) {
  return value === 'left' ? 'right' : value === 'right' ? 'left' : value;
}
function flipRow(row: Row): Row {
  return {
    ...row,
    left: row.right,
    right: row.left,
    left_dir: row.right_dir,
    right_dir: row.left_dir,
    metadata_incomplete: row.metadata_incomplete && [
      row.metadata_incomplete[1],
      row.metadata_incomplete[0],
    ],
    status: opposite(row.status),
  };
}
function date(ms: number) {
  const d = new Date(ms);
  return (
    d.getFullYear() +
    '-' +
    [d.getMonth() + 1, d.getDate()].map(pad).join('-') +
    ' ' +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':')
  );
}
function pad(n: number) {
  return String(n).padStart(2, '0');
}

function useFilterPopup(
  open: boolean,
  trigger: RefObject<HTMLButtonElement | null>,
  popup: RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    const button = trigger.current;
    const panel = popup.current;
    if (!open || !button || !panel) return;
    const toolbar = button.closest('.folder-tools');

    function place(button: HTMLButtonElement, panel: HTMLDivElement) {
      const edge = 4;
      const anchor = button.getBoundingClientRect();
      const below = Math.max(0, window.innerHeight - anchor.bottom - 2 * edge);
      const above = Math.max(0, anchor.top - 2 * edge);
      const openAbove = panel.scrollHeight + 2 > below && above > below;
      panel.style.maxHeight = `${openAbove ? above : below}px`;
      panel.style.top = `${openAbove ? anchor.top - edge - panel.offsetHeight : anchor.bottom + edge}px`;
      panel.style.left = `${Math.max(edge, Math.min(anchor.left, window.innerWidth - panel.offsetWidth - edge))}px`;
    }

    const update = () => place(button, panel);
    update();
    toolbar?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      toolbar?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [open, trigger, popup]);
}

function StatusFilter({
  mode,
  onChange,
}: {
  mode: FolderSettings['mode'];
  onChange: (mode: FolderSettings['mode']) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const label = statusLabels[mode];
  useFilterPopup(open, trigger, menu);

  useLayoutEffect(() => {
    const items = menu.current?.querySelectorAll('button');
    if (!items) return;
    const selected = Array.from(items).find(
      (item) => item.getAttribute('aria-checked') === 'true',
    );
    (selected ?? items[0])?.focus();
  }, [open]);

  function close() {
    trigger.current?.focus();
    setOpen(false);
  }

  return (
    <div
      className="status-filter"
      onBlur={(event) => {
        if (
          event.relatedTarget === trigger.current ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setOpen(false);
        }
      }}
      onMouseDown={(event) => {
        // Keep focus in the open menu until the click is handled.
        if (open) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing)
          return;
        event.preventDefault();
        close();
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-label={`상태: ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        <StatusIcon status={mode} />
        <span>{label}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div
          className="status-menu"
          id={menuId}
          ref={menu}
          role="menu"
          aria-label="상태"
        >
          {statusModes.map((id, index) => (
            <button
              key={id}
              type="button"
              role="menuitemradio"
              aria-checked={id === mode}
              tabIndex={-1}
              onClick={() => {
                close();
                if (id !== mode) onChange(id);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')
                  return;
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                const count = statusModes.length;
                const next = (index + step + count) % count;
                menu.current?.querySelectorAll('button')[next]?.focus();
              }}
            >
              <StatusIcon status={id} />
              <span>{statusLabels[id]}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function GlobFilter({
  label,
  patterns,
  onChange,
}: {
  label: string;
  patterns: string[];
  onChange: (patterns: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const editorId = useId();
  useFilterPopup(open, trigger, popup);

  useLayoutEffect(() => {
    if (open) editor.current?.focus({ preventScroll: true });
  }, [open]);

  function close() {
    trigger.current?.focus();
    setOpen(false);
  }

  return (
    <div
      className="glob-filter"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (
          !open ||
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.repeat ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        close();
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? editorId : undefined}
        onMouseDown={(event) => {
          if (open) event.preventDefault();
        }}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
      >
        {label}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="glob-editor" id={editorId} ref={popup}>
          <small id={`${editorId}-hint`}>
            한 줄에 glob 패턴 하나씩 입력하세요.
          </small>
          <textarea
            ref={editor}
            aria-label={`${label} 패턴`}
            aria-describedby={`${editorId}-hint`}
            rows={5}
            value={patterns.join('\n')}
            onChange={(event) => onChange(event.target.value.split('\n'))}
          />
        </div>
      )}
    </div>
  );
}

function nonBlankPatterns(patterns: string[]) {
  return patterns.filter((pattern) => pattern.trim() !== '');
}

const sortColumns = { name: '이름', size: '크기', modified: '수정 일시' };

function sortLabel(side: TreeSort['side'], column: TreeSort['column']) {
  return `${side === 'left' ? '왼쪽' : '오른쪽'} ${sortColumns[column]} 정렬`;
}

function folderRowId(listId: string, path: string) {
  // Escape UTF-16 code units without normalizing the path. Keep hyphens
  // reserved for the boundaries between the row, side and metadata kind.
  const encoded = path.replace(
    /[^a-zA-Z0-9]/g,
    (unit) => `_${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${listId}-row-${encoded}`;
}

function Listing({
  roots,
  rows,
  partial,
  failedPaths,
  active,
  settings,
  swapped,
  configure: saveSettings,
  sort,
  setSort,
  show,
  busy,
  transferring,
  onTransferChange,
  onPrepareChange,
  precisionView,
  precisionProgress,
  cancelPrecision,
  refresh,
  rename,
  preparing,
  inspectEntry,
  feedback,
}: {
  roots: [string, string];
  rows: Row[];
  partial: boolean;
  failedPaths: ReadonlySet<string>;
  active: boolean;
  settings: FolderSettings;
  swapped: boolean;
  configure: (settings: FolderSettings) => void;
  sort: TreeSort | undefined;
  setSort: (change: (previous: TreeSort | undefined) => TreeSort) => void;
  show: (row: Row) => void;
  busy: boolean;
  transferring: boolean;
  onTransferChange: (active: boolean) => void;
  onPrepareChange: (active: boolean) => void;
  precisionView: RefObject<PrecisionView | null>;
  precisionProgress: PrecisionProgress;
  cancelPrecision: () => void;
  refresh: (beforeReplace: () => void, transferId?: number) => void;
  rename: RenameEntry;
  preparing: boolean;
  inspectEntry: (target: RenameTarget, action: EntryAction) => Promise<string>;
  feedback: ReactNode;
}) {
  const list = useRef<HTMLElement>(null);
  const [transferSlot, setTransferSlot] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!active || !element || !transferSlot) return;
    let height = element.clientHeight;
    let slotHeight = transferSlot.offsetHeight;
    const observer = new ResizeObserver(() => {
      const nextHeight = element.clientHeight;
      const nextSlotHeight = transferSlot.offsetHeight;
      // Keep the last row visible if the user was already at the end.
      if (
        nextSlotHeight > slotHeight &&
        nextHeight < height &&
        element.scrollTop > 0 &&
        element.scrollHeight - element.scrollTop <= height + 1
      ) {
        element.scrollTop = element.scrollHeight;
      }
      height = nextHeight;
      slotHeight = nextSlotHeight;
    });
    observer.observe(element);
    observer.observe(transferSlot);
    return () => observer.disconnect();
  }, [active, transferSlot]);
  const anchor = useRef<string | null>(null);
  const [selection, setSelection] = useState<Selection>({
    side: 'left',
    paths: new Set(),
  });
  function sourceFolder(row: Row, side: Selection['side']) {
    return side === 'left' ? row.left_dir : row.right_dir;
  }
  function canSelect(row: Row, side: Selection['side']) {
    return (
      sourceFolder(row, side) ||
      Boolean(row[side] && !row.left_dir && !row.right_dir && !row.error)
    );
  }
  useEffect(() => {
    if (!selection.paths.size) anchor.current = null;
  }, [selection]);
  useEffect(() => {
    setSelection((prev) => {
      const paths = new Set(
        rows
          .filter((r) => prev.paths.has(r.path) && canSelect(r, prev.side))
          .map((r) => r.path),
      );
      return paths.size === prev.paths.size ? prev : { ...prev, paths };
    });
  }, [rows]);
  const [leftRoot, rightRoot] = roots;
  const [spaceRevision, setSpaceRevision] = useState(0);
  const [space, setSpace] = useState<[number | null, number | null]>([
    null,
    null,
  ]);
  useEffect(() => {
    if (!native) return;
    let current = true;
    for (const [index, path] of [leftRoot, rightRoot].entries()) {
      const update = (bytes: number | null) => {
        if (!current) return;
        setSpace((previous) => {
          const next: typeof previous = [...previous];
          next[index] = bytes;
          return next;
        });
      };
      void invoke<number>('available_space', { path }).then(update, () =>
        update(null),
      );
    }
    return () => {
      current = false;
    };
  }, [leftRoot, rightRoot, spaceRevision]);

  const listId = useId();
  const collapse = useRef<{ timer?: number } | undefined>(undefined);
  function cancelCollapse() {
    window.clearTimeout(collapse.current?.timer);
    collapse.current = undefined;
  }
  useLayoutEffect(() => cancelCollapse, [active, swapped, busy, selection]);

  function choose(
    row: Row,
    side: Selection['side'],
    action: 'single' | 'toggle' | 'range',
  ) {
    cancelCollapse();
    if (busy || filterPending) return;
    select(row.path);
    const sameSide = selection.side === side;
    if (action === 'range' && sameSide && anchor.current) {
      const files = visibleFiles(side);
      const start = files.findIndex((item) => item.path === anchor.current);
      const end = files.findIndex((item) => item.path === row.path);
      if (start >= 0 && end >= 0) {
        setSelection({
          side,
          paths: new Set(
            files
              .slice(Math.min(start, end), Math.max(start, end) + 1)
              .map((item) => item.path),
          ),
        });
        return;
      }
    }
    anchor.current = row.path;
    if (action === 'toggle' && sameSide) {
      const paths = new Set(selection.paths);
      if (paths.has(row.path)) paths.delete(row.path);
      else paths.add(row.path);
      if (!paths.size) anchor.current = null;
      setSelection({ side, paths });
      return;
    }
    // Wait for the second click before narrowing an existing multi-selection.
    if (
      action === 'single' &&
      sameSide &&
      selection.paths.size > 1 &&
      selection.paths.has(row.path)
    ) {
      const pending: { timer?: number } = {};
      collapse.current = pending;
      void invoke<number>('double_click_interval_ms')
        .catch(() => 500)
        .then((interval) => {
          // The second click or a focus change can arrive before the IPC response.
          if (collapse.current !== pending) return;
          pending.timer = window.setTimeout(() => {
            collapse.current = undefined;
            setSelection({ side, paths: new Set([row.path]) });
          }, interval);
        });
      return;
    }
    setSelection({ side, paths: new Set([row.path]) });
  }
  const scroll = useRef({ top: 0, left: 0 });
  const detailTrigger = useRef<HTMLElement | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const restoreRefreshPosition = useRef<(() => void) | null>(null);

  const capturePosition = useCallback(
    (refinement: boolean, transferId?: number) => {
      const element = list.current;
      if (!element?.clientHeight) return;
      // Capture the latest position, including any navigation during a scan.
      const position = { top: element.scrollTop, left: element.scrollLeft };
      const anchors = refinement
        ? viewportRows(element).map((row) => ({
            row,
            top: row.getBoundingClientRect().top,
          }))
        : [];
      const focused = document.activeElement;
      const controls = focused?.closest('.row-controls');
      const selector = '[data-row-path]';
      const trigger =
        controls?.parentElement === element
          ? controls.querySelector<HTMLElement>(selector)
          : null;
      const path = trigger?.dataset.rowPath;
      const source =
        focused instanceof HTMLElement ? focused.dataset.source : undefined;
      const index =
        controls?.parentElement === element
          ? Array.prototype.indexOf.call(element.children, controls) - 1
          : -1;

      restoreRefreshPosition.current = () => {
        const anchor = anchors.find(({ row }) => row.isConnected);
        if (anchor) {
          element.scrollTo({
            top:
              element.scrollTop +
              anchor.row.getBoundingClientRect().top -
              anchor.top,
            left: position.left,
          });
        } else {
          element.scrollTo(position);
        }
        if (path === undefined) return;
        if (refinement && document.activeElement !== document.body) return;
        const displayed = Array.from(
          element.querySelectorAll<HTMLElement>(selector),
        );
        const match = displayed.find(
          (button) => button.dataset.rowPath === path,
        );
        const row = match ?? displayed[Math.min(index, displayed.length - 1)];
        const cell = source
          ? match?.querySelector<HTMLElement>(`[data-source="${source}"]`)
          : null;
        (cell ?? row ?? refreshButton.current ?? element).focus({
          preventScroll: true,
        });
        if (!refinement && (transferId === undefined || !match))
          row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };
    },
    [],
  );

  useLayoutEffect(() => {
    precisionView.current = active
      ? {
          priority: () =>
            list.current
              ? viewportRows(list.current).map((row) => row.dataset.rowPath!)
              : [],
          beforeBatch: () => capturePosition(true),
        }
      : null;
    return () => {
      precisionView.current = null;
    };
  }, [active, capturePosition, precisionView]);

  const requestRefresh = useCallback(
    (transferId?: number) => {
      if (busy || (transferring && transferId === undefined)) return;
      setSpaceRevision((value) => value + 1);
      refresh(() => capturePosition(false, transferId), transferId);
    },
    [busy, capturePosition, refresh, transferring],
  );

  useEffect(() => {
    if (!active || !native) return;
    const mac = navigator.platform.startsWith('Mac');
    function handleRefresh(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      const r = event.key.toLowerCase() === 'r';
      const reload = mac
        ? event.metaKey && !event.ctrlKey && r
        : !event.metaKey && (event.ctrlKey ? r : event.key === 'F5');
      if (!reload) return;
      event.preventDefault();
      if (
        !event.repeat &&
        !event.isComposing &&
        !document.querySelector('.copy-dialog[open]')
      )
        requestRefresh();
    }
    window.addEventListener('keydown', handleRefresh);
    return () => window.removeEventListener('keydown', handleRefresh);
  }, [active, refresh, requestRefresh]);
  useLayoutEffect(() => {
    if (!active) return;
    const trigger = detailTrigger.current;
    if (trigger) {
      (trigger.isConnected
        ? trigger
        : (selectedRow.current ?? refreshButton.current ?? list.current)
      )?.focus({ preventScroll: true });
    }
    detailTrigger.current = null;
    list.current?.scrollTo(scroll.current);
  }, [active]);
  function openRow(row: Row, trigger: HTMLElement) {
    cancelCollapse();
    if (filterPending || busy || transferring) return;
    detailTrigger.current = trigger;
    if (list.current) {
      scroll.current = {
        top: list.current.scrollTop,
        left: list.current.scrollLeft,
      };
    }
    show(row);
  }
  // Store the filter in input order so a swap does not reset the tree.
  const { mode: filterMode, include, exclude, lastFile } = settings;
  const mode = swapped ? opposite(filterMode) : filterMode;
  function configureMode(next: FolderSettings['mode']) {
    saveSettings({ ...settings, mode: swapped ? opposite(next) : next });
  }
  const [selected, select] = useState(lastFile);
  const sortDirection = sort?.descending ? '내림차순' : '오름차순';
  const tree = useMemo(() => {
    const inputSort =
      sort && swapped ? { ...sort, side: opposite(sort.side) } : sort;
    return buildTree(rows, inputSort, failedPaths, partial);
  }, [rows, sort, swapped, failedPaths, partial]);
  const selectedRow = useRef<HTMLElement>(null);
  useEffect(() => {
    selectedRow.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const criteria = useMemo(
    () => ({
      mode: filterMode,
      include: nonBlankPatterns(include),
      exclude: nonBlankPatterns(exclude),
    }),
    [filterMode, include, exclude],
  );
  const filtering = hasFilter(criteria);
  const empty = useMemo(() => {
    const paths = { left: new Set<string>(), right: new Set<string>() };
    if (partial) return paths;
    for (const node of visibleRows(tree, () => true)) {
      if (!node.folder || node.error) continue;
      for (const side of ['left', 'right'] as const) {
        if (
          sourceFolder(node, side) &&
          !node.children.some(
            (child) => child.error || child[side] || sourceFolder(child, side),
          )
        ) {
          paths[side].add(node.path);
        }
      }
    }
    return paths;
  }, [tree, partial]);
  const filterInput = useMemo(
    () => ({ criteria, tree, empty, partial }),
    [criteria, tree, empty, partial],
  );
  const [initialCriteria] = useState(criteria);
  const [completion, setCompletion] = useState<{
    input: FilterInput;
    result: Entry[] | null;
  }>();
  const filterPending =
    (completion?.input.criteria ?? initialCriteria) !== criteria;
  const displayed = useRef<Entry[] | null>(null);
  const filtered = useMemo(() => {
    if (filterPending) return displayed.current;
    // A later scan, sort or verdict must never display an older result.
    if (completion?.input === filterInput) return completion.result;
    return filterFolder(filterInput);
  }, [filterPending, completion, filterInput]);

  useLayoutEffect(() => {
    if (!filterPending) return;
    return scheduleFolderFilter(filterInput, (result) => {
      if (!restoreRefreshPosition.current) capturePosition(true);
      startTransition(() => setCompletion({ input: filterInput, result }));
    });
  }, [filterPending, filterInput, capturePosition]);

  useLayoutEffect(() => {
    if (filterPending) return;
    displayed.current = filtered;
    const restore = restoreRefreshPosition.current;
    restoreRefreshPosition.current = null;
    restore?.();
  }, [rows, filtered, filterPending]);
  const { targets, recursive, selectedBytes } = useMemo(() => {
    const { side, paths } = selection;
    const eligible = new Set<string>();
    function visit(group: Entry[], inherited: boolean): boolean {
      let any = false;
      for (const node of group) {
        const selected = inherited || paths.has(node.path);
        const children = visit(node.children, selected);
        const add =
          selected &&
          canSelect(node, side) &&
          (!node.folder ||
            children ||
            empty[side].has(node.path) ||
            node.error);
        if (add) eligible.add(node.path);
        if (add || children) any = true;
      }
      return any;
    }
    if (paths.size) visit(filtered ?? [], false);
    // Keep explicit selection order for existing file-only batches.
    const targets = [...paths].filter((path) => eligible.delete(path));
    targets.push(...eligible);
    let selectedBytes = 0;
    let recursive = false;
    for (const row of rows) {
      if (paths.has(row.path) && sourceFolder(row, side)) recursive = true;
      if (paths.has(row.path) || eligible.has(row.path))
        selectedBytes += row[side]?.size ?? 0;
    }
    return { targets, recursive, selectedBytes };
  }, [empty, filtered, rows, selection]);
  const [projection, setProjection] = useState(() => {
    const parents = new Set<string>();
    if (
      lastFile &&
      (partial ||
        rows.some(
          (row) => row.path === lastFile && !row.left_dir && !row.right_dir,
        ))
    ) {
      for (
        let i = lastFile.indexOf('/');
        i !== -1;
        i = lastFile.indexOf('/', i + 1)
      ) {
        parents.add(lastFile.slice(0, i));
      }
    }
    return new FolderProjection(filtered, parents);
  });
  // Rebase on the displayed result during render, not in a delayed effect.
  // A filter publication replaces the tree, never the user's open paths.
  const currentProjection = projection.withTree(filtered);
  if (currentProjection !== projection) setProjection(currentProjection);
  const { visible } = currentProjection;
  function toggle(path: string) {
    setProjection((previous) => previous.toggle(path));
  }
  function visibleFiles(side: Selection['side'], includeFolders = true) {
    return visible.filter(
      (item) => canSelect(item, side) && (includeFolders || !item.folder),
    );
  }
  function selectVisibleFiles(event: ReactKeyboardEvent<HTMLElement>) {
    if (
      !native ||
      !active ||
      busy ||
      filterPending ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.shiftKey ||
      event.key.toLowerCase() !== 'a'
    )
      return;
    const mac = navigator.platform.startsWith('Mac');
    if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)
      return;

    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !event.currentTarget.contains(target) ||
      target.isContentEditable ||
      target.closest('input, textarea, select, [role="textbox"]') ||
      document.querySelector('dialog[open]')
    )
      return;

    const side = selection.paths.size ? selection.side : target.dataset.source;
    if (side !== 'left' && side !== 'right') return;
    event.preventDefault();
    if (event.repeat) return;

    cancelCollapse();
    const paths = new Set(visibleFiles(side, false).map((item) => item.path));
    if (anchor.current !== null && !paths.has(anchor.current))
      anchor.current = null;
    setSelection({ side, paths });
  }
  function restoreListFocus() {
    const cell = selectedRow.current?.querySelector<HTMLElement>(
      `[data-source="${selection.side}"]`,
    );
    (cell ?? selectedRow.current ?? refreshButton.current)?.focus({
      preventScroll: true,
    });
  }
  const [menu, setMenu] = useState<{
    target: RenameTarget;
    trigger: HTMLElement;
    position: { x: number; y: number };
    swapped: boolean;
  }>();
  const [entryNotice, setEntryNotice] = useState<{
    text: string;
    error?: true;
  }>();
  const entryRequest = useRef(0);
  const commandsBlocked =
    !active || busy || preparing || transferring || filterPending;
  function menuEligible(row: Row, side: Selection['side']) {
    return native && !partial && !row.error && canSelect(row, side);
  }
  const contextRow =
    menu &&
    !commandsBlocked &&
    menu.swapped === swapped &&
    selection.side === menu.target.side &&
    selection.paths.has(menu.target.path)
      ? visible.find(
          (row) =>
            row.path === menu.target.path &&
            menuEligible(row, menu.target.side),
        )
      : undefined;

  function dismissMenu() {
    setMenu(undefined);
    if (!active) return;
    if (menu?.trigger.isConnected) menu.trigger.focus({ preventScroll: true });
    else restoreListFocus();
  }
  useLayoutEffect(() => {
    if (menu && !contextRow) dismissMenu();
  }, [menu, contextRow]);

  function openMenu(
    row: Row,
    side: Selection['side'],
    trigger: HTMLElement,
    position: { x: number; y: number },
  ) {
    if (
      commandsBlocked ||
      !menuEligible(row, side) ||
      document.querySelector('dialog[open]')
    )
      return;
    cancelCollapse();
    trigger.focus({ preventScroll: true });
    select(row.path);
    if (selection.side !== side || !selection.paths.has(row.path)) {
      anchor.current = row.path;
      setSelection({ side, paths: new Set([row.path]) });
    }
    setMenu({ target: { side, path: row.path }, trigger, position, swapped });
  }

  async function runEntryAction(target: RenameTarget, action: EntryAction) {
    const current = ++entryRequest.current;
    const label = {
      open: '기본 프로그램으로 열기',
      reveal: '파일 관리자에서 보기',
      path: '경로 복사',
    }[action];
    setEntryNotice(undefined);
    try {
      const request = inspectEntry(target, action);
      if (action === 'path') await copyEntryPath(request);
      else await request;
      if (current === entryRequest.current)
        setEntryNotice({
          text:
            action === 'path'
              ? '경로를 복사했습니다.'
              : `${label} 요청을 운영체제에 전달했습니다.`,
        });
    } catch (reason) {
      if (current === entryRequest.current)
        setEntryNotice({
          text: `${label} 실패: ${String(reason)}`,
          error: true,
        });
    }
  }

  function renderEntryMenu(rename: MenuCommand, commands: TransferCommands) {
    if (!menu || !contextRow) return null;
    const { target, position } = menu;
    const mac = navigator.platform.startsWith('Mac');
    const windows = navigator.platform.startsWith('Win');
    const items: { label: string; run: () => void }[] = [];
    function add(label: string, command: MenuCommand) {
      if (!command.disabled) items.push({ label, run: command.run });
    }
    add(`${commands.destination}으로 복사`, commands.copy);
    add(`${commands.destination}으로 이동`, commands.move);
    add('이름 변경', rename);
    if (mac || windows) add('휴지통으로 이동', commands.trash);
    if (selection.paths.size === 1) {
      if (mac || windows) {
        if (!sourceFolder(contextRow, target.side))
          items.push({
            label: '기본 프로그램으로 열기',
            run: () => void runEntryAction(target, 'open'),
          });
        items.push({
          label: mac ? 'Finder에서 보기' : '탐색기에서 보기',
          run: () => void runEntryAction(target, 'reveal'),
        });
      }
      items.push({
        label: '경로 복사',
        run: () => void runEntryAction(target, 'path'),
      });
    }
    if (!items.length) return null;
    const side = (target.side === 'left') !== swapped ? '왼쪽' : '오른쪽';
    return (
      <EntryMenu
        label={`${side} 항목 작업: ${selection.paths.size}개 선택`}
        position={position}
        items={items}
        close={dismissMenu}
      />
    );
  }
  const renameRow =
    selection.paths.size === 1
      ? visible.find((row) => selection.paths.has(row.path))
      : undefined;
  const renameTarget =
    renameRow && !renameRow.error && canSelect(renameRow, selection.side)
      ? { path: renameRow.path, side: selection.side }
      : undefined;

  function selectRenamed(target: RenameTarget, path: string) {
    const element = list.current;
    if (element) {
      const position = { top: element.scrollTop, left: element.scrollLeft };
      restoreRefreshPosition.current = () => {
        element.scrollTo(position);
        const row = Array.from(
          element.querySelectorAll<HTMLElement>('[data-row-path]'),
        ).find((row) => row.dataset.rowPath === path);
        const cell = row?.querySelector<HTMLElement>(
          `[data-source="${target.side}"]`,
        );
        (cell ?? row ?? refreshButton.current ?? element).focus({
          preventScroll: true,
        });
      };
    }
    setProjection((previous) => previous.copyExpansion(target.path, path));
    anchor.current = path;
    select(path);
    setSelection({ side: target.side, paths: new Set([path]) });
  }
  const { remaining, errors, differences } = useMemo(() => {
    let remaining = 0;
    let errors = 0;
    let differences = 0;
    for (const { status } of rows) {
      if (status === 'pending') remaining++;
      else if (status === 'error') errors++;
      else if (status !== 'same') differences++;
    }
    return { remaining, errors, differences };
  }, [rows]);
  const { startedAt } = precisionProgress;
  const [elapsed, setElapsed] = useState<{
    startedAt: number;
    seconds: number;
  }>();
  useLayoutEffect(() => {
    if (
      startedAt === undefined ||
      remaining ||
      elapsed?.startedAt === startedAt
    )
      return;
    setElapsed({ startedAt, seconds: (performance.now() - startedAt) / 1000 });
  }, [startedAt, remaining, elapsed]);
  const outcome = errors
    ? `비교 오류 · ${errors}개 경로`
    : !rows.length
      ? '두 폴더에 비교할 항목이 없습니다.'
      : `차이 ${differences}개 · ${(elapsed?.seconds ?? 0).toFixed(1)}초 소요`;
  const precisionLabel = !remaining
    ? errors
      ? outcome
      : `정밀 비교 완료 · ${outcome}`
    : busy || transferring
      ? '정밀 비교 대기'
      : precisionProgress.running
        ? '정밀 비교 중'
        : '정밀 비교 중단';
  const toolbar = (
    <>
      <div
        className="tools folder-tools"
        role="region"
        aria-label="폴더 비교 도구"
        tabIndex={0}
      >
        <div className="folder-filters">
          <StatusFilter mode={mode} onChange={configureMode} />
          <GlobFilter
            label="Include"
            patterns={include}
            onChange={(include) => saveSettings({ ...settings, include })}
          />
          <GlobFilter
            label="Exclude"
            patterns={exclude}
            onChange={(exclude) => saveSettings({ ...settings, exclude })}
          />
        </div>
        {native && (
          <RenameTools
            target={renameTarget}
            disabled={commandsBlocked}
            rename={rename}
            onPrepareChange={onPrepareChange}
            restoreFocus={restoreListFocus}
            selectRenamed={selectRenamed}
            renderTrigger={(renameCommand) => (
              <CopyTools
                selection={selection}
                rowCount={rows.length}
                renameCommand={renameCommand}
                targets={targets}
                recursive={recursive}
                filtering={filtering}
                roots={roots}
                swapped={swapped}
                busy={busy}
                disabled={commandsBlocked}
                clear={() => {
                  anchor.current = null;
                  setSelection({ ...selection, paths: new Set() });
                }}
                restoreFocus={restoreListFocus}
                transferSlot={transferSlot}
                onTransferChange={onTransferChange}
                onPrepareChange={onPrepareChange}
                refresh={requestRefresh}
                renderMenu={(commands) =>
                  renderEntryMenu(renameCommand, commands)
                }
              />
            )}
          />
        )}
        <span className="spacer" />
        {native && (
          <button
            type="button"
            ref={refreshButton}
            aria-disabled={busy || transferring}
            onClick={() => requestRefresh()}
          >
            새로 고침
          </button>
        )}
        <span className="folder-count">
          {visible.length} / {rows.length}개{partial && ' (준비된 목록)'}
        </span>
      </div>
    </>
  );
  // Keep the committed row elements while the toolbar accepts a new filter.
  const rowActions = useRef({ choose, openRow, openMenu });
  useLayoutEffect(() => {
    rowActions.current = { choose, openRow, openMenu };
  });
  const listContent = useMemo(
    () => (
      <>
        <div className="row heading">
          {(['left', 'right'] as const).map((side) => (
            <div key={side} className={side}>
              {(['name', 'size', 'modified'] as const).map((column) => {
                const current = sort?.side === side && sort.column === column;
                const label = sortLabel(side, column);
                return (
                  <button
                    key={column}
                    type="button"
                    aria-label={current ? `${label}, ${sortDirection}` : label}
                    onClick={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      setSort((prev) => ({
                        side,
                        column,
                        descending:
                          prev?.side === side &&
                          prev.column === column &&
                          !prev.descending,
                      }));
                    }}
                  >
                    {sortColumns[column]}
                    {current && (
                      <span aria-hidden="true">
                        {sort.descending ? '↓' : '↑'}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          <span className="sort-announcement" role="status">
            {sort && `${sortLabel(sort.side, sort.column)}, ${sortDirection}`}
          </span>
        </div>
        {!filtered ? (
          <p role="alert">잘못된 glob 패턴입니다.</p>
        ) : !filtered.length ? (
          <p>
            {partial
              ? '준비된 항목 중 필터와 일치하는 파일을 기다리는 중입니다.'
              : '표시할 파일이 없습니다.'}
          </p>
        ) : (
          visible.map((r, _index, opened) => {
            const rowId = folderRowId(listId, r.path);
            const selectable =
              native && (canSelect(r, 'left') || canSelect(r, 'right'));
            const RowTag = selectable ? 'div' : 'button';
            const expandable = r.children.length > 0;
            const Arrow = opened ? ChevronDown : ChevronRight;
            const Icon = opened ? FolderOpen : Folder;
            const status = swapped ? opposite(r.status) : r.status;
            const pendingId = r.waiting ? `${rowId}-pending` : undefined;
            const pendingLabel = r.folder
              ? `하위 정밀 비교 대기 ${r.waiting}개`
              : '정밀 비교 대기';
            const statusId = `${rowId}-status`;
            const statusLabel =
              partial && r.folder
                ? '폴더 상태 집계 대기'
                : status === 'pending'
                  ? (!r.waiting && r.error) || pendingLabel
                  : `${r.error || statusLabels[status]}${r.waiting ? ` · ${pendingLabel}` : ''}`;
            return (
              <div className="row-controls" key={r.path}>
                <RowTag
                  id={rowId}
                  role={selectable ? 'group' : undefined}
                  aria-label={selectable ? r.path : undefined}
                  aria-describedby={selectable ? pendingId : statusId}
                  tabIndex={selectable ? -1 : undefined}
                  data-current={selected === r.path || undefined}
                  className={'row ' + status + (r.folder ? ' directory' : '')}
                  data-row-path={r.path}
                  title={r.error || r.path}
                  aria-expanded={expandable ? opened : undefined}
                  ref={
                    selected === r.path
                      ? (el: HTMLElement | null) => {
                          selectedRow.current = el;
                        }
                      : undefined
                  }
                  aria-pressed={selectable ? undefined : selected === r.path}
                  onClick={(e) => {
                    e.currentTarget.focus({ preventScroll: true });
                    select(r.path);
                    if (expandable && e.detail < 2) toggle(r.path);
                    if (!expandable && r.folder && r.error)
                      rowActions.current.openRow(r, e.currentTarget);
                  }}
                  onDoubleClick={(e) => {
                    const cell = (e.target as Element).closest<HTMLElement>(
                      '[data-source]',
                    );
                    if (!r.folder)
                      rowActions.current.openRow(r, cell ?? e.currentTarget);
                    else if (expandable && cell) {
                      cancelCollapse();
                      toggle(r.path);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !r.folder) {
                      e.preventDefault();
                      select(r.path);
                      rowActions.current.openRow(r, e.target as HTMLElement);
                    }
                    if (
                      expandable &&
                      (e.key === 'ArrowRight' ||
                        e.key === 'ArrowLeft' ||
                        (selectable && e.key === 'Enter'))
                    ) {
                      e.preventDefault();
                      cancelCollapse();
                      if (
                        e.key === 'Enter' ||
                        opened !== (e.key === 'ArrowRight')
                      )
                        toggle(r.path);
                    }
                  }}
                >
                  {(['left', 'right'] as const).map((side) => {
                    const inputSide = swapped ? opposite(side) : side;
                    const f = r[inputSide];
                    const dir = sourceFolder(r, inputSide);
                    const canPick = selectable && canSelect(r, inputSide);
                    const metadataId = `${rowId}-${side}`;
                    const bytes = dir
                      ? (r.folderBytes?.[inputSide] ?? null)
                      : f?.size;
                    const describedBy = [
                      canPick && bytes !== undefined
                        ? `${metadataId}-size`
                        : '',
                      canPick && f ? `${metadataId}-modified` : '',
                      pendingId,
                    ]
                      .filter(Boolean)
                      .join(' ');
                    const Cell = canPick ? 'button' : 'div';
                    const picked =
                      canPick &&
                      selection.side === inputSide &&
                      selection.paths.has(r.path);
                    return (
                      <Cell
                        className={side}
                        key={side}
                        data-picked={picked || undefined}
                        data-source={canPick ? inputSide : undefined}
                        aria-pressed={canPick ? picked : undefined}
                        aria-label={
                          canPick
                            ? `${side === 'left' ? '왼쪽' : '오른쪽'} ${partial ? '항목' : '전송 선택'}: ${r.path}`
                            : undefined
                        }
                        aria-describedby={describedBy || undefined}
                        aria-disabled={canPick && !partial ? busy : undefined}
                        aria-haspopup={
                          menuEligible(r, inputSide) ? 'menu' : undefined
                        }
                        onContextMenu={
                          native
                            ? (event) => {
                                event.preventDefault();
                                const trigger = event.currentTarget;
                                const rect = trigger.getBoundingClientRect();
                                const position =
                                  event.clientX === 0 && event.clientY === 0
                                    ? { x: rect.left, y: rect.bottom }
                                    : { x: event.clientX, y: event.clientY };
                                rowActions.current.openMenu(
                                  r,
                                  inputSide,
                                  trigger,
                                  position,
                                );
                              }
                            : undefined
                        }
                        onKeyDown={
                          canPick
                            ? (event) => {
                                if (
                                  event.key !== 'ContextMenu' &&
                                  !(event.shiftKey && event.key === 'F10')
                                )
                                  return;
                                event.preventDefault();
                                event.stopPropagation();
                                if (
                                  event.repeat ||
                                  event.nativeEvent.isComposing
                                )
                                  return;
                                const trigger = event.currentTarget;
                                const rect = trigger.getBoundingClientRect();
                                rowActions.current.openMenu(
                                  r,
                                  inputSide,
                                  trigger,
                                  { x: rect.left, y: rect.bottom },
                                );
                              }
                            : undefined
                        }
                        onMouseDown={
                          canPick
                            ? (e) => {
                                // Keep focus on the button during a second click in WebKit.
                                if (e.button === 0 && e.detail > 1) {
                                  e.preventDefault();
                                  cancelCollapse();
                                }
                              }
                            : undefined
                        }
                        onClick={
                          canPick
                            ? (e) => {
                                e.stopPropagation();
                                e.currentTarget.focus({ preventScroll: true });
                                if (partial) {
                                  select(r.path);
                                  return;
                                }
                                if (e.detail > 1) {
                                  cancelCollapse();
                                  return;
                                }
                                const toggle = navigator.platform.startsWith(
                                  'Mac',
                                )
                                  ? e.metaKey
                                  : e.ctrlKey;
                                rowActions.current.choose(
                                  r,
                                  inputSide,
                                  e.shiftKey
                                    ? 'range'
                                    : toggle || e.detail === 0
                                      ? 'toggle'
                                      : 'single',
                                );
                              }
                            : undefined
                        }
                        onBlur={
                          canPick
                            ? () => {
                                if (collapse.current !== undefined) {
                                  cancelCollapse();
                                  setSelection({
                                    side: inputSide,
                                    paths: new Set([r.path]),
                                  });
                                }
                              }
                            : undefined
                        }
                      >
                        {(dir ||
                          f ||
                          (r.error &&
                            !r.left &&
                            !r.right &&
                            !r.folder &&
                            side === 'left')) && (
                          <span
                            className="entry"
                            style={{ paddingLeft: r.depth * 18 }}
                          >
                            {dir && expandable ? (
                              <Arrow
                                size={15}
                                aria-hidden="true"
                                data-folder-toggle
                                onClick={
                                  canPick
                                    ? (e) => {
                                        e.stopPropagation();
                                        cancelCollapse();
                                        if (e.detail < 2) toggle(r.path);
                                      }
                                    : undefined
                                }
                                onDoubleClick={
                                  canPick
                                    ? (e) => e.stopPropagation()
                                    : undefined
                                }
                              />
                            ) : picked ? (
                              <Check size={15} aria-hidden="true" />
                            ) : (
                              <i />
                            )}
                            {dir ? (
                              <Icon size={16} />
                            ) : (
                              <FileTypeIcon name={f ? r.name : ''} />
                            )}
                            <span>{r.name}</span>
                          </span>
                        )}
                        {bytes !== undefined && (
                          <span id={`${metadataId}-size`}>
                            {bytes === null ? (
                              <abbr
                                title={
                                  partial
                                    ? '폴더 크기 집계 대기'
                                    : '폴더 크기 확인 불가'
                                }
                              >
                                —
                              </abbr>
                            ) : (
                              capacity(bytes)
                            )}
                          </span>
                        )}
                        {f && (
                          <span id={`${metadataId}-modified`}>
                            {date(f.modified)}
                          </span>
                        )}
                      </Cell>
                    );
                  })}
                  <span
                    id={statusId}
                    className="comparison-status"
                    role="img"
                    aria-label={statusLabel}
                    title={statusLabel}
                  >
                    <StatusIcon status={status} />
                  </span>
                  {pendingId && (
                    <span className="sort-announcement" id={pendingId}>
                      {pendingLabel}
                    </span>
                  )}
                </RowTag>
              </div>
            );
          })
        )}
      </>
    ),
    [
      busy,
      filtered,
      listId,
      partial,
      selected,
      selection,
      setSort,
      sort,
      sortDirection,
      swapped,
      visible,
    ],
  );
  useVisibleFileTypeIcons(list, active, listContent);
  return (
    <>
      {toolbar}
      <section
        className="list"
        ref={list}
        tabIndex={-1}
        aria-busy={filterPending}
        onKeyDown={selectVisibleFiles}
      >
        {listContent}
      </section>
      <footer className="folder-capacity" aria-label="폴더 용량">
        {(['왼쪽', '오른쪽'] as const).map((label, index) => {
          const bytes = space[swapped ? 1 - index : index];
          return (
            <div key={label}>
              <strong>{label}</strong> <span>{spaceLabel(bytes)}</span>
            </div>
          );
        })}
        <span role="status">
          선택 {selection.paths.size}개 · {capacity(selectedBytes)}
        </span>
      </footer>
      <div className="folder-status">
        {feedback}
        {entryNotice && (
          <p role={entryNotice.error ? 'alert' : 'status'}>
            {entryNotice.text}
          </p>
        )}
        {partial ? null : precisionProgress.total > 0 ? (
          <div className="precision-progress">
            <span role="status">
              {precisionLabel}
              {remaining > 0 &&
                ` · ${precisionProgress.total - remaining} / ${precisionProgress.total} · 남은 ${remaining}개`}
            </span>
            <progress
              aria-label="정밀 비교 진행률"
              max={precisionProgress.total}
              value={precisionProgress.total - remaining}
            />
            <button
              type="button"
              aria-disabled={!remaining || busy || transferring}
              onClick={() => {
                if (!remaining || busy || transferring) return;
                if (precisionProgress.running) cancelPrecision();
                else requestRefresh();
              }}
            >
              {remaining && !precisionProgress.running
                ? '정밀 비교 다시 시작'
                : '정밀 비교 취소'}
            </button>
          </div>
        ) : (
          <p role="status">
            {!remaining && rows.length && !errors ? '비교 완료 · ' : ''}
            {outcome}
          </p>
        )}
      </div>
      {native && <div className="transfer-slot" ref={setTransferSlot} />}
    </>
  );
}

function App() {
  const [{ pair, initialSettings, installed }, setInput] = useState<{
    pair: Pair;
    initialSettings: FolderSettings;
    installed?: true;
  }>({ pair: [null, null], initialSettings: defaultSettings });
  const [settings, configure] = useState(defaultSettings);
  const [sort, setSort] = useState<TreeSort>();
  const [listingRevision, setListingRevision] = useState(0);
  const unifiedPicker = native && /^(Mac|Win)/.test(navigator.platform);
  const selecting = useRef(false);
  const selectionRevision = useRef(0);
  const [picker, setPicker] = useState(-1);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const [initialRecent] = useState(loadRecent);
  const [recent, setRecent] = useState(initialRecent.items);
  const [recentWarning, setRecentWarning] = useState(initialRecent.warning);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failedPaths, setFailedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [text, setText] = useState<[TextFile, TextFile] | null>(null);
  const [image, setImage] = useState<Pair | null>(null);
  const [swapped, setSwapped] = useState(false);
  const detail = !!(text || image);
  const [key, setKey] = useState('');
  const [error, fail] = useState('');
  const [pending, setPending] = useState<'compare' | 'refresh' | null>(null);
  const [initialProgress, setInitialProgress] = useState<
    ComparisonProgress | 'cancelled' | null
  >(null);
  const [partialRows, setPartialRows] = useState<Row[] | null>(null);
  const listingRows = rows ?? partialRows;
  const initialWork = useRef<AbortController | null>(null);
  const initialRegistration = useRef<Promise<void> | null>(null);
  const stopInitialScan = useCallback(() => {
    initialWork.current?.abort();
    initialWork.current = null;
    setPartialRows(null);
  }, []);
  const busy = pending !== null;
  const [transferring, setTransferring] = useState(false);
  const [savingText, setSavingText] = useState(false);
  const saveLock = useRef(false);
  const dirtyText = useRef(false);
  const leaveDialog = useRef<HTMLDialogElement>(null);
  const leaveAction = useRef<(() => void) | null>(null);
  const reportDirty = useCallback((dirty: boolean) => {
    dirtyText.current = dirty;
  }, []);
  const [preparing, setPreparing] = useState(false);
  const [pathChanging, setPathChanging] = useState(false);
  const transferLock = useRef(false);
  const prepareLock = useRef(false);
  const patchLock = useRef<number | null>(null);
  const pathLock = useRef(false);
  // File mutation workflows hold this gate through preparation and reconciliation.
  const mutationLocked = () =>
    prepareLock.current || transferLock.current || patchLock.current !== null;
  const precision = useRef<PrecisionQueue | null>(null);
  const precisionView = useRef<PrecisionView | null>(null);
  const [precisionProgress, setPrecisionProgress] = useState<PrecisionProgress>(
    {
      total: 0,
      running: false,
    },
  );
  const stopPrecision = useCallback(() => {
    precision.current?.close();
    precision.current = null;
    setPrecisionProgress((previous) =>
      previous.running ? { ...previous, running: false } : previous,
    );
  }, []);
  function updatePrecisionGate() {
    precision.current?.pause(
      mutationLocked() || saveLock.current || pathLock.current,
    );
  }
  function onTransferChange(active: boolean) {
    transferLock.current = active;
    updatePrecisionGate();
    setTransferring(active);
  }
  function onPrepareChange(active: boolean) {
    prepareLock.current = active;
    updatePrecisionGate();
    setPreparing(active);
  }
  useLayoutEffect(() => {
    precision.current?.schedule();
  }, [rows]);
  const [hover, setHover] = useState(-1);
  const generation = useRef(0);
  const baseline = useRef<string | null>(null);
  const initialFolders = !rows && !detail && pair[0]?.folder && pair[1]?.folder;
  const scanningFolders = initialFolders && pending === 'compare';
  const home = !rows && !detail && !initialFolders;
  const requestLeave = useCallback((action: () => void) => {
    if (
      saveLock.current ||
      pathLock.current ||
      transferLock.current ||
      prepareLock.current ||
      leaveDialog.current?.open
    )
      return;
    if (!dirtyText.current) {
      action();
      return;
    }
    leaveAction.current = action;
    leaveDialog.current?.showModal();
  }, []);
  function finishLeave(discard: boolean) {
    const action = leaveAction.current;
    leaveAction.current = null;
    leaveDialog.current?.close();
    if (discard) action?.();
  }
  useEffect(() => {
    if (!native) return;
    let active = true;
    const subscription = listen('diffs-exit-requested', () => {
      if (active)
        requestLeave(() => {
          void invoke('approve_exit').catch((err) => fail(String(err)));
        });
    });
    void subscription.catch((err) => {
      if (active) fail('종료 확인을 준비하지 못했습니다: ' + String(err));
    });
    return () => {
      active = false;
      void subscription.then(
        (unlisten) => unlisten(),
        () => {},
      );
    };
  }, [requestLeave]);
  const setSide = useCallback(
    (i: number, s: Source | null) => {
      requestLeave(() => {
        setPicker(-1);
        fail('');
        setInput(({ pair: old }) => ({
          pair: i === 0 ? [s, old[1]] : [old[0], s],
          initialSettings: defaultSettings,
        }));
      });
    },
    [requestLeave],
  );
  async function chooseSource(index: number, trigger: HTMLButtonElement) {
    if (selecting.current) return;
    selecting.current = true;
    const revision = ++selectionRevision.current;
    try {
      const path = await invoke<string | null>('choose_source');
      const source = path ? await fromPath(path) : null;
      if (source && selectionRevision.current === revision)
        setSide(index, source);
    } catch (err) {
      if (selectionRevision.current === revision) fail(String(err));
    } finally {
      selecting.current = false;
      if (selectionRevision.current === revision) trigger.focus();
    }
  }

  const applyDrop = useCallback(
    (i: number, [first, second]: Source[]) => {
      if (transferLock.current) return;
      if (!first) throw Error('놓은 항목을 확인할 수 없습니다.');
      if (!second) return setSide(i, first);
      const error = pairError(first, second);
      if (error) throw Error(error);
      requestLeave(() => {
        setPicker(-1);
        setInput({ pair: [first, second], initialSettings: defaultSettings });
      });
    },
    [requestLeave, setSide],
  );
  useEffect(() => {
    if (!native || initialRecent.warning || recent === initialRecent.items)
      return;
    try {
      localStorage.setItem(recentKey, JSON.stringify(recent));
      setRecentWarning('');
    } catch {
      setRecentWarning('최근 비교 기록을 저장할 수 없습니다.');
    }
  }, [initialRecent, recent]);
  const hasRows = rows !== null;
  useEffect(() => {
    const [a, b] = pair;
    if (hasRows && a && b) {
      setRecent((items) => remember(items, { pair: [a, b], settings }));
    }
  }, [pair, hasRows, settings]);
  useEffect(() => {
    if (!native || !home) return;
    let active = true;

    const listen = getCurrentWebview().onDragDropEvent(
      async ({ payload: p }) => {
        if (p.type === 'leave') {
          setHover(-1);
          return;
        }
        // Wry 0.58 reports AppKit points on macOS, but physical pixels on Windows.
        const scale = navigator.platform.startsWith('Mac')
          ? 1
          : devicePixelRatio;
        const x = p.position.x / scale;
        const y = p.position.y / scale;
        const i = Array.from(document.querySelectorAll('.zone')).findIndex(
          (el) => {
            const r = el.getBoundingClientRect();
            return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
          },
        );
        setHover(p.type === 'drop' ? -1 : i);
        if (p.type === 'drop' && i >= 0) {
          const revision = ++selectionRevision.current;
          try {
            checkDropLimit(p.paths.length);
            const sources = await Promise.all(p.paths.map(fromPath));
            if (active && revision === selectionRevision.current)
              applyDrop(i, sources);
          } catch (e) {
            if (active && revision === selectionRevision.current)
              fail(String(e));
          }
        }
      },
    );
    return () => {
      active = false;
      listen.then((stop) => stop());
    };
  }, [applyDrop, home]);

  type FolderPatch = {
    rows: Row[];
    removed: string[];
    errors: [string, string][];
    comparisonId?: string;
  };

  function applyFolderPatch(patch: FolderPatch, beforeReplace: () => void) {
    precision.current?.forget([
      ...patch.rows.map((row) => row.path),
      ...patch.removed,
      ...patch.errors.map(([path]) => path),
    ]);
    if (patch.comparisonId && precision.current) {
      precision.current.rebind(patch.comparisonId);
    } else if (patch.comparisonId) {
      cancelComparison(patch.comparisonId);
    }
    if (patch.rows.length || patch.removed.length || patch.errors.length) {
      beforeReplace();
      setFailedPaths((current) => {
        const next = new Set(current);
        const removed = new Set(patch.removed);
        for (const path of next) {
          if (
            removed.has(path) ||
            Array.from(path.matchAll(/\//g)).some(({ index }) =>
              removed.has(path.slice(0, index)),
            )
          )
            next.delete(path);
        }
        for (const row of patch.rows) next.delete(row.path);
        for (const [path] of patch.errors) next.add(path);
        return next;
      });
      setRows((current) => {
        if (!current) return current;
        const byPath = new Map(current.map((row) => [row.path, row]));
        for (const path of patch.removed) byPath.delete(path);
        for (const row of patch.rows) byPath.set(row.path, row);
        for (const [path, error] of patch.errors) {
          const row = byPath.get(path);
          if (row) byPath.set(path, { ...row, status: 'error', error });
        }
        return [...byPath.values()];
      });
    }
    fail(patch.errors.map(([path, error]) => path + ': ' + error).join(' · '));
  }

  async function inspectEntry(target: RenameTarget, action: EntryAction) {
    const [left, right] = pair;
    if (
      !native ||
      !rows ||
      !left ||
      !right ||
      !baseline.current ||
      detail ||
      busy ||
      mutationLocked() ||
      pathLock.current ||
      saveLock.current
    )
      throw Error('지금은 해당 항목에 대한 작업을 시작할 수 없습니다.');
    return invoke<string>('entry_action', {
      baseline: baseline.current,
      roots: [left.path, right.path],
      side: target.side === 'left' ? 0 : 1,
      path: target.path,
      action,
    });
  }

  const renameEntry: RenameEntry = async (target, newName, committed) => {
    const [left, right] = pair;
    if (
      !native ||
      !rows ||
      !left ||
      !right ||
      !baseline.current ||
      detail ||
      busy ||
      !prepareLock.current ||
      transferLock.current ||
      patchLock.current !== null ||
      pathLock.current ||
      saveLock.current
    )
      throw Error('지금은 이름을 변경할 수 없습니다.');
    const result = await invoke<{ path: string; patch: FolderPatch }>(
      'rename_entry',
      {
        baseline: baseline.current,
        roots: [left.path, right.path],
        side: target.side === 'left' ? 0 : 1,
        path: target.path,
        newName,
      },
    );
    // Keep the preparation gate paused until old responses are discarded.
    if (!result.patch.comparisonId) stopPrecision();
    committed(result.path);
    applyFolderPatch(result.patch, () => {});
  };

  async function run(
    a: Source,
    b: Source,
    path = '',
    refresh?: {
      swapped: boolean;
      beforeReplace: () => void;
      transferId?: number;
    },
    replacementSide?: 0 | 1,
  ) {
    const isPatch = refresh?.transferId !== undefined;
    const replacing = replacementSide !== undefined;
    if (
      patchLock.current !== null ||
      (!isPatch && mutationLocked()) ||
      (pathLock.current && !replacing)
    )
      return;
    const id = ++generation.current;
    const startedAt = performance.now();
    const initial =
      a.folder && !path && !refresh && !replacing
        ? new AbortController()
        : null;
    if (initial) {
      initialWork.current = initial;
      setInitialProgress({ id: '', phase: 'started' });
    }
    if (isPatch) {
      patchLock.current = id;
      updatePrecisionGate();
    } else if (a.folder && !path && !replacing) {
      stopPrecision();
    }
    setPending(refresh ? 'refresh' : 'compare');
    // Keep an existing alert in place while refreshing the list.
    if (!refresh) fail('');
    try {
      if (a.folder && !path) {
        if (refresh?.transferId !== undefined) {
          // Rust returns only the paths recorded for this single-use transfer.
          const patch = await invoke<FolderPatch>('refresh_transfer', {
            id: refresh.transferId,
            left: a.path,
            right: b.path,
          });
          if (id !== generation.current) return;
          applyFolderPatch(patch, refresh.beforeReplace);
          return;
        }
        const reverse = !!refresh?.swapped;
        const [left, right] = reverse ? [b, a] : [a, b];
        const result = await (async () => {
          if (!initial) return startComparison(left, right, replacementSide);
          // Do not let a fast retry register before the superseded native scan.
          // The first event releases this gate without waiting for the rows.
          if (initialRegistration.current) await initialRegistration.current;
          initial.signal.throwIfAborted();
          let release!: () => void;
          const registration = new Promise<void>((resolve) => {
            release = resolve;
          });
          initialRegistration.current = registration;
          const registered = () => {
            if (initialRegistration.current === registration)
              initialRegistration.current = null;
            release();
          };
          let frame: number | undefined;
          let queued: Row[] = [];
          let latest: ComparisonProgress;
          const current = () =>
            id === generation.current && !initial.signal.aborted;
          try {
            return await startComparison(left, right, undefined, {
              signal: initial.signal,
              report: (event) => {
                registered();
                if (!current()) return;
                if (event.phase !== 'metadata' || !event.rows?.length) {
                  setInitialProgress(event);
                  return;
                }
                const { rows: batch, ...progress } = event;
                latest = progress;
                queued.push(...batch);
                if (frame !== undefined) return;
                frame = window.requestAnimationFrame(() => {
                  frame = undefined;
                  if (!current()) return;
                  const batch = queued;
                  queued = [];
                  // Keep the anchor snapshot and the corresponding commit together.
                  precisionView.current?.beforeBatch();
                  flushSync(() => {
                    setPartialRows((previous) =>
                      previous ? previous.concat(batch) : batch,
                    );
                    setInitialProgress(latest);
                  });
                });
              },
            });
          } finally {
            if (frame !== undefined) window.cancelAnimationFrame(frame);
            registered();
          }
        })();
        if (id !== generation.current) {
          cancelComparison(result.id);
          return;
        }
        if (replacing) {
          stopPrecision();
          setInput((old) => ({ ...old, pair: [a, b], installed: true }));
          configure((old) => ({ ...old, lastFile: '' }));
          setText(null);
          setImage(null);
          setKey('');
          setListingRevision((value) => value + 1);
        }
        baseline.current = result.id;
        // Store rows in input order. The session's orientation never changes.
        const next = reverse ? result.rows.map(flipRow) : result.rows;
        const total = next.reduce(
          (n, row) => n + Number(row.status === 'pending'),
          0,
        );
        refresh?.beforeReplace();
        if (initial) precisionView.current?.beforeBatch();
        if (refresh) fail('');
        if (total) {
          precision.current = new PrecisionQueue(
            result.id,
            next,
            async (session, previous, signal) => {
              const answer = await resolveComparison(
                left,
                right,
                session,
                reverse ? flipRow(previous) : previous,
                signal,
              );
              return reverse ? { ...answer, row: flipRow(answer.row) } : answer;
            },
            () => precisionView.current?.priority() ?? [],
            (verdicts) => {
              precisionView.current?.beforeBatch();
              setRows(
                (current) =>
                  current?.map((previous) => {
                    const verdict = verdicts.get(previous.path);
                    return verdict?.previous === previous
                      ? {
                          ...previous,
                          status: verdict.row.status,
                          error: verdict.row.error,
                        }
                      : previous;
                  }) ?? null,
              );
            },
            () => {
              stopPrecision();
              fail(
                '정밀 비교 응답이 현재 요청과 일치하지 않습니다. 다시 비교하세요.',
              );
            },
          );
        } else {
          cancelComparison(result.id);
        }
        setPrecisionProgress({ total, running: total > 0, startedAt });
        setFailedPaths(new Set());
        setRows(next);
      } else {
        const values = await Promise.all([read(a, path), read(b, path)]);
        if (id === generation.current) {
          setKey(path);
          setText([
            { name: fileName(a, path), ...values[0] },
            { name: fileName(b, path), ...values[1] },
          ]);
          if (path) {
            configure((old) => ({ ...old, lastFile: path }));
          } else {
            setRecent((items) =>
              remember(items, { pair: [a, b], settings: defaultSettings }),
            );
          }
        }
      }
    } catch (e) {
      if (id === generation.current) {
        if (isPatch) stopPrecision();
        fail(String(e));
      }
    } finally {
      if (initial && initialWork.current === initial) {
        initialWork.current = null;
        setPartialRows(null);
      }
      if (patchLock.current === id) {
        patchLock.current = null;
        updatePrecisionGate();
      }
      if (id === generation.current) setPending(null);
    }
  }
  async function changeFolder(index: number, path: string) {
    if (
      !native ||
      !rows ||
      detail ||
      busy ||
      saveLock.current ||
      mutationLocked() ||
      pathLock.current
    )
      return;
    const side = (swapped ? index === 1 : index === 0) ? 0 : 1;
    const [a, b] = pair;
    if (!a || !b || (side === 0 ? a : b).path === path) return;
    const source: Source = { path, folder: true };
    pathLock.current = true;
    setPathChanging(true);
    updatePrecisionGate();
    try {
      await run(
        side === 0 ? source : a,
        side === 1 ? source : b,
        '',
        undefined,
        side,
      );
    } catch (reason) {
      fail(String(reason));
    } finally {
      pathLock.current = false;
      setPathChanging(false);
      updatePrecisionGate();
    }
  }
  useLayoutEffect(() => {
    if (installed) return;
    generation.current++;
    stopInitialScan();
    setInitialProgress(null);
    setSort(undefined);
    // A delayed patch from the previous pair must not block this scan or unlock a newer patch.
    patchLock.current = null;
    stopPrecision();
    setPrecisionProgress({ total: 0, running: false });
    setPending(null);
    setRows(null);
    setText(null);
    setImage(null);
    setKey('');
    fail('');
    const [a, b] = pair;
    if (!a || !b) return;
    const error = pairError(a, b);
    if (error) return fail(error);
    if (!a.folder && imageType(a.path)) {
      setImage([a, b]);
      return;
    }
    configure(initialSettings);
    void run(a, b);
  }, [pair, initialSettings, installed, stopInitialScan]);
  async function saveFile(
    side: TextSide,
    expected: TextSnapshot,
    value: string,
  ) {
    const source = pair[side];
    if (
      !source ||
      busy ||
      saveLock.current ||
      pathLock.current ||
      transferLock.current ||
      prepareLock.current ||
      patchLock.current !== null ||
      leaveDialog.current?.open
    )
      throw Error('다른 파일 작업이 진행 중입니다.');
    saveLock.current = true;
    setSavingText(true);
    updatePrecisionGate();
    try {
      const snapshot = await invoke<TextSnapshot>('save_text', {
        ...textTarget(source, key),
        expected,
        value,
      });
      if (key && rows) {
        // Retire the previous precision generation before its buffered results
        // can be applied. Refresh metadata and the transfer baseline together.
        await run(pair[0]!, pair[1]!, '', {
          swapped,
          beforeReplace: () => {},
        });
      }
      return snapshot;
    } finally {
      saveLock.current = false;
      setSavingText(false);
      updatePrecisionGate();
    }
  }
  const back = useCallback(() => {
    requestLeave(() => {
      generation.current++;
      stopInitialScan();
      setInitialProgress(null);
      setPending(null);
      fail('');
      setText(null);
      setImage(null);
      setKey('');
      if (!detail || !rows) {
        stopPrecision();
        setSwapped(false);
        setRows(null);
        setInput({ pair: [null, null], initialSettings: defaultSettings });
        setPicker(-1);
        setHover(-1);
      }
    });
  }, [detail, requestLeave, rows, stopInitialScan, stopPrecision]);
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        document.querySelector('dialog[open]') ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing
      )
        return;
      if (home) {
        if (picker === -1) return;
        event.preventDefault();
        pickerTrigger.current?.focus();
        setPicker(-1);
        return;
      }
      event.preventDefault();
      back();
    }
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [back, home, picker]);
  const progressEvent =
    initialProgress === 'cancelled' ? null : initialProgress;
  const metadata = progressEvent?.phase === 'metadata' ? progressEvent : null;
  const discovered =
    progressEvent?.phase === 'scanning'
      ? progressEvent.left + progressEvent.right
      : 0;
  const feedback = (
    <>
      {pending === 'compare' && !initialFolders && (
        <p role="status">비교 중…</p>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
  return (
    <main
      onClick={(event) => {
        if (
          picker !== -1 &&
          event.target instanceof Element &&
          !event.target.closest('.zone')
        )
          setPicker(-1);
      }}
    >
      <header>
        {!home && (
          <button
            type="button"
            aria-label="뒤로 가기"
            title="뒤로 가기"
            disabled={transferring || savingText || pathChanging}
            onClick={back}
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
        )}
        Diffs
        {!home && (
          <>
            <span className="spacer" />
            <button
              type="button"
              disabled={
                transferring || savingText || pathChanging || scanningFolders
              }
              onClick={() => {
                if (!pathLock.current && !saveLock.current)
                  setSwapped((value) => !value);
              }}
            >
              좌우 바꾸기
            </button>
          </>
        )}
      </header>
      {home ? (
        <>
          <div className="zones">
            {pair.map((s, i) => {
              const side = i ? '오른쪽' : '왼쪽';
              const name = native ? s?.path.split(/[/\\]/).pop() : s?.path;
              return (
                <section
                  className={
                    'zone ' +
                    (hover === i ? 'hover ' : '') +
                    (s ? 'chosen' : '')
                  }
                  key={i}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!native) setHover(i);
                  }}
                  onDragLeave={(e) => {
                    if (
                      !native &&
                      !(
                        e.relatedTarget instanceof Node &&
                        e.currentTarget.contains(e.relatedTarget)
                      )
                    ) {
                      setHover((current) => (current === i ? -1 : current));
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (native) return;
                    setHover(-1);
                    try {
                      const files = Array.from(e.dataTransfer.files);
                      const items = Array.from(e.dataTransfer.items).filter(
                        (item) => item.kind === 'file',
                      );
                      checkDropLimit(Math.max(files.length, items.length));
                      if (
                        items.some(
                          (item) => item.webkitGetAsEntry?.()?.isDirectory,
                        )
                      ) {
                        throw Error('브라우저에서는 폴더 버튼으로 선택하세요.');
                      }
                      applyDrop(
                        i,
                        files.map((file) => fromFiles([file], false)),
                      );
                    } catch (err) {
                      fail(String(err));
                    }
                  }}
                >
                  <button
                    className="zone-trigger"
                    ref={picker === i ? pickerTrigger : undefined}
                    aria-label={
                      s
                        ? `${side} 비교 항목 교체: ${s.path}`
                        : `${side} 비교 항목 선택`
                    }
                    aria-expanded={unifiedPicker ? undefined : picker === i}
                    onClick={(event) => {
                      if (unifiedPicker)
                        void chooseSource(i, event.currentTarget);
                      else setPicker(picker === i ? -1 : i);
                    }}
                  >
                    {s ? (
                      <>
                        {name && name !== s.path && <b>{name}</b>}
                        <strong title={s.path}>{s.path}</strong>
                      </>
                    ) : (
                      <span>파일 또는 폴더를 끌어놓거나 클릭하세요</span>
                    )}
                  </button>
                  {unifiedPicker && s && (
                    <button
                      className="zone-clear"
                      aria-label={side + ' 선택 해제'}
                      onClick={(event) => {
                        selectionRevision.current++;
                        event.currentTarget.parentElement
                          ?.querySelector<HTMLButtonElement>('.zone-trigger')
                          ?.focus();
                        setSide(i, null);
                      }}
                    >
                      <X size={15} />
                    </button>
                  )}
                  {!unifiedPicker && picker === i && (
                    <div className="zone-options">
                      {[false, true].map((folder) => (
                        <button
                          key={String(folder)}
                          onClick={(e) => {
                            e.currentTarget
                              .closest('.zone')
                              ?.querySelector('button')
                              ?.focus();
                            setPicker(-1);
                            void pick(folder)
                              .then((source) => {
                                if (source) setSide(i, source);
                              })
                              .catch((err) => fail(String(err)));
                          }}
                        >
                          {folder ? '폴더' : '파일'} {s ? '교체' : '선택'}
                        </button>
                      ))}
                      {s && (
                        <button
                          aria-label="선택 해제"
                          onClick={(e) => {
                            e.currentTarget
                              .closest('.zone')
                              ?.querySelector('button')
                              ?.focus();
                            setSide(i, null);
                          }}
                        >
                          <X size={15} />
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          {feedback}
          <details className="recent">
            <summary>최근 비교</summary>
            {recentWarning && <p role="alert">{recentWarning}</p>}
            {recent.length ? (
              <ul>
                {recent.map((entry, i) => {
                  const [a, b] = entry.pair;
                  const label = `${a.folder ? '폴더' : '텍스트'}: ${a.path} ↔ ${b.path}`;
                  return (
                    <li key={i}>
                      <button
                        title={label}
                        onClick={() => {
                          requestLeave(() => {
                            setPicker(-1);
                            selectionRevision.current++;
                            setInput({
                              pair: [...entry.pair],
                              initialSettings: entry.settings,
                            });
                          });
                        }}
                      >
                        <span>{label}</span>
                      </button>
                      <button
                        aria-label="최근 비교 제거"
                        onClick={() =>
                          setRecent((items) => items.filter((v) => v !== entry))
                        }
                      >
                        <X size={15} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p>최근 비교가 없습니다.</p>
            )}
          </details>
        </>
      ) : (
        <div className="paths">
          {(swapped ? [pair[1], pair[0]] : pair).map((source, i) => {
            const path = key ? `${source!.path}/${key}` : source!.path;
            if (rows && !detail) {
              return (
                <FolderPath
                  key={`${i}-${swapped}`}
                  side={i === 0 ? '왼쪽' : '오른쪽'}
                  path={source!.path}
                  revision={listingRevision}
                  disabled={busy || preparing || transferring || pathChanging}
                  onCommit={(path) => void changeFolder(i, path)}
                />
              );
            }
            return (
              <strong key={i} title={path}>
                {path}
              </strong>
            );
          })}
        </div>
      )}
      {detail && feedback}
      {listingRows && (
        <div className="folder" hidden={detail}>
          <Listing
            key={listingRevision}
            roots={[pair[0]!.path, pair[1]!.path]}
            rows={listingRows}
            partial={!rows}
            failedPaths={failedPaths}
            active={!detail}
            settings={settings}
            swapped={swapped}
            configure={configure}
            sort={sort}
            setSort={setSort}
            busy={!rows || busy || savingText || pathChanging}
            transferring={transferring}
            onTransferChange={onTransferChange}
            onPrepareChange={onPrepareChange}
            precisionView={precisionView}
            precisionProgress={precisionProgress}
            cancelPrecision={stopPrecision}
            rename={renameEntry}
            preparing={preparing}
            inspectEntry={inspectEntry}
            feedback={rows ? feedback : null}
            refresh={(beforeReplace, transferId) =>
              void run(pair[0]!, pair[1]!, '', {
                swapped,
                beforeReplace,
                transferId,
              })
            }
            show={(r) => {
              if (
                busy ||
                detail ||
                saveLock.current ||
                mutationLocked() ||
                pathLock.current
              )
                return;
              if (r.error) return fail(r.error);
              if (imageType(r.path) && (r.left || r.right)) {
                generation.current++;
                setPending(null);
                fail('');
                setKey(r.path);
                configure((old) => ({ ...old, lastFile: r.path }));
                setImage([r.left ? pair[0] : null, r.right ? pair[1] : null]);
                return;
              }
              if (!r.left || !r.right)
                return fail('양쪽에 파일이 있어야 열 수 있습니다.');
              void run(pair[0]!, pair[1]!, r.path);
            }}
          />
        </div>
      )}
      {initialFolders && (
        <div className="folder-status initial-folder-status">
          {feedback}
          <div className="precision-progress">
            <span role="status">
              {scanningFolders
                ? metadata
                  ? `파일 정보 비교 · ${metadata.completed} / ${metadata.total}${
                      metadata.total
                        ? ` · ${Math.floor((100 * metadata.completed) / metadata.total)}%`
                        : ''
                    }`
                  : `폴더 탐색 중 · 발견한 파일 ${discovered}개`
                : initialProgress === 'cancelled'
                  ? '폴더 비교를 취소했습니다.'
                  : '폴더 비교를 다시 시도할 수 있습니다.'}
            </span>
            {scanningFolders && (!metadata || metadata.total > 0) && (
              <progress
                aria-label="폴더 비교 진행률"
                max={metadata?.total}
                value={metadata?.completed}
              />
            )}
            <button
              type="button"
              onClick={() => {
                if (initialWork.current) {
                  generation.current++;
                  stopInitialScan();
                  setPending(null);
                  setInitialProgress('cancelled');
                } else {
                  void run(pair[0]!, pair[1]!);
                }
              }}
            >
              {scanningFolders ? '폴더 비교 취소' : '폴더 비교 다시 시작'}
            </button>
          </div>
        </div>
      )}
      {image && (
        <ImageView key={key} path={key} sources={image} swapped={swapped} />
      )}
      {text && (
        <Suspense fallback={<p>편집기 준비 중…</p>}>
          <Text
            files={text}
            swapped={swapped}
            reportDirty={reportDirty}
            saveFile={saveFile}
          />
        </Suspense>
      )}
      <dialog
        ref={leaveDialog}
        aria-labelledby="leave-text-title"
        onCancel={(event) => {
          event.preventDefault();
          finishLeave(false);
        }}
      >
        <h2 id="leave-text-title">저장하지 않은 변경이 있습니다</h2>
        <p>
          편집을 계속하려면 취소하세요. 폐기하면 저장하지 않은 변경만
          사라집니다.
        </p>
        <div className="tools">
          <button type="button" autoFocus onClick={() => finishLeave(false)}>
            취소
          </button>
          <button type="button" onClick={() => finishLeave(true)}>
            변경 폐기
          </button>
        </div>
      </dialog>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
