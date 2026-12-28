import { useRowWindow } from './use-row-window';
import { useVisibleFileTypeIcons } from './file-type-icons';
import {
  startTransition,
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
import { ChevronDown, ArrowLeft, FolderSearch, X } from 'lucide-react';
import {
  cancelComparison,
  fromFiles,
  fromPath,
  mergeScanEntries,
  native,
  pick,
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
  type EntryMenuItem,
  type MenuCommand,
} from './EntryMenu';
import {
  DifferenceNavigation,
  FolderShortcutListener,
  folderCommandTitle,
  folderShortcutLabel,
  ignoreFolderShortcut,
  matchesFolderShortcut,
  type FolderShortcut,
} from './FolderShortcuts';
import RenameTools, {
  type RenameEntry,
  type RenameTarget,
} from './RenameTools';
import FolderPath from './FolderPath';
import ComparisonRow from './ComparisonRow';
import SyncPreview, { type SyncApprovalHandler } from './SyncPreview';
import StatusIcon, { comparisonStatus, statusLabels } from './StatusIcon';
import { PrecisionQueue, viewportRows, type PrecisionView } from './precision';
import { capacity, spaceLabel } from './TransferProgress';
import {
  openFileViewer,
  resolveFileViewer,
  type FileSides as Pair,
  type OpenFileViewer,
} from './file-viewer';
import {
  compilePathScope,
  filterFolder,
  hasFilter,
  reverseFilterMode,
  scheduleFolderFilter,
  searchKey,
  type FilterInput,
  type PathScope,
} from './folder-filter';
import {
  snapshot,
  applyVerdicts,
  modifiedOn,
  precisionCounts,
  treeBuilder,
  visibleRows,
  type Entry,
  type TreeSort,
} from './tree';
import { FolderProjection } from './visible-folder-rows';
import {
  addSession,
  loadSessions,
  removeSession,
  renameSession,
  sessionNameLimit,
  sessionSnapshot,
  validateSessionPaths,
  validScanScope,
  type ComparisonSession,
} from './comparison-sessions';
import {
  defaultSettings,
  isShareSource,
  loadRecent,
  recentKey,
  remember,
  statusModes,
  type FolderSettings,
} from './recent';
import type { TextSide } from './Text';
import './style.css';
type ViewerState =
  | { phase: 'loading'; label: string }
  | { phase: 'ready'; View: OpenFileViewer };
type PrecisionProgress = {
  running: boolean;
  startedAt?: number;
};

function pairError(a: Source, b: Source) {
  if (a.folder !== b.folder) {
    return '폴더와 파일은 함께 비교할 수 없습니다. 파일끼리 또는 폴더끼리 선택하세요.';
  }
  if (a.folder) return '';
  const route = resolveFileViewer([a, b]);
  return 'error' in route ? route.error : '';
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
    left_dir_modified: row.right_dir_modified,
    right_dir_modified: row.left_dir_modified,
    metadata_incomplete: row.metadata_incomplete && [
      row.metadata_incomplete[1],
      row.metadata_incomplete[0],
    ],
    status: opposite(row.status),
  };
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
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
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

type FolderRefresh = {
  beforeReplace: () => void;
  transferId?: number;
  recoveryBaseline?: string;
  uncertain?: boolean;
};

const comparisonLabels: Record<FolderSettings['comparison'], string> = {
  quick: '빠른 비교',
  automatic: '자동 정밀 비교',
  manual: '수동 정밀 비교',
};

function Listing({
  roots,
  comparisonBaseline,
  scanLimited,
  omittedPaths,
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
  detailPath,
  busy,
  transferring,
  onTransferChange,
  onPrepareChange,
  precisionView,
  precisionProgress,
  matchesPath,
  automaticPaused,
  toggleAutomatic,
  requestPrecision,
  refresh,
  rename,
  preparing,
  inspectEntry,
  feedback,
  sharedFolder,
}: {
  roots: [string, string];
  comparisonBaseline: string | null;
  scanLimited: boolean;
  omittedPaths: readonly string[];
  rows: Row[];
  sharedFolder: boolean;
  partial: boolean;
  failedPaths: ReadonlySet<string>;
  active: boolean;
  settings: FolderSettings;
  swapped: boolean;
  configure: (settings: FolderSettings) => void;
  sort: TreeSort | undefined;
  setSort: (change: (previous: TreeSort | undefined) => TreeSort) => void;
  show: (row: Row, fromDetail?: boolean) => void;
  detailPath: string | undefined;
  busy: boolean;
  transferring: boolean;
  onTransferChange: (active: boolean) => void;
  onPrepareChange: (active: boolean) => void;
  precisionView: RefObject<PrecisionView | null>;
  precisionProgress: PrecisionProgress;
  matchesPath: PathScope;
  automaticPaused: boolean;
  toggleAutomatic: () => void;
  requestPrecision: (paths: Iterable<string>) => void;
  refresh: (options: FolderRefresh) => Promise<boolean>;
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
      if (!prev.paths.size) return prev;
      const { positions } = snapshot(rows);
      const paths = new Set(
        [...prev.paths].filter((path) => {
          const i = positions.get(path);
          return i !== undefined && canSelect(rows[i], prev.side);
        }),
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

  const [selected, select] = useState(settings.lastFile);
  const actions = {
    select,
    toggle,
    choose,
    cancelCollapse,
    finishCollapse(path: string, side: Selection['side']) {
      if (collapse.current === undefined) return;
      cancelCollapse();
      setSelection({ side, paths: new Set([path]) });
    },
    openRow(path: string, trigger: HTMLElement) {
      const row = visible.find((entry) => entry.path === path);
      if (row) openRow(row, trigger);
    },
    openMenu(
      path: string,
      side: Selection['side'],
      trigger: HTMLElement,
      position: { x: number; y: number },
    ) {
      const row = visible.find((entry) => entry.path === path);
      if (row) openMenu(row, side, trigger, position);
    },
  };
  // Publish committed behavior before focus-restoration effects can fire.
  // Memoized rows keep the ref, not closures over any particular render.
  const rowActions = useRef(actions);
  useLayoutEffect(() => {
    rowActions.current = actions;
  });

  function choose(
    path: string,
    side: Selection['side'],
    action: 'single' | 'toggle' | 'range',
  ) {
    cancelCollapse();
    if (busy || filterPending) return;
    select(path);
    const sameSide = selection.side === side;
    if (action === 'range' && sameSide && anchor.current) {
      const items = selectableVisibleRows(side);
      const start = items.findIndex((item) => item.path === anchor.current);
      const end = items.findIndex((item) => item.path === path);
      if (start >= 0 && end >= 0) {
        setSelection({
          side,
          paths: new Set(
            items
              .slice(Math.min(start, end), Math.max(start, end) + 1)
              .map((item) => item.path),
          ),
        });
        return;
      }
    }
    anchor.current = path;
    if (action === 'toggle' && sameSide) {
      const paths = new Set(selection.paths);
      if (paths.has(path)) paths.delete(path);
      else paths.add(path);
      if (!paths.size) anchor.current = null;
      setSelection({ side, paths });
      return;
    }
    // Wait for the second click before narrowing an existing multi-selection.
    if (
      action === 'single' &&
      sameSide &&
      selection.paths.size > 1 &&
      selection.paths.has(path)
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
            setSelection({ side, paths: new Set([path]) });
          }, interval);
        });
      return;
    }
    setSelection({ side, paths: new Set([path]) });
  }
  const detailReturn = useRef<{
    trigger: HTMLElement;
    entered: string;
    path: string;
    position: { top: number; left: number };
  } | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  type Restore = (
    rows: FolderProjection['visible'],
    viewport: ReturnType<typeof useRowWindow>,
  ) => void;
  const restoreRefreshPosition = useRef<Restore | null>(null);

  const capturePosition = useCallback(
    (refinement: boolean, transferId?: number) => {
      const element = list.current;
      if (!element?.clientHeight) return;
      // Capture the latest position, including any navigation during a scan.
      const position = { top: element.scrollTop, left: element.scrollLeft };
      // The progress controls can change height when the final list replaces the scan.
      const listTop =
        refinement && position.top > 0
          ? element.getBoundingClientRect().top
          : null;
      const anchors = refinement
        ? viewportRows(element).map((row) => ({
            path: row.dataset.rowPath!,
            index:
              Number(
                row.closest('[aria-posinset]')!.getAttribute('aria-posinset'),
              ) - 1,
          }))
        : [];
      const focused = document.activeElement;
      const controls = focused?.closest('.row-controls');
      const selector = '[data-row-path]';
      const trigger =
        controls && element.contains(controls)
          ? controls.querySelector<HTMLElement>(selector)
          : null;
      const path = trigger?.dataset.rowPath;
      const source =
        focused instanceof HTMLElement ? focused.dataset.source : undefined;
      const index =
        controls && element.contains(controls)
          ? Number(controls.parentElement?.getAttribute('aria-posinset')) - 1
          : -1;

      restoreRefreshPosition.current = (rows, viewport) => {
        const anchor = anchors.find(({ path }) => rows.indexOf(path) >= 0);
        const shift = anchor
          ? (rows.indexOf(anchor.path) - anchor.index) * viewport.height +
            (listTop === null
              ? 0
              : element.getBoundingClientRect().top - listTop)
          : 0;
        // A transition can finish after a newer wheel or keyboard input.
        if (
          !refinement ||
          (element.scrollTop === position.top &&
            element.scrollLeft === position.left)
        )
          element.scrollTo({ ...position, top: position.top + shift });
        if (path === undefined) return;
        if (refinement && document.activeElement !== document.body) return;
        const match = rows.indexOf(path);
        if (!rows.length) {
          (refreshButton.current ?? element).focus({ preventScroll: true });
          return;
        }
        viewport.mount({
          index: match < 0 ? Math.min(index, rows.length - 1) : match,
          source: match < 0 ? undefined : source,
          reveal: !refinement && (transferId === undefined || match < 0),
        });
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
    async (transferId?: number, uncertain?: boolean) => {
      if (transferId === undefined && (busy || transferring || preparing))
        return false;
      // Capacity is independent of the potentially slow network patch.
      setSpaceRevision((value) => value + 1);
      return refresh({
        beforeReplace: () => capturePosition(false, transferId),
        transferId,
        uncertain,
      });
    },
    [busy, capturePosition, preparing, refresh, transferring],
  );

  function openRow(row: Row, trigger: HTMLElement) {
    cancelCollapse();
    const element = list.current;
    if (!element || filterPending || busy || transferring || preparing) return;
    detailReturn.current = {
      trigger,
      entered: row.path,
      path: row.path,
      position: { top: element.scrollTop, left: element.scrollLeft },
    };
    show(row);
  }
  // The tree and recent settings use input order; the menu uses display order.
  const { mode: filterMode, include, exclude, lastFile } = settings;
  const mode = swapped ? reverseFilterMode(filterMode) : filterMode;
  function configureMode(next: FolderSettings['mode']) {
    saveSettings({
      ...settings,
      mode: swapped ? reverseFilterMode(next) : next,
    });
  }
  const sortDirection = sort?.descending ? '내림차순' : '오름차순';
  const build = useMemo(() => {
    const inputSort =
      sort && swapped ? { ...sort, side: opposite(sort.side) } : sort;
    return treeBuilder(inputSort, failedPaths, partial);
  }, [sort, swapped, failedPaths, partial]);
  const tree = useMemo(() => build(rows), [build, rows]);
  const { positions, counts } = snapshot(rows);
  const selectedRow = useRef<HTMLElement>(null);
  const setSelectedRow = useCallback((element: HTMLElement | null) => {
    selectedRow.current = element;
  }, []);

  const [query, setQuery] = useState('');
  const search = searchKey(query);
  const [collapsedResults, setCollapsedResults] = useState(new Set<string>());
  function changeSearch(value: string) {
    setQuery(value);
    setCollapsedResults(new Set());
  }
  const criteria = useMemo(
    () => ({ mode: filterMode, include, exclude, search }),
    [filterMode, include, exclude, search],
  );
  const filtering = hasFilter(criteria);
  // Precision resolves paired files already occupying both sides.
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
  }, [positions, partial]);
  const filterInput = useMemo(
    () => ({ criteria, matchesPath, tree, empty, partial }),
    [criteria, matchesPath, tree, empty, partial],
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
    // Finish a filter even during continuous verdicts. The render above
    // rechecks against the latest tree if the input advanced during the job.
  }, [filterPending, criteria, capturePosition]);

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
    for (const path of [...paths, ...eligible]) {
      const index = positions.get(path);
      if (index === undefined) continue;
      const row = rows[index];
      if (paths.has(path) && sourceFolder(row, side)) recursive = true;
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
  const displayedSearch = filterPending
    ? completion?.input.criteria.search
    : search;
  const ordinary = displayedSearch ? projection : projection.withTree(filtered);
  if (ordinary !== projection) setProjection(ordinary);
  const currentProjection = useMemo(() => {
    if (!displayedSearch) return ordinary;
    const parents = new Set<string>();
    function expand(nodes: Entry[]) {
      for (const node of nodes) {
        if (!node.children.length || collapsedResults.has(node.path)) continue;
        parents.add(node.path);
        expand(node.children);
      }
    }
    expand(filtered ?? []);
    return new FolderProjection(filtered, parents);
  }, [displayedSearch, ordinary, filtered, collapsedResults]);
  const { visible } = currentProjection;
  const rowWindow = useRowWindow(list, visible, active);
  const { indices, height } = rowWindow;
  const pendingDifference = useRef<string | null>(null);

  function expandAncestors(path: string) {
    const parents: string[] = [];
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
      parents.push(path.slice(0, i));
    if (displayedSearch) {
      setCollapsedResults((previous) => {
        if (!parents.some((parent) => previous.has(parent))) return previous;
        const next = new Set(previous);
        for (const parent of parents) next.delete(parent);
        return next;
      });
    } else {
      setProjection((previous) =>
        parents.reduce(
          (value, parent) =>
            value.expanded(parent) ? value : value.toggle(parent),
          previous,
        ),
      );
    }
  }

  useLayoutEffect(() => {
    if (!active || pendingDifference.current === null) return;
    const path = pendingDifference.current;
    pendingDifference.current = null;
    rowWindow.focusPath(path, { reveal: true });
  }, [active, visible]);

  useLayoutEffect(() => {
    const restore = detailReturn.current;
    if (!restore) return;
    if (!active) {
      if (detailPath && detailPath !== restore.path) {
        restore.path = detailPath;
        select(detailPath);
        expandAncestors(detailPath);
      }
      return;
    }
    detailReturn.current = null;
    const { trigger, path, entered, position } = restore;
    list.current?.scrollTo(position);
    if (path === entered && trigger.isConnected) {
      trigger.focus({ preventScroll: true });
    } else if (
      !rowWindow.focusPath(path, {
        source: trigger.dataset.source,
        reveal: path !== entered,
      })
    ) {
      (selectedRow.current ?? refreshButton.current ?? list.current)?.focus({
        preventScroll: true,
      });
    }
  }, [active, detailPath]);

  // Walk the sorted, filtered tree rather than the expanded viewport. Rows
  // that are not differences can still anchor a move to the nearest target.
  const differenceIndex = useMemo(() => {
    const orderByPath = new Map<string, number>();
    const items: { order: number; row: Entry }[] = [];
    function visit(nodes: Entry[]) {
      for (const row of nodes) {
        const order = orderByPath.size;
        orderByPath.set(row.path, order);
        if (
          !row.folder &&
          (row.left || row.right) &&
          !row.scan &&
          !row.error &&
          !failedPaths.has(row.path) &&
          !row.metadata_incomplete?.some(Boolean) &&
          (row.status === 'changed' ||
            row.status === 'left' ||
            row.status === 'right')
        )
          items.push({ order, row });
        if (row.children.length) visit(row.children);
      }
    }
    if (!partial && filtered) visit(filtered);
    return { orderByPath, items };
  }, [filtered, partial, failedPaths]);
  const { orderByPath, items } = differenceIndex;
  const order = orderByPath.get(detailPath ?? rowWindow.focused ?? selected);
  let index = 0;
  if (order !== undefined) {
    let end = items.length;
    while (index < end) {
      const mid = (index + end) >>> 1;
      if (items[mid].order < order) index = mid + 1;
      else end = mid;
    }
  }
  const atDifference = order !== undefined && items[index]?.order === order;
  const previous = items[order === undefined ? items.length - 1 : index - 1];
  const next = items[index + Number(atDifference)];
  const differenceBlocked =
    filterPending || busy || preparing || transferring || partial;
  function moveTo(row: Entry) {
    cancelCollapse();
    if (!active) {
      show(row, true);
      return;
    }
    select(row.path);
    if (!rowWindow.focusPath(row.path, { reveal: true })) {
      pendingDifference.current = row.path;
      expandAncestors(row.path);
    }
  }
  let differenceStatus = `차이 파일 ${items.length}개`;
  if (filterPending || partial) differenceStatus = '차이 파일 확인 중…';
  else if (!items.length) differenceStatus = '차이 파일 없음';
  else if (atDifference) {
    differenceStatus = `차이 파일 ${index + 1} / ${items.length}`;
    if (!previous && !next) differenceStatus += ' · 첫이자 마지막 차이 파일';
    else if (!previous) differenceStatus += ' · 첫 차이 파일';
    else if (!next) differenceStatus += ' · 마지막 차이 파일';
  } else if (!previous) differenceStatus += ' · 앞에 차이 파일 없음';
  else if (!next) differenceStatus += ' · 뒤에 차이 파일 없음';

  const differenceNavigation = (
    <DifferenceNavigation
      previous={
        !differenceBlocked && previous ? () => moveTo(previous.row) : undefined
      }
      next={!differenceBlocked && next ? () => moveTo(next.row) : undefined}
      status={differenceStatus}
      detailPath={detailPath}
    />
  );
  const recent = useRef(lastFile);
  useLayoutEffect(() => {
    if (!recent.current || !active) return;
    const index = visible.indexOf(recent.current);
    if (index < 0 && partial) return;
    recent.current = '';
    if (index >= 0 && list.current) {
      const element = list.current;
      const bottom =
        (index + 1) * height +
        element.firstElementChild!.getBoundingClientRect().height;
      if (bottom > element.clientHeight)
        element.scrollTop = bottom - element.clientHeight;
    }
  }, [active, visible, partial, height]);
  useLayoutEffect(() => {
    if (filterPending) return;
    displayed.current = filtered;
    const restore = restoreRefreshPosition.current;
    restoreRefreshPosition.current = null;
    restore?.(visible, rowWindow);
  }, [rows, filtered, filterPending]);

  function toggle(path: string) {
    if (displayedSearch) {
      setCollapsedResults((previous) => {
        const next = new Set(previous);
        if (!next.delete(path)) next.add(path);
        return next;
      });
    } else setProjection((previous) => previous.toggle(path));
  }
  function selectableVisibleRows(side: Selection['side']) {
    return visible.filter((item) => canSelect(item, side));
  }
  function selectVisibleRows(event: ReactKeyboardEvent<HTMLElement>) {
    if (
      !native ||
      !active ||
      busy ||
      filterPending ||
      preparing ||
      event.defaultPrevented ||
      !matchesFolderShortcut(event.nativeEvent, 'selectAll') ||
      ignoreFolderShortcut(event.nativeEvent)
    )
      return;

    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !event.currentTarget.contains(target)
    )
      return;

    const side = selection.paths.size ? selection.side : target.dataset.source;
    if (side !== 'left' && side !== 'right') return;
    event.preventDefault();
    if (event.repeat) return;

    cancelCollapse();
    const paths = new Set(selectableVisibleRows(side).map((item) => item.path));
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
  const commandsBlocked = !active || busy || preparing || filterPending;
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
    const items: EntryMenuItem[] = [];
    function add(
      label: string,
      command: MenuCommand,
      shortcut: FolderShortcut,
      showDisabled = false,
    ) {
      if (!command.disabled || showDisabled)
        items.push({
          label,
          run: command.run,
          shortcut: folderShortcutLabel(shortcut),
          disabled: command.disabled,
        });
    }
    add(
      `${commands.destination}으로 복사`,
      commands.copy,
      commands.copyShortcut,
    );
    add(
      `${commands.destination}으로 이동`,
      commands.move,
      commands.moveShortcut,
    );
    add('이름 변경', rename, 'rename', transferring && !!renameTarget);
    if ((mac || windows) && !sharedFolder)
      add(
        '휴지통으로 이동',
        commands.trash,
        'trash',
        transferring && !!targets.length,
      );
    if (!sharedFolder && selection.paths.size === 1) {
      if (mac || windows) {
        if (!sourceFolder(contextRow, target.side))
          items.push({
            label: '기본 프로그램으로 열기',
            disabled: transferring,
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
    if (manualPaths.length)
      items.push({
        label: '선택 항목 정밀 비교',
        disabled: manualBlocked,
        run: runManualPrecision,
      });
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
      restoreRefreshPosition.current = (rows, viewport) => {
        element.scrollTo(position);
        const index = rows.indexOf(path);
        if (index >= 0)
          viewport.mount({ index, source: target.side, reveal: true });
        else (refreshButton.current ?? element).focus({ preventScroll: true });
      };
    }
    setProjection((previous) => previous.copyExpansion(target.path, path));
    anchor.current = path;
    select(path);
    setSelection({ side: target.side, paths: new Set([path]) });
  }
  const comparison = settings.comparison;
  const showMetadata =
    comparison === 'quick' ||
    mode === 'metadata-same' ||
    mode === 'metadata-different';
  // Manual approval follows the selection, not the transfer projection.
  // A selected folder includes pending descendants hidden by result filters.
  const manualPaths = useMemo(() => {
    if (comparison !== 'manual' || !matchesPath || !selection.paths.size)
      return [];
    if (search)
      return targets.filter((path) => {
        const index = positions.get(path);
        return (
          index !== undefined &&
          rows[index].status === 'pending' &&
          matchesPath(path)
        );
      });
    const folders = new Set(
      [...selection.paths].filter((path) => {
        const index = positions.get(path);
        return index !== undefined && sourceFolder(rows[index], selection.side);
      }),
    );
    const paths: string[] = [];
    for (const { path, status } of rows) {
      if (status !== 'pending' || !matchesPath(path)) continue;
      if (selection.paths.has(path)) paths.push(path);
      else if (folders.size) {
        for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
          if (!folders.has(path.slice(0, i))) continue;
          paths.push(path);
          break;
        }
      }
    }
    return paths;
  }, [comparison, matchesPath, selection, rows, positions, search, targets]);
  const manualBlocked =
    partial || commandsBlocked || transferring || !precisionProgress.running;
  function runManualPrecision() {
    if (manualBlocked || !manualPaths.length) return;
    cancelCollapse();
    requestPrecision(manualPaths);
  }

  const { errors, differences } = counts;
  const { remaining, completed } = precisionCounts(rows, matchesPath);
  const outside = counts.remaining - remaining;
  const total = remaining + completed;
  const automaticBlocked = !remaining || busy || transferring || preparing;
  const { startedAt } = precisionProgress;
  const [elapsed, setElapsed] = useState<{
    startedAt: number;
    seconds: number;
  }>();
  useLayoutEffect(() => {
    if (
      startedAt === undefined ||
      counts.remaining ||
      elapsed?.startedAt === startedAt
    )
      return;
    setElapsed({ startedAt, seconds: (performance.now() - startedAt) / 1000 });
  }, [startedAt, counts.remaining, elapsed]);
  const scopePrefix = scanLimited ? '탐색 범위 내 ' : '';
  const outcome = errors
    ? `비교 오류 · ${errors}개 경로`
    : !rows.length
      ? scanLimited
        ? '탐색한 범위에 비교할 항목이 없습니다.'
        : '두 폴더에 비교할 항목이 없습니다.'
      : `차이 ${differences}개 · ${(elapsed?.seconds ?? 0).toFixed(1)}초 소요`;
  const precisionLabel = !matchesPath
    ? '정밀 비교 대기 · glob 패턴 오류'
    : !remaining
      ? outside
        ? total
          ? '정밀 비교 범위 처리 완료'
          : '범위 내 정밀 비교 대상 없음'
        : errors
          ? outcome
          : `${scopePrefix}정밀 비교 완료 · ${outcome}`
      : busy || transferring || preparing
        ? '정밀 비교 대기'
        : precisionProgress.running && !automaticPaused
          ? '정밀 비교 중'
          : '정밀 비교 중단';
  const syncApproval = useRef<SyncApprovalHandler>(null);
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
        {native && sharedFolder && (
          <span>공유 폴더 · 복구 가능한 휴지통 이동을 보장할 수 없습니다.</span>
        )}
        {native && (
          <RenameTools
            target={renameTarget}
            disabled={commandsBlocked || transferring || !comparisonBaseline}
            rename={rename}
            onPrepareChange={onPrepareChange}
            restoreFocus={restoreListFocus}
            selectRenamed={selectRenamed}
            renderTrigger={(renameCommand) => (
              <CopyTools
                selection={selection}
                renameCommand={renameCommand}
                trashUnavailable={sharedFolder}
                targets={targets}
                recursive={recursive}
                filtering={filtering}
                roots={roots}
                swapped={swapped}
                busy={busy}
                comparisonBaseline={comparisonBaseline}
                syncApproval={syncApproval}
                disabled={commandsBlocked || !comparisonBaseline}
                clear={() => {
                  anchor.current = null;
                  setSelection({ ...selection, paths: new Set() });
                }}
                restoreFocus={restoreListFocus}
                transferSlot={transferSlot}
                onTransferChange={onTransferChange}
                onPrepareChange={onPrepareChange}
                refresh={requestRefresh}
                refreshComparison={(recoveryBaseline) => {
                  if (commandsBlocked) return Promise.resolve(false);
                  setSpaceRevision((value) => value + 1);
                  return refresh({
                    beforeReplace: () => capturePosition(false),
                    recoveryBaseline,
                  });
                }}
                renderMenu={(commands) => (
                  <>
                    <FolderShortcutListener
                      active={active}
                      blocked={commandsBlocked}
                      beforeRun={cancelCollapse}
                      commands={{
                        [commands.copyShortcut]: commands.copy,
                        [commands.moveShortcut]: commands.move,
                        rename: renameCommand,
                        trash: commands.trash,
                        refresh: {
                          disabled: commandsBlocked || transferring,
                          run: () => void requestRefresh(),
                        },
                      }}
                    />
                    {renderEntryMenu(renameCommand, commands)}
                  </>
                )}
              />
            )}
          />
        )}
        <div className="folder-summary">
          <SyncPreview
            disabled={commandsBlocked || transferring}
            baseline={comparisonBaseline}
            onApprove={
              native
                ? (...args) => {
                    const approve = syncApproval.current;
                    if (!approve) throw Error('동기화를 등록할 수 없습니다.');
                    return approve(...args);
                  }
                : undefined
            }
            roots={swapped ? [rightRoot, leftRoot] : roots}
            shared={sharedFolder}
            snapshot={{
              rows,
              swapped,
              matchesPath:
                search && matchesPath
                  ? (path) =>
                      matchesPath(path) && searchKey(path).includes(search)
                  : matchesPath,
              partial,
              scanLimited,
              omitted: omittedPaths,
              failedPaths,
            }}
          />
          <input
            type="search"
            className="folder-search"
            placeholder="경로 검색"
            aria-label="파일명·폴더명·상대 경로 검색"
            title="대소문자 구분 없이 검색합니다. /와 &#92; 모두 경로 구분자로 사용합니다."
            value={query}
            onChange={(event) => changeSearch(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                query &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                changeSearch('');
              }
            }}
          />
          {native && (
            <button
              type="button"
              ref={refreshButton}
              aria-disabled={busy || preparing || transferring}
              title={folderCommandTitle(
                '새로 고침',
                'refresh',
                commandsBlocked || transferring,
              )}
              onClick={() => requestRefresh()}
            >
              새로 고침
            </button>
          )}
          <span className="folder-count">
            {visible.length} / {rows.length}개{partial && ' (준비된 목록)'}
          </span>
        </div>
      </div>
    </>
  );
  // Reuse row elements on status-only updates. If the projection or selection
  // changes, each row still compares only its own display props.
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
          <div
            role="list"
            className="virtual-rows"
            aria-label="폴더 비교 결과"
            style={{ height: visible.length * height }}
          >
            {indices.map((index) => {
              const row = visible.at(index)!;
              const displayStatus = comparisonStatus(
                row,
                partial,
                showMetadata,
              );
              const opened = currentProjection.expanded(row.path);
              const left = swapped ? 'right' : 'left';
              const right = swapped ? 'left' : 'right';
              const leftDir = Boolean(sourceFolder(row, left));
              const rightDir = Boolean(sourceFolder(row, right));
              const selectionEnabled = native || comparison === 'manual';
              const leftSource =
                selectionEnabled && (row.scan?.[left] || canSelect(row, left))
                  ? left
                  : undefined;
              const rightSource =
                selectionEnabled && (row.scan?.[right] || canSelect(row, right))
                  ? right
                  : undefined;
              const selectable = Boolean(leftSource || rightSource);
              const picked = selectable && selection.paths.has(row.path);
              return (
                <div
                  role="listitem"
                  key={row.path}
                  aria-setsize={visible.length}
                  aria-posinset={index + 1}
                  style={{ top: index * height }}
                >
                  <ComparisonRow
                    id={folderRowId(listId, row.path)}
                    path={row.path}
                    name={row.name}
                    depth={row.depth}
                    folder={row.folder}
                    expanded={row.children.length ? opened : undefined}
                    status={swapped ? opposite(displayStatus) : displayStatus}
                    error={row.error}
                    waiting={row.waiting}
                    scanning={row.scan !== undefined}
                    partial={partial && (row.folder || selectable)}
                    busy={busy && !partial && selectable}
                    current={selected === row.path}
                    setSelectedRow={setSelectedRow}
                    actions={rowActions}
                    leftSource={leftSource}
                    leftDir={leftDir}
                    leftBytes={
                      leftDir
                        ? (row.folderBytes?.[left] ?? null)
                        : row[left]?.size
                    }
                    leftModified={modifiedOn(row, left)}
                    leftPicked={picked && selection.side === leftSource}
                    rightSource={rightSource}
                    rightDir={rightDir}
                    rightBytes={
                      rightDir
                        ? (row.folderBytes?.[right] ?? null)
                        : row[right]?.size
                    }
                    rightModified={modifiedOn(row, right)}
                    rightPicked={picked && selection.side === rightSource}
                  />
                </div>
              );
            })}
          </div>
        )}
      </>
    ),
    [
      busy,
      comparison,
      filtered,
      currentProjection,
      indices,
      height,
      listId,
      partial,
      rowActions,
      selected,
      selection,
      setSelectedRow,
      setSort,
      showMetadata,
      sort,
      sortDirection,
      swapped,
      visible,
    ],
  );
  useVisibleFileTypeIcons(list, active, listContent);
  const folder = (
    <div className="folder" hidden={!active}>
      {toolbar}
      {active && differenceNavigation}
      <section
        className="list"
        ref={list}
        tabIndex={-1}
        aria-busy={filterPending}
        onFocusCapture={(event) =>
          rowWindow.setFocused(
            (event.target as HTMLElement).closest<HTMLElement>(
              '[data-row-path]',
            )?.dataset.rowPath,
          )
        }
        onKeyDown={(event) => {
          rowWindow.navigate(event);
          selectVisibleRows(event);
        }}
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
        {partial ? null : comparison !== 'automatic' ? (
          <div className="precision-progress">
            <span role="status">
              {scanLimited && '탐색 범위 내 · '}
              {comparisonLabels[comparison]} · 내용 동일 {counts.sameFiles}개 ·
              내용 다름 {counts.changedFiles}개 · 내용 미판정 {counts.remaining}
              개
              {outside > 0 &&
                ` · 범위 내 미판정 ${remaining}개 · 범위 밖 미판정 ${outside}개`}
              {completed > 0 && ` · 범위 내 정밀 판정 ${completed}개`}
              {(comparison === 'quick' || mode.startsWith('metadata-')) &&
                ` (메타데이터 일치 ${counts.metadataSame}개, 메타데이터 차이 ${counts.metadataDifferent}개)`}
              {errors > 0 && ` · 비교 오류 ${errors}개`}
            </span>
            {comparison === 'manual' && (
              <button
                type="button"
                aria-disabled={manualBlocked || !manualPaths.length}
                onClick={runManualPrecision}
              >
                선택 항목 정밀 비교
              </button>
            )}
          </div>
        ) : total > 0 || outside > 0 || !matchesPath ? (
          <div className="precision-progress">
            <span role="status">
              {precisionLabel}
              {total > 0 && ` · ${completed} / ${total}`}
              {remaining > 0 && ` · 남은 ${remaining}개`}
              {outside > 0 && ` · 범위 밖 미판정 ${outside}개`}
              {outside > 0 &&
                !remaining &&
                errors > 0 &&
                ` · 비교 오류 ${errors}개`}
            </span>
            {total > 0 && (
              <progress
                aria-label="정밀 비교 진행률"
                max={total}
                value={completed}
              />
            )}
            <button
              type="button"
              aria-disabled={automaticBlocked}
              onClick={() => {
                if (automaticBlocked) return;
                if (precisionProgress.running) toggleAutomatic();
                else void requestRefresh();
              }}
            >
              {remaining > 0 && !precisionProgress.running
                ? '정밀 비교 다시 시작'
                : automaticPaused
                  ? '자동 정밀 재개'
                  : '자동 정밀 일시중지'}
            </button>
          </div>
        ) : (
          <p role="status">
            {!remaining && rows.length && !errors
              ? `${scopePrefix}비교 완료 · `
              : ''}
            {outcome}
          </p>
        )}
      </div>
      {native && <div className="transfer-slot" ref={setTransferSlot} />}
    </div>
  );
  return (
    <>
      {folder}
      {!active && detailPath && differenceNavigation}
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
  const homeZones = useRef<HTMLDivElement>(null);
  const homeFocus = useRef<number | null>(null);
  const [initialRecent] = useState(loadRecent);
  const [recent, setRecent] = useState(initialRecent.items);
  const [recentWarning, setRecentWarning] = useState(initialRecent.warning);
  const sessionDialog = useRef<HTMLDialogElement>(null);
  const sessionLock = useRef(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessions, setSessions] = useState<ComparisonSession[] | null>(null);
  const [sessionName, setSessionName] = useState('');
  const [sessionSelection, selectSession] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [deletingSession, setDeletingSession] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failedPaths, setFailedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const [viewerNotice, setViewerNotice] = useState('');
  const viewerWork = useRef<AbortController | null>(null);
  const stopViewer = useCallback(() => {
    viewerWork.current?.abort();
    viewerWork.current = null;
  }, []);
  useLayoutEffect(() => stopViewer, [stopViewer]);
  const [swapped, setSwapped] = useState(false);
  const [key, setKey] = useState('');
  const detail = Boolean(viewer || key);
  const [error, fail] = useState('');
  const [pending, setPending] = useState<'compare' | 'refresh' | null>(null);
  const [initialProgress, setInitialProgress] = useState<
    ComparisonProgress | 'cancelled' | null
  >(null);
  const [partialRows, setPartialRows] = useState<Row[] | null>(null);
  const listingRows = rows ?? partialRows;
  const initialWork = useRef<AbortController | null>(null);
  const initialRegistration = useRef<Promise<void> | null>(null);
  const [scopeChanging, setScopeChanging] = useState(false);
  const stopInitialScan = useCallback(() => {
    setScopeChanging(false);
    initialWork.current?.abort();
    initialWork.current = null;
    setPartialRows(null);
  }, []);
  const busy = pending !== null || viewer?.phase === 'loading';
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
  const [automaticPaused, setAutomaticPaused] = useState(false);
  const { include, exclude, comparison } = settings;
  const matchesPath = useMemo(
    () => compilePathScope(include, exclude),
    [include, exclude],
  );
  useLayoutEffect(() => {
    precision.current?.setPolicy(comparison, automaticPaused, matchesPath);
  }, [rows, comparison, automaticPaused, matchesPath]);
  const [hover, setHover] = useState(-1);
  const generation = useRef(0);
  const baseline = useRef<string | null>(null);
  const initialFolders = !rows && !detail && pair[0]?.folder && pair[1]?.folder;
  const scanningFolders = initialFolders && pending === 'compare';
  // Keep the input zones available while opening files directly from home.
  const home = !rows && !initialFolders && viewer?.phase !== 'ready';
  const requestLeave = useCallback((action: () => void) => {
    if (transferLock.current) {
      fail(
        '전송 중이거나 대기 작업이 남아 있습니다. 전송을 마치고 대기열을 비운 뒤 나가세요.',
      );
      return;
    }
    if (
      saveLock.current ||
      pathLock.current ||
      patchLock.current !== null ||
      prepareLock.current ||
      sessionLock.current ||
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
      if (sessionDialog.current?.open) return;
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
      const path = await invoke<string | null>('choose_source').finally(() => {
        selecting.current = false;
      });
      const source = path ? await fromPath(path) : null;
      if (source && selectionRevision.current === revision)
        setSide(index, source);
    } catch (err) {
      if (selectionRevision.current === revision) fail(String(err));
    } finally {
      if (selectionRevision.current === revision) trigger.focus();
    }
  }

  const applyDrop = useCallback(
    (i: number, [first, second]: Source[]) => {
      if (transferLock.current || sessionDialog.current?.open) return;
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
    recoveryRequired?: boolean;
  };

  function applyFolderPatch(patch: FolderPatch, beforeReplace: () => void) {
    precision.current?.forget([
      ...patch.rows.map((row) => row.path),
      ...patch.removed,
      ...patch.errors.map(([path]) => path),
    ]);
    if (patch.comparisonId && precision.current) {
      precision.current.rebind(patch.comparisonId);
      precision.current.add(patch.rows);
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
      prepareLock.current ||
      patchLock.current !== null ||
      (action === 'open' && transferLock.current) ||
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
        deferPrecision: true,
      },
    );
    // Keep the preparation gate paused until old responses are discarded.
    if (!result.patch.comparisonId) stopPrecision();
    committed(result.path);
    applyFolderPatch(result.patch, () => {});
  };

  const scopeDialog = useRef<HTMLDialogElement>(null);
  const [scanScope, setScanScope] = useState<string[]>([]);
  const [omittedPaths, setOmittedPaths] = useState<readonly string[]>([]);

  function showFile(sources: Pair, path = '', fromDetail = false) {
    const route = resolveFileViewer(sources, path);
    if ('error' in route) return fail(route.error);
    const { format } = route;
    function open() {
      stopViewer();
      const controller = new AbortController();
      viewerWork.current = controller;
      const current = () =>
        viewerWork.current === controller && !controller.signal.aborted;
      const rememberPath = () =>
        configure((old) => ({ ...old, lastFile: path }));
      const [left, right] = sources;
      fail('');
      setViewerNotice('');
      setKey(path);
      setViewer({ phase: 'loading', label: format.label });
      if (fromDetail) rememberPath();
      let openedFormat = format;
      void openFileViewer(
        format,
        {
          sources,
          path,
          readOnly: Boolean(path && scanScope.length),
          signal: controller.signal,
        },
        (fallback) => {
          if (!current()) return;
          openedFormat = fallback;
          setViewer({ phase: 'loading', label: fallback.label });
        },
      )
        .then((View) => {
          if (!current()) return;
          setPicker(-1);
          setViewer({ phase: 'ready', View });
          if (path && !fromDetail) rememberPath();
          if (!path && left && right && openedFormat.rememberPair) {
            setRecent((items) =>
              remember(items, {
                pair: [left, right],
                settings: defaultSettings,
              }),
            );
          }
        })
        .catch((error) => {
          if (!current()) return;
          stopViewer();
          setViewer(null);
          // An unsuccessful move within detail still has a navigation target.
          if (!fromDetail) setKey('');
          fail(String(error));
        });
    }
    // Home selection has already passed the leave guard. List navigation has not.
    if (path) requestLeave(open);
    else open();
  }

  function showFolderFile(row: Row, fromDetail = false) {
    const [a, b] = pair;
    if (
      !rows ||
      !a ||
      !b ||
      busy ||
      (detail && !fromDetail) ||
      saveLock.current ||
      mutationLocked() ||
      pathLock.current
    )
      return;
    if (row.error) return fail(row.error);
    if (!row.left && !row.right) return;
    if (row.left_dir || row.right_dir) {
      return fail('폴더와 파일은 함께 비교할 수 없습니다.');
    }
    showFile([row.left ? a : null, row.right ? b : null], row.path, fromDetail);
  }

  async function run(
    a: Source,
    b: Source,
    refresh?: FolderRefresh & { swapped: boolean },
    replacementSide?: 0 | 1,
    scopeChange?: string[],
    session?: ComparisonSession,
  ) {
    const isPatch = refresh?.transferId !== undefined;
    const recoveryBaseline = refresh?.recoveryBaseline;
    const replacing = replacementSide !== undefined;
    if (
      patchLock.current !== null ||
      (!isPatch && !recoveryBaseline && mutationLocked()) ||
      (pathLock.current && !replacing) ||
      (recoveryBaseline &&
        (busy ||
          preparing ||
          prepareLock.current ||
          saveLock.current ||
          detail ||
          !rows ||
          a !== pair[0] ||
          b !== pair[1] ||
          baseline.current !== recoveryBaseline))
    )
      return;
    const id = ++generation.current;
    const startedAt = performance.now();
    const pinnedRefresh = Boolean(
      refresh &&
      !isPatch &&
      !recoveryBaseline &&
      (a.share || b.share || scanScope.length || scopeChange !== undefined),
    );
    const initial =
      a.folder && !replacing && !session && (!refresh || pinnedRefresh)
        ? new AbortController()
        : null;
    if (initial) {
      initialWork.current = initial;
      setInitialProgress({ id: '', phase: 'started' });
    }
    setScopeChanging(scopeChange !== undefined);
    if (scopeChange !== undefined) baseline.current = null;
    if (isPatch || recoveryBaseline) {
      patchLock.current = id;
      updatePrecisionGate();
      if (recoveryBaseline || refresh?.uncertain) stopPrecision();
    } else if (a.folder && !replacing && !session) {
      stopPrecision();
    }
    setPending(refresh ? 'refresh' : 'compare');
    // Keep existing feedback until a staged comparison is installed.
    if (!refresh && !session) fail('');
    try {
      if (a.folder) {
        if (refresh?.transferId !== undefined) {
          // Rust returns only the paths recorded for this single-use transfer.
          const patch = await invoke<FolderPatch>('refresh_transfer', {
            id: refresh.transferId,
            left: a.path,
            right: b.path,
            // Compare patched pairs through the live queue, not this IPC call.
            deferPrecision: true,
          });
          if (id !== generation.current) return false;
          const reliable =
            !patch.recoveryRequired &&
            !patch.errors.length &&
            !patch.rows.some((row) => row.error);
          if (!reliable) stopPrecision();
          applyFolderPatch(patch, refresh.beforeReplace);
          return reliable;
        }
        const reverse = !!refresh?.swapped;
        const [left, right] = reverse ? [b, a] : [a, b];
        const result = await (async () => {
          if (session)
            return invoke<Awaited<ReturnType<typeof startComparison>>>(
              'start_comparison',
              {
                left: left.path,
                right: right.path,
                scanExclusions: session.scope,
                session: true,
              },
            );
          if (recoveryBaseline)
            return invoke<Awaited<ReturnType<typeof startComparison>>>(
              'recover_transfer_comparison',
              {
                left: left.path,
                right: right.path,
                baseline: recoveryBaseline,
              },
            );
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
          const byPath = new Map<string, Row>();
          let rowsChanged = false;
          let latest: ComparisonProgress = { id: '', phase: 'started' };
          const current = () =>
            id === generation.current && !initial.signal.aborted;
          const discard = () => {
            if (frame !== undefined) window.cancelAnimationFrame(frame);
            frame = undefined;
            byPath.clear();
          };
          initial.signal.addEventListener('abort', discard, { once: true });
          try {
            return await startComparison(
              left,
              right,
              undefined,
              {
                signal: initial.signal,
                report: (event) => {
                  registered();
                  if (!current()) return;
                  if (latest.phase === 'metadata' && event.phase !== 'metadata')
                    return;
                  if (event.phase === 'scanning') {
                    const { entries, ...progress } = event;
                    if (!pinnedRefresh && entries?.length) {
                      if (mergeScanEntries(byPath, entries)) rowsChanged = true;
                    }
                    latest = progress;
                  } else if (event.phase === 'metadata') {
                    const { rows: batch, ...progress } = event;
                    if (!pinnedRefresh && batch?.length) {
                      for (const row of batch) byPath.set(row.path, row);
                      rowsChanged = true;
                    }
                    latest = progress;
                  } else {
                    latest = event;
                  }
                  if (frame !== undefined) return;
                  frame = window.requestAnimationFrame(() => {
                    frame = undefined;
                    if (!current()) return;
                    if (!rowsChanged) {
                      setInitialProgress(latest);
                      return;
                    }
                    rowsChanged = false;
                    // Keep the anchor snapshot and the corresponding commit together.
                    precisionView.current?.beforeBatch();
                    flushSync(() => {
                      setPartialRows([...byPath.values()]);
                      setInitialProgress(latest);
                    });
                  });
                },
              },
              pinnedRefresh,
              scopeChange ??
                (!refresh && scanScope.length ? scanScope : undefined),
            );
          } finally {
            initial.signal.removeEventListener('abort', discard);
            discard();
            registered();
          }
        })();
        if (id !== generation.current) {
          cancelComparison(result.id);
          return;
        }
        if (session) {
          stopPrecision();
          setInput({
            pair: [a, b],
            initialSettings: session.settings,
            installed: true,
          });
          configure(session.settings);
          setSort(session.sort ?? undefined);
          setSwapped(session.swapped);
          setScanScope(session.scope);
          setAutomaticPaused(false);
          stopViewer();
          setViewer(null);
          setKey('');
          setInitialProgress(null);
          setListingRevision((value) => value + 1);
          fail('');
        } else if (replacing) {
          stopPrecision();
          setInput((old) => ({ ...old, pair: [a, b], installed: true }));
          configure((old) => ({ ...old, lastFile: '' }));
          stopViewer();
          setViewer(null);
          setKey('');
          setListingRevision((value) => value + 1);
        }
        baseline.current = result.id;
        const omitted = result.omitted ?? [];
        setOmittedPaths(omitted);
        if (scopeChange !== undefined) setScanScope(scopeChange);
        const incomplete = new Set<string>();
        for (const key of omitted) {
          for (
            let end = key.indexOf('/');
            end >= 0;
            end = key.indexOf('/', end + 1)
          )
            incomplete.add(key.slice(0, end));
        }
        // Store rows in input order and preserve independently observed differences.
        const next =
          reverse || incomplete.size
            ? result.rows.map((entry): Row => {
                const row = reverse ? flipRow(entry) : entry;
                return incomplete.has(row.path) &&
                  (row.left_dir || row.right_dir)
                  ? {
                      ...row,
                      scopeIncomplete: true,
                      status: row.status === 'same' ? 'limited' : row.status,
                    }
                  : row;
              })
            : result.rows;
        refresh?.beforeReplace();
        if (initial) precisionView.current?.beforeBatch();
        if (refresh) fail('');
        // Even an empty queue can receive new pending pairs from a path patch.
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
            startTransition(() =>
              setRows((current) => current && applyVerdicts(current, verdicts)),
            );
          },
          () => {
            stopPrecision();
            fail(
              '정밀 비교 응답이 현재 요청과 일치하지 않습니다. 다시 비교하세요.',
            );
          },
        );
        updatePrecisionGate();
        setPrecisionProgress({ running: true, startedAt });
        setFailedPaths(new Set());
        setRows(next);
        return true;
      }
    } catch (e) {
      if (id === generation.current) {
        if (recoveryBaseline || session) throw e;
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
      if (id === generation.current) {
        setScopeChanging(false);
        setPending(null);
      }
    }
  }
  const selectedSession = sessions?.find(
    ({ name }) => name === sessionSelection,
  );
  const canSaveSession = Boolean(
    rows &&
    !detail &&
    pair.every((source) => source?.folder && !isShareSource(source)),
  );

  function openSessionDialog() {
    if (busy || mutationLocked() || pathLock.current || saveLock.current)
      return;
    setSessionError('');
    selectSession('');
    setSessionName('');
    setDeletingSession(false);
    try {
      setSessions(loadSessions());
    } catch (error) {
      setSessions(null);
      setSessionError(error instanceof Error ? error.message : String(error));
    }
    sessionDialog.current?.showModal();
  }

  async function sessionOperation(action: () => void | Promise<void>) {
    if (
      sessionLock.current ||
      mutationLocked() ||
      pathLock.current ||
      saveLock.current
    )
      return;
    sessionLock.current = true;
    setSessionBusy(true);
    setSessionError('');
    try {
      await action();
    } catch (error) {
      setSessionError(error instanceof Error ? error.message : String(error));
    } finally {
      sessionLock.current = false;
      setSessionBusy(false);
    }
  }

  function saveSession() {
    const [left, right] = pair;
    if (!sessions || !canSaveSession || !left || !right || busy) return;
    void sessionOperation(async () => {
      const entry = sessionSnapshot({
        name: sessionName,
        paths: [left.path, right.path],
        settings,
        swapped,
        sort: sort ?? null,
        scope: scanScope,
      });
      await validateSessionPaths(entry.paths);
      setSessions(addSession(entry));
      selectSession(entry.name);
      setSessionName(entry.name);
    });
  }

  function resumeSession(entry: ComparisonSession) {
    if (busy || sessionLock.current) return;
    requestLeave(() => {
      void sessionOperation(async () => {
        const [left, right] = await validateSessionPaths(entry.paths);
        selectionRevision.current++;
        if (await run(left, right, undefined, undefined, undefined, entry)) {
          setPicker(-1);
          sessionDialog.current?.close();
        }
      });
    });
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
    pathLock.current = true;
    setPathChanging(true);
    updatePrecisionGate();
    try {
      const source = await fromPath(path);
      if (!source.folder) throw Error('폴더 경로를 입력하세요.');
      await run(
        side === 0 ? source : a,
        side === 1 ? source : b,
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
    stopViewer();
    stopInitialScan();
    setInitialProgress(null);
    setSort(undefined);
    // A delayed patch from the previous pair must not block this scan or unlock a newer patch.
    patchLock.current = null;
    stopPrecision();
    setPrecisionProgress({ running: false });
    setPending(null);
    setRows(null);
    setViewer(null);
    setKey('');
    fail('');
    const [a, b] = pair;
    if (a || b) setViewerNotice('');
    if (!a || !b) {
      if ((a ?? b)?.folder === false) {
        const route = resolveFileViewer(pair);
        if ('error' in route) fail(route.error);
      }
      return;
    }
    if (!a.folder && !b.folder) return showFile(pair);
    const error = pairError(a, b);
    if (error) return fail(error);
    setAutomaticPaused(false);
    configure(
      initialSettings === defaultSettings
        ? { ...defaultSettings, comparison: settings.comparison }
        : initialSettings,
    );
    void run(a, b);
  }, [pair, initialSettings, installed, stopInitialScan, stopViewer]);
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
        await run(pair[0]!, pair[1]!, {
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
      setViewerNotice(
        viewer?.phase === 'loading'
          ? `${viewer.label} 읽기를 취소했습니다.`
          : '',
      );
      stopViewer();
      stopInitialScan();
      setInitialProgress(null);
      setPending(null);
      fail('');
      setViewer(null);
      setKey('');
      if (!detail || !rows) {
        selectionRevision.current++;
        homeFocus.current = pair[0] ? 0 : 1;
        stopPrecision();
        setSwapped(false);
        setRows(null);
        setInput({ pair: [null, null], initialSettings: defaultSettings });
        setPicker(-1);
        setHover(-1);
      }
    });
  }, [
    detail,
    pair,
    requestLeave,
    rows,
    stopInitialScan,
    stopPrecision,
    stopViewer,
    viewer,
  ]);
  useLayoutEffect(() => {
    if (!home || homeFocus.current === null) return;
    const triggers =
      homeZones.current?.querySelectorAll<HTMLButtonElement>('.zone-trigger');
    triggers?.[homeFocus.current]?.focus({ preventScroll: true });
    homeFocus.current = null;
  }, [home, pair]);
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      // Text Compare handles Escape in capture while its find widget is open.
      if (
        event.key !== 'Escape' ||
        document.querySelector('dialog[open]') ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing
      )
        return;
      if (home && (!detail || picker !== -1)) {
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
  }, [back, detail, home, picker]);
  const progressEvent =
    initialProgress === 'cancelled' ? null : initialProgress;
  const metadata = progressEvent?.phase === 'metadata' ? progressEvent : null;
  const discovered =
    progressEvent?.phase === 'scanning'
      ? progressEvent.left + progressEvent.right
      : 0;
  const View = viewer?.phase === 'ready' ? viewer.View : null;
  const singleFile =
    home &&
    !detail &&
    (!pair[0] || !pair[1]) &&
    (pair[0] ?? pair[1])?.folder === false;
  const feedback = (
    <>
      {viewer?.phase === 'loading' ? (
        <div className="precision-progress">
          <span role="status">{viewer.label} 읽는 중…</span>
          <button type="button" onClick={back}>
            {viewer.label} 읽기 취소
          </button>
        </div>
      ) : pending === 'compare' && !initialFolders ? (
        <div className="precision-progress">
          <span role="status">비교 중…</span>
        </div>
      ) : null}
      {pending === 'refresh' && initialWork.current && (
        <div className="precision-progress">
          <span role="status">
            {metadata
              ? `새로 고침 중 · ${metadata.completed} / ${metadata.total}`
              : `새로 고침 중 · 발견한 파일 ${discovered}개`}
          </span>
          <button
            type="button"
            onClick={() => {
              generation.current++;
              stopInitialScan();
              setInitialProgress(null);
              setPending(null);
            }}
          >
            새로 고침 취소
          </button>
        </div>
      )}
      {viewerNotice && <p role="status">{viewerNotice}</p>}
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
        {(!home || detail) && (
          <button
            type="button"
            aria-label="뒤로 가기"
            title="뒤로 가기"
            disabled={
              transferring ||
              savingText ||
              pathChanging ||
              patchLock.current !== null
            }
            onClick={back}
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
        )}
        Diffs
        <span className="spacer" />
        {singleFile && (
          <button
            type="button"
            onClick={() =>
              requestLeave(() => {
                selectionRevision.current++;
                setPicker(-1);
                showFile(pair);
              })
            }
          >
            단독 열기
          </button>
        )}
        {native && (
          <>
            <button
              type="button"
              disabled={
                busy || preparing || transferring || savingText || pathChanging
              }
              onClick={openSessionDialog}
            >
              비교 세션
            </button>
            <dialog
              ref={sessionDialog}
              className="session-dialog"
              aria-labelledby="comparison-session-title"
              onCancel={(event) => {
                if (sessionLock.current) event.preventDefault();
              }}
            >
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  saveSession();
                }}
              >
                <h2 id="comparison-session-title">비교 세션</h2>
                <label>
                  저장된 세션
                  <select
                    value={sessionSelection}
                    disabled={sessionBusy || !sessions?.length}
                    onChange={(event) => {
                      const name = event.target.value;
                      selectSession(name);
                      setSessionName(name);
                      setSessionError('');
                      setDeletingSession(false);
                    }}
                  >
                    <option value="">
                      {sessions?.length ? '세션 선택' : '저장된 세션 없음'}
                    </option>
                    {sessions?.map(({ name }) => (
                      <option key={name}>{name}</option>
                    ))}
                  </select>
                </label>
                <label>
                  세션 이름
                  <input
                    value={sessionName}
                    maxLength={sessionNameLimit}
                    disabled={
                      sessionBusy ||
                      !sessions ||
                      (!canSaveSession && !selectedSession)
                    }
                    onChange={(event) => setSessionName(event.target.value)}
                  />
                </label>
                {!canSaveSession && (
                  <p>
                    탐색을 마친 로컬 폴더 비교 목록에서만 새 세션을 저장할 수
                    있습니다.
                  </p>
                )}
                {sessionError && <p role="alert">{sessionError}</p>}
                {sessionBusy && <p role="status">비교 세션 처리 중…</p>}
                {deletingSession && (
                  <p>선택한 세션만 삭제하며 실제 파일은 변경하지 않습니다.</p>
                )}
                <div className="session-actions">
                  <button
                    type="submit"
                    disabled={sessionBusy || !sessions || !canSaveSession}
                  >
                    새 세션 저장
                  </button>
                  <button
                    type="button"
                    disabled={sessionBusy || !selectedSession}
                    onClick={() => {
                      if (selectedSession) resumeSession(selectedSession);
                    }}
                  >
                    불러오기
                  </button>
                  <button
                    type="button"
                    disabled={
                      sessionBusy || !selectedSession || deletingSession
                    }
                    onClick={() => {
                      if (!selectedSession) return;
                      void sessionOperation(() => {
                        setSessions(
                          renameSession(selectedSession.name, sessionName),
                        );
                        selectSession(sessionName.trim());
                        setSessionName(sessionName.trim());
                      });
                    }}
                  >
                    이름 변경
                  </button>
                  <button
                    type="button"
                    disabled={sessionBusy || !selectedSession}
                    onClick={() => {
                      if (!selectedSession) return;
                      if (!deletingSession) {
                        setDeletingSession(true);
                        return;
                      }
                      void sessionOperation(() => {
                        setSessions(removeSession(selectedSession.name));
                        selectSession('');
                        setSessionName('');
                        setDeletingSession(false);
                      });
                    }}
                  >
                    {deletingSession ? '삭제 확인' : '삭제'}
                  </button>
                  <button
                    type="button"
                    disabled={sessionBusy}
                    onClick={() => sessionDialog.current?.close()}
                  >
                    닫기
                  </button>
                </div>
              </form>
            </dialog>
          </>
        )}
        {native && !detail && (
          <>
            <button
              type="button"
              title="폴더 탐색 범위"
              aria-label="폴더 탐색 범위"
              disabled={
                busy ||
                preparing ||
                transferring ||
                pathChanging ||
                scopeChanging
              }
              onClick={() => {
                const dialog = scopeDialog.current;
                dialog?.querySelector('form')?.reset();
                dialog?.querySelector('textarea')?.setCustomValidity('');
                dialog?.showModal();
              }}
            >
              <FolderSearch size={15} aria-hidden="true" />
            </button>
            <dialog ref={scopeDialog} aria-labelledby="scan-scope-title">
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (
                    busy ||
                    mutationLocked() ||
                    pathLock.current ||
                    saveLock.current
                  )
                    return;
                  const field = event.currentTarget.elements.namedItem('paths');
                  if (!(field instanceof HTMLTextAreaElement)) return;
                  const paths = [
                    ...new Set(
                      field.value
                        .split(/\r?\n/)
                        .map((line) => line.trim())
                        .filter(Boolean),
                    ),
                  ].sort();
                  if (!validScanScope(paths)) {
                    field.setCustomValidity(
                      '탐색 제외에는 /로 구분한 정확한 상대 경로를 입력하세요.',
                    );
                    field.reportValidity();
                    return;
                  }
                  scopeDialog.current?.close();
                  if (paths.join('\n') === scanScope.join('\n')) return;
                  if (!rows || !pair[0] || !pair[1]) {
                    setScanScope(paths);
                    return;
                  }
                  void run(
                    pair[0],
                    pair[1],
                    {
                      swapped,
                      beforeReplace: () => {},
                    },
                    undefined,
                    paths,
                  );
                }}
              >
                <h2 id="scan-scope-title">폴더 탐색 범위</h2>
                <p>
                  양쪽 루트 기준의 정확한 경로를 한 줄에 하나씩 입력하세요. 예:
                  .git, node_modules, app/dist. 대소문자를 구분하며 같은 경로의
                  파일과 하위 항목도 제외합니다. 비우면 전체를 탐색합니다.
                </p>
                <p>
                  비교 세션에 저장하지 않은 범위는 이번 실행에만 적용됩니다.
                  제한 비교는 읽기 전용입니다.
                </p>
                <label>
                  탐색 제외 경로
                  <textarea
                    name="paths"
                    key={scanScope.join('\n')}
                    defaultValue={scanScope.join('\n')}
                    onInput={(event) =>
                      event.currentTarget.setCustomValidity('')
                    }
                  />
                </label>
                <button
                  type="button"
                  onClick={() => scopeDialog.current?.close()}
                >
                  취소
                </button>
                <button type="submit">
                  {rows ? '범위 적용 및 다시 탐색' : '범위 적용'}
                </button>
              </form>
            </dialog>
            {scopeChanging ? (
              <span role="status">
                변경한 탐색 범위 확인 중 · 이전 결과는 갱신 대기
              </span>
            ) : scanScope.length > 0 ? (
              <span role="status">
                탐색 범위 제한 · 읽기 전용
                {rows &&
                  ` · 생략 경로 ${omittedPaths.length}개 · 집계는 탐색한 범위 기준`}
              </span>
            ) : null}
          </>
        )}
        {!native && rows && !detail && (
          <span>
            브라우저에서는 운영체제의 폴더 열거 범위를 제한할 수 없습니다.
          </span>
        )}
        {(home || initialFolders || (rows && !detail)) && (
          <select
            aria-label="폴더 비교 방식"
            value={settings.comparison}
            disabled={Boolean(
              rows && (busy || preparing || transferring || pathChanging),
            )}
            onChange={(event) => {
              const comparison = event.target.value;
              if (
                comparison === 'quick' ||
                comparison === 'automatic' ||
                comparison === 'manual'
              )
                configure((previous) => ({ ...previous, comparison }));
            }}
          >
            <option value="quick">{comparisonLabels.quick}</option>
            <option value="automatic">{comparisonLabels.automatic}</option>
            <option value="manual">{comparisonLabels.manual}</option>
          </select>
        )}
        {!home && (
          <>
            <button
              type="button"
              disabled={
                transferring ||
                preparing ||
                savingText ||
                pathChanging ||
                scanningFolders ||
                patchLock.current !== null
              }
              onClick={() => {
                if (!mutationLocked() && !pathLock.current && !saveLock.current)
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
          <div className="zones" ref={homeZones}>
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
                    selectionRevision.current++;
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
                            const revision = ++selectionRevision.current;
                            void pick(folder)
                              .then((source) => {
                                if (
                                  source &&
                                  selectionRevision.current === revision
                                )
                                  setSide(i, source);
                              })
                              .catch((err) => {
                                if (selectionRevision.current === revision)
                                  fail(String(err));
                              });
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
                            selectionRevision.current++;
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
            const path = source
              ? key
                ? `${source.path}/${key}`
                : source.path
              : '파일 없음';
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
      {detail && !home && feedback}
      {listingRows && (
        <Listing
          key={listingRevision}
          roots={[pair[0]!.path, pair[1]!.path]}
          comparisonBaseline={scanScope.length ? null : baseline.current}
          scanLimited={scanScope.length > 0}
          omittedPaths={omittedPaths}
          sharedFolder={Boolean(pair[0]?.share || pair[1]?.share)}
          rows={listingRows}
          partial={!rows}
          failedPaths={failedPaths}
          active={!detail}
          detailPath={key || undefined}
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
          matchesPath={matchesPath}
          automaticPaused={automaticPaused}
          toggleAutomatic={() => setAutomaticPaused((paused) => !paused)}
          requestPrecision={(paths) => precision.current?.request(paths)}
          rename={renameEntry}
          preparing={preparing}
          inspectEntry={inspectEntry}
          feedback={rows && !detail ? feedback : null}
          refresh={async (options) =>
            (await run(pair[0]!, pair[1]!, { swapped, ...options })) === true
          }
          show={showFolderFile}
        />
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
      {View && (
        <View
          swapped={swapped}
          reportDirty={reportDirty}
          back={back}
          saveFile={saveFile}
        />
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
