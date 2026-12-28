import TrashTools from './TrashTools';
import TransferQueue, { type WaitingTransfer } from './TransferQueue';
import { folderCommandTitle, folderShortcutPlatform } from './FolderShortcuts';
import TransferNotice, {
  type TransferReport,
  type TransferResult,
} from './TransferNotice';
import TransferProgress, {
  capacityParts,
  spaceLabel,
  transferPercent,
  type Progress,
  type TransferControlChange,
} from './TransferProgress';
import { createTransferEstimate } from './transferEstimate';
import { useTransferTaskbar } from './transferTaskbar';
import { Channel, invoke } from '@tauri-apps/api/core';
import {
  useCallback,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import type { SyncApprovalHandler } from './SyncPreview';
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
type Plan = { id: number | string | null; files: Choice[]; reason?: string };
type Review = Plan & { available: number | null };
type Request = Omit<WaitingTransfer, 'reason'> & {
  baseline: string;
  reviewed: boolean;
  replacing?: true;
  expected?: Choice[];
  selected: string[];
  recursive: boolean;
  filtering: boolean;
};
type Job = Request & {
  plan: Plan;
  approved: string[];
  available: number | null | undefined;
  total: number;
  count: number;
  includesFolders: boolean;
  reason?: string;
};

type TransferMeasurement = { total: number; progress?: Progress };
type Execution =
  | { phase: 'preparing' }
  | (TransferMeasurement & {
      phase: 'active';
      run: symbol;
      id: number;
      count: number;
      moving: boolean;
      trash: boolean;
      includesFolders: boolean;
      paused: boolean;
      estimate?: string;
      onControl: (change: TransferControlChange) => void;
    })
  | (TransferMeasurement & {
      phase: 'settled';
      report: TransferReport;
      failed: boolean;
      stopped: boolean;
    });

function releaseReview(id: Plan['id'] | undefined) {
  if (typeof id === 'string') {
    // A refresh or activation can already have invalidated the ticket.
    void invoke('cancel_transfer_review', { id }).catch(() => {});
  }
}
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
const reviewAfterRecovery = '새 목록 기준으로 전송 범위를 재확인하세요.';

function sameScope(expected: Choice[], files: Choice[]) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  return (
    files.length === expected.length &&
    byPath.size === files.length &&
    expected.every(({ path, target, directory }) => {
      const file = byPath.get(path);
      return file && file.target === target && !!file.directory === !!directory;
    })
  );
}

export default function CopyTools({
  selection,
  renameCommand,
  trashUnavailable,
  targets,
  recursive,
  filtering,
  roots,
  swapped,
  busy,
  comparisonBaseline,
  syncApproval,
  clear,
  refresh,
  refreshComparison,
  restoreFocus,
  transferSlot,
  onTransferChange,
  onPrepareChange,
  disabled,
  renderMenu,
}: {
  selection: Selection;
  renameCommand: MenuCommand;
  trashUnavailable: boolean;
  targets: string[];
  recursive: boolean;
  filtering: boolean;
  roots: [string, string];
  swapped: boolean;
  busy: boolean;
  comparisonBaseline: string | null;
  syncApproval: Ref<SyncApprovalHandler>;
  clear: () => void;
  refresh: (id: number, uncertain?: boolean) => Promise<boolean>;
  refreshComparison: (baseline: string) => Promise<boolean>;
  restoreFocus: () => void;
  transferSlot: HTMLDivElement | null;
  onTransferChange: (active: boolean) => void;
  onPrepareChange: (active: boolean) => void;
  disabled: boolean;
  renderMenu: (commands: TransferCommands) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState<Request>();
  const requestGate = useRef(false);
  const confirming = useRef(false);
  const [saving, setSaving] = useState(false);
  const nextKey = useRef(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [paused, setPaused] = useState<string>();
  const [recovery, setRecovery] = useState<{
    baseline: string;
    error?: string;
  }>();
  const recoveryBaseline = useRef<string | undefined>(undefined);
  const recoveryGate = useRef(false);
  const [recovering, setRecovering] = useState(false);
  const needsRecovery = !!recovery && recovery.baseline === comparisonBaseline;
  const runner = useRef(false);
  const [running, setRunning] = useState(false);
  const locked = useRef(false);
  const operation = request?.action;
  const [execution, setExecution] = useState<Execution>();
  const transfer = execution?.phase === 'active' ? execution : undefined;
  const settled = execution?.phase === 'settled' ? execution : undefined;
  const measurement = transfer ?? settled;
  const percent = measurement
    ? transferPercent(
        measurement.total,
        measurement.progress,
        transfer?.moving ?? settled?.report.operation === '이동',
      )
    : undefined;
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Plan>();
  const [available, setAvailable] = useState<number | null>();
  const [reports, setReports] = useState<TransferReport[]>([]);
  const dismissReport = useCallback(
    () => setReports((items) => items.slice(1)),
    [],
  );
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
    const inputs = {
      from: request.from,
      to: request.to,
      paths: request.paths,
      ...(request.action === '이동' ? { moving: true } : {}),
    };
    const preparation = request.reviewed
      ? invoke<Review>('prepare_transfer_review', {
          ...inputs,
          baseline: request.baseline,
        })
      : invoke<Plan>('prepare_copy', inputs);
    void preparation.then(
      (data) => {
        if (!valid) {
          releaseReview(data.id);
          return;
        }
        if (request.expected && !sameScope(request.expected, data.files)) {
          releaseReview(data.id);
          setError(
            '등록한 원본 유형 또는 대상 경로가 달라졌습니다. 이 작업을 제거하세요.',
          );
          return;
        }
        setPlan(data);
        if ('available' in data) setAvailable(data.available as number | null);
        if (
          typeof data.id === 'number' &&
          data.files.some((file) => file.changed)
        )
          void refresh(data.id);
      },
      (reason) => {
        if (valid) setError(String(reason));
      },
    );
    if (!request.reviewed) {
      void invoke<number>('available_space', { path: request.to }).then(
        (bytes) => {
          if (valid) setAvailable(bytes);
        },
        () => {
          if (valid) setAvailable(null);
        },
      );
    }
    return () => {
      valid = false;
      modal.close();
    };
  }, [request]);

  function selectConflicts() {
    setOverwrite(new Set(conflicts.map(({ path }) => path)));
  }
  function close() {
    dialog.current?.close();
    requestGate.current = false;
    onPrepareChange(false);
    setRequest(undefined);
    setError('');
    setPlan(undefined);
    setAvailable(undefined);
    setOverwrite(new Set());
  }
  function cancel() {
    if (confirming.current) return;
    releaseReview(plan?.id);
    if (
      !request?.reviewed &&
      operation &&
      plan?.files.some((file) => file.changed)
    ) {
      setReports([
        {
          operation,
          results: plan.files
            .filter((file) => file.changed)
            .map(({ path, error }) => ({ path, error, status: 'detected' })),
        },
      ]);
    }
    close();
    restoreFocus();
  }

  const deferred = Boolean(
    request?.reviewed && !request.replacing && plan?.reason,
  );
  const canConfirm =
    !busy &&
    !saving &&
    !needsRecovery &&
    !!plan &&
    (deferred || (plan.id !== null && count > 0));
  async function register() {
    if (
      !request ||
      !plan ||
      !canConfirm ||
      confirming.current ||
      recoveryBaseline.current === request.baseline ||
      !requestGate.current
    )
      return;
    confirming.current = true;
    setSaving(true);
    const approved = [...overwrite];
    let reason = plan.reason;
    if (typeof plan.id === 'string') {
      try {
        await invoke('approve_transfer_review', {
          id: plan.id,
          overwrite: approved,
        });
      } catch (error) {
        releaseReview(plan.id);
        reason = String(error);
      }
    }
    if (!locked.current) {
      locked.current = true;
      onTransferChange(true);
    }
    const job: Job = {
      ...request,
      plan,
      approved,
      available,
      total,
      count,
      includesFolders: folderCount > 0,
      reason,
    };
    setJobs((items) =>
      request.replacing
        ? items.map((item) => (item.key === job.key ? job : item))
        : [...items, job],
    );
    close();
    restoreFocus();
    confirming.current = false;
    setSaving(false);
  }

  const registerSync: SyncApprovalHandler = async (
    baseline,
    displayed,
    entries,
    signal,
  ) => {
    const currentRoots = swapped ? [roots[1], roots[0]] : roots;
    if (
      signal.aborted ||
      disabled ||
      busy ||
      requestGate.current ||
      runner.current ||
      locked.current ||
      needsRecovery ||
      baseline !== comparisonBaseline ||
      displayed.some((root, index) => root !== currentRoots[index])
    )
      throw Error('동기화 범위를 다시 확인하세요.');

    requestGate.current = true;
    onPrepareChange(true);
    const tickets: string[] = [];
    const batch: Job[] = [];
    const directions = [
      ['left', 'copy'],
      ['right', 'copy'],
      ['left', 'trash'],
      ['right', 'trash'],
    ] as const;
    try {
      for (const [side, sync] of directions) {
        const mirrorTrash = sync === 'trash';
        const group = entries.filter((entry) =>
          mirrorTrash
            ? entry.action === 'delete' && entry.target === side
            : (entry.action === 'create' || entry.action === 'overwrite') &&
              entry.from === side,
        );
        if (!group.length) continue;
        const paths = group.map((entry) => entry.path);
        const expected = new Map(group.map((entry) => [entry.path, entry]));
        const fromIndex = side === 'left' ? 0 : 1;
        const [from, to] = [displayed[fromIndex], displayed[1 - fromIndex]];
        const plan = await invoke<Review>('prepare_transfer_review', {
          baseline,
          from,
          to,
          paths,
          sync: true,
          mirrorTrash,
        });
        if (typeof plan.id === 'string') tickets.push(plan.id);
        if (signal.aborted) return;
        if (
          typeof plan.id !== 'string' ||
          plan.reason ||
          plan.files.length !== group.length ||
          new Set(plan.files.map((file) => file.path)).size !== group.length ||
          plan.files.some((file) => {
            const entry = expected.get(file.path);
            return (
              !entry ||
              !!file.error ||
              !!file.changed ||
              file.target !== entry.path ||
              !!file.directory !== entry.folder ||
              file.exists !== (entry.action === 'overwrite') ||
              file.size !== entry.bytes
            );
          })
        )
          throw Error(
            '미리 본 범위와 검토 결과가 다릅니다. 목록을 갱신하고 다시 확인하세요.',
          );
        const approved = group
          .filter((entry) => entry.action === 'overwrite')
          .map((entry) => entry.path);
        const total = mirrorTrash
          ? 0
          : plan.files.reduce((sum, file) => sum + file.size, 0);
        if (plan.available != null && total > plan.available)
          throw Error('대상의 여유 공간이 부족합니다.');
        await invoke('approve_transfer_review', {
          id: plan.id,
          overwrite: approved,
        });
        if (signal.aborted) return;
        batch.push({
          key: ++nextKey.current,
          action: '복사',
          sync,
          destination: (mirrorTrash ? fromIndex === 0 : fromIndex === 1)
            ? '왼쪽'
            : '오른쪽',
          from,
          to,
          paths,
          baseline,
          plan,
          approved,
          total,
          available: plan.available,
          count: paths.length,
          includesFolders: group.some((entry) => entry.folder),
          reviewed: true,
          recursive: true,
          filtering,
          selected: paths,
        });
      }
      if (!batch.length) return;
      locked.current = true;
      onTransferChange(true);
      setJobs(batch);
      tickets.length = 0;
    } finally {
      for (const id of tickets) releaseReview(id);
      requestGate.current = false;
      onPrepareChange(false);
    }
  };
  useImperativeHandle(syncApproval, () => registerSync);

  function stopSync(job: Job, paths: string[], error?: string) {
    const recheck =
      '남은 동기화 범위를 확인하세요. 다시 실행하려면 이 대기 작업을 제거하고 새 계획을 승인하세요.';
    const remaining = new Set(paths);
    for (const item of jobs) if (item.sync) releaseReview(item.plan.id);
    setJobs((items) => {
      const waiting = items.map((item) =>
        item.sync
          ? { ...item, reason: recheck, plan: { ...item.plan, id: null } }
          : item,
      );
      if (!paths.length) return waiting;
      return [
        {
          ...job,
          paths,
          approved: job.approved.filter((path) => remaining.has(path)),
          plan: {
            id: null,
            files: job.plan.files.filter((file) => remaining.has(file.path)),
          },
          reason: error ? `${error} ${recheck}` : recheck,
        },
        ...waiting,
      ];
    });
    setPaused(recheck);
  }

  async function runJob(job: Job, baseline: string) {
    setExecution({ phase: 'preparing' });
    let id: number;
    try {
      if (typeof job.plan.id === 'number') {
        id = job.plan.id;
        setReports((items) => items.filter((item) => item.keep));
      } else {
        const activated = await invoke<{
          id: number;
          required: number;
          available: number | null;
        }>('activate_transfer_review', { id: job.plan.id });
        const before = job.available;
        const now = activated.available;
        if (
          activated.required !== job.total ||
          (before == null) !== (now == null) ||
          (now != null &&
            now < activated.required &&
            (before == null || now < before))
        )
          throw Error(
            '대상 용량 또는 여유 공간이 달라졌습니다. 다시 확인하세요.',
          );
        id = activated.id;
      }
    } catch (error) {
      releaseReview(job.plan.id);
      setExecution(undefined);
      if (job.sync) {
        stopSync(job, job.paths, String(error));
        recoveryBaseline.current = baseline;
        setRecovery({ baseline });
      } else {
        setJobs((items) => [{ ...job, reason: String(error) }, ...items]);
      }
      return;
    }

    const run = Symbol();
    const moving = job.action === '이동';
    const meter = createTransferEstimate(job.total, moving, job.count);
    let receiving = true;
    let controlPending = false;
    let epoch = 0;
    let paused = false;
    let cancelled = false;
    setExecution({
      phase: 'active',
      run,
      id,
      total: job.total,
      count: job.count,
      moving,
      trash: job.sync === 'trash',
      includesFolders: job.includesFolders,
      paused: false,
      onControl(change) {
        if (!receiving) return;
        controlPending = change.pending;
        if (!change.pending && change.epoch !== undefined) {
          epoch = change.epoch;
          if (change.action === 'cancel') cancelled = true;
          else paused = change.action === 'pause';
        }
        meter.reset();
        const isPaused = paused;
        setExecution((current) =>
          current?.phase === 'active' &&
          current.run === run &&
          (current.paused !== isPaused || current.estimate !== undefined)
            ? { ...current, paused: isPaused, estimate: undefined }
            : current,
        );
      },
    });
    const progress = new Channel<Progress>((update) => {
      if (!receiving) return;
      const estimate =
        controlPending || paused || cancelled
          ? undefined
          : meter.observe(update, epoch);
      setExecution((current) => {
        if (current?.phase !== 'active' || current.run !== run) return current;
        const last = current.progress;
        if (
          last?.index === update.index &&
          last.path === update.path &&
          last.bytes === update.bytes &&
          last.committed === update.committed &&
          current.estimate === estimate
        )
          return current;
        return { ...current, progress: update, estimate };
      });
    });
    let results: TransferResult[];
    let uncertain = false;
    try {
      const outcomes = await invoke<TransferResult[]>('execute_copy', {
        progress,
        id,
        overwrite: job.approved,
      });
      const byPath = new Map(outcomes.map((item) => [item.path, item]));
      uncertain = job.plan.files.some(
        ({ path, error }) => !error && !byPath.has(path),
      );
      results = job.plan.files.map(
        ({ path, error, changed }) =>
          byPath.get(path) ?? {
            path,
            changed,
            error: error || '결과를 확인할 수 없습니다.',
            status: changed ? 'skipped' : 'failed',
          },
      );
    } catch (error) {
      // A rejected invocation does not prove that native execution never wrote.
      uncertain = true;
      results = job.plan.files.map((file) => ({
        path: file.path,
        changed: file.changed,
        status: 'failed',
        error: file.error || `결과를 확인할 수 없습니다: ${String(error)}`,
      }));
    } finally {
      receiving = false;
    }
    const report: TransferReport = {
      operation: job.sync === 'trash' ? '휴지통 이동' : job.action,
      results,
      keep: !!job.sync,
    };
    const failed = results.some((item) => item.status === 'failed');
    const stopped =
      failed ||
      results.some(
        (item) =>
          item.status === 'cancelled' ||
          item.changed ||
          (job.sync && item.status === 'skipped'),
      );
    setReports((items) => [...items, report]);
    if (
      transferSlot?.querySelector('.transfer')?.contains(document.activeElement)
    )
      restoreFocus();
    setExecution((current) =>
      current?.phase === 'active' && current.run === run
        ? {
            phase: 'settled',
            total: current.total,
            progress: current.progress,
            report,
            failed,
            stopped,
          }
        : current,
    );
    const refreshed = await refresh(id, uncertain).catch(() => false);
    if (job.sync && (stopped || !refreshed || uncertain)) {
      const remaining = results.filter(
        (item) =>
          !item.published &&
          item.status !== 'copied' &&
          item.status !== 'trashed',
      );
      stopSync(
        job,
        remaining.map((item) => item.path),
      );
    }
    if (!refreshed || uncertain) {
      recoveryBaseline.current = baseline;
      setRecovery({ baseline });
      if (!job.sync) setPaused(undefined);
    } else if (stopped && !job.sync) {
      setPaused(
        '이전 전송이 실패했거나 취소되었습니다. 결과를 확인한 뒤 대기열을 계속하세요.',
      );
    }
  }

  useLayoutEffect(() => {
    if (!needsRecovery) return;
    releaseReview(plan?.id);
    const stale = new Set(
      jobs.filter(
        (job) =>
          !job.sync &&
          (job.plan.id !== null || job.reason !== reviewAfterRecovery),
      ),
    );
    if (!stale.size) return;
    for (const job of stale) releaseReview(job.plan.id);
    setJobs((items) =>
      items.map((job) =>
        stale.has(job)
          ? {
              ...job,
              expected: job.expected ?? job.plan.files,
              plan: { files: job.plan.files, id: null },
              approved: [],
              reason: reviewAfterRecovery,
            }
          : job,
      ),
    );
  }, [jobs, needsRecovery, plan?.id]);

  async function recover(trigger: HTMLButtonElement) {
    if (
      !needsRecovery ||
      !comparisonBaseline ||
      blocked ||
      runner.current ||
      requestGate.current ||
      recoveryGate.current
    )
      return;
    recoveryGate.current = true;
    setRecovering(true);
    try {
      if (!(await refreshComparison(comparisonBaseline)))
        throw Error('목록을 다시 확인하지 못했습니다.');
      if (document.activeElement === trigger) restoreFocus();
      recoveryBaseline.current = undefined;
      setRecovery(undefined);
      setPaused('새 목록에서 대기 작업을 재확인하거나 제거한 뒤 계속하세요.');
    } catch (reason) {
      setRecovery({ baseline: comparisonBaseline, error: String(reason) });
    } finally {
      recoveryGate.current = false;
      setRecovering(false);
    }
  }

  const unacknowledgedFailure =
    settled?.failed && reports.includes(settled.report);
  const waitingForUser =
    jobs.length > 0 &&
    Boolean(
      needsRecovery ||
      paused ||
      jobs[0].reason ||
      (running && settled?.stopped),
    );
  const taskbarStatus = transfer
    ? transfer.paused
      ? 'paused'
      : percent === undefined
        ? 'indeterminate'
        : 'normal'
    : unacknowledgedFailure
      ? 'error'
      : waitingForUser
        ? 'paused'
        : execution?.phase === 'preparing'
          ? 'indeterminate'
          : 'none';
  useTransferTaskbar(
    taskbarStatus,
    transfer || unacknowledgedFailure ? percent : undefined,
  );

  function clearSettledTransfer() {
    setExecution((current) =>
      current?.phase === 'settled' ? undefined : current,
    );
  }

  useLayoutEffect(() => {
    if (runner.current || requestGate.current) return;
    const job = jobs[0];
    if (!job) {
      if (locked.current) {
        locked.current = false;
        onTransferChange(false);
      }
      if (paused) setPaused(undefined);
      return;
    }
    if (busy || paused || needsRecovery || job.reason || !comparisonBaseline)
      return;
    runner.current = true;
    setRunning(true);
    setJobs((items) => items.slice(1));
    void runJob(job, comparisonBaseline).finally(() => {
      runner.current = false;
      setRunning(false);
    });
  });

  const blocked = disabled || busy || !!request;
  const selectedCount = selection.paths.size;
  const cannotTransfer =
    blocked ||
    needsRecovery ||
    jobs.some((job) => job.sync) ||
    (running &&
      !!execution &&
      execution.phase === 'active' &&
      execution.trash) ||
    !selectedCount ||
    !targets.length;
  function open(next: Request) {
    requestGate.current = true;
    onPrepareChange(true);
    setRequest(next);
  }
  function start(action: '복사' | '이동') {
    if (cannotTransfer || requestGate.current || !comparisonBaseline) return;
    open({
      key: ++nextKey.current,
      action,
      paths: [...new Set(targets)],
      selected: [...selection.paths],
      recursive,
      filtering,
      from,
      to,
      destination,
      baseline: comparisonBaseline,
      reviewed: locked.current,
    });
  }
  function review(key: number) {
    const job = jobs.find((item) => item.key === key);
    if (
      !job?.reason ||
      blocked ||
      needsRecovery ||
      recoveryGate.current ||
      requestGate.current ||
      !comparisonBaseline
    )
      return;
    releaseReview(job.plan.id);
    open({
      ...job,
      baseline: comparisonBaseline,
      reviewed: true,
      replacing: true,
    });
  }
  function remove(key?: number) {
    if (requestGate.current || recoveryGate.current) return;
    const removing =
      key === undefined ? jobs : jobs.filter((item) => item.key === key);
    for (const item of removing) releaseReview(item.plan.id);
    if (removing.length === jobs.length) {
      clearSettledTransfer();
      restoreFocus();
    }
    setJobs((items) =>
      key === undefined ? [] : items.filter((item) => item.key !== key),
    );
  }
  function reorder(key: number, offset: -1 | 1) {
    if (needsRecovery || recoveryGate.current) return;
    setJobs((items) => {
      const index = items.findIndex((item) => item.key === key);
      const next = index + offset;
      if (index < 0 || next < 0 || next >= items.length) return items;
      if (items[index].reason || items[next].reason) return items;
      const reordered = [...items];
      [reordered[index], reordered[next]] = [reordered[next], reordered[index]];
      return reordered;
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
        disabled={
          blocked ||
          running ||
          jobs.length > 0 ||
          trashUnavailable ||
          !folderShortcutPlatform
        }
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
              {!trashUnavailable && (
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
            {transfer && (
              <TransferProgress
                key={transfer.id}
                {...transfer}
                percent={percent}
              />
            )}
            {running && !transfer && (
              <p role="status">전송 확인 또는 목록 갱신 중…</p>
            )}
            {needsRecovery && (
              <div className="transfer-queue">
                <p role="status">
                  {recovering
                    ? '목록 다시 확인 중…'
                    : '이전 전송의 결과 또는 변경 경로를 확인하지 못했습니다.'}
                </p>
                {recovery.error && <p role="alert">{recovery.error}</p>}
                <button
                  type="button"
                  aria-disabled={blocked || running || recovering}
                  onClick={(event) => void recover(event.currentTarget)}
                >
                  목록 다시 확인
                </button>
              </div>
            )}
            <TransferQueue
              jobs={jobs}
              paused={paused}
              busy={blocked}
              needsRecovery={needsRecovery}
              recovering={recovering}
              onPauseChange={(pause) => {
                if (needsRecovery || recoveryGate.current) return;
                if (!pause) clearSettledTransfer();
                setPaused(pause ? '대기열을 일시중지했습니다.' : undefined);
              }}
              onReorder={reorder}
              onRemove={remove}
              onRemoveAll={() => remove()}
              onReview={review}
            />
            <TransferNotice
              report={reports[0]}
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
        {request && (
          <>
            <p>
              {request.recursive ? '선택한 항목을' : '파일을'}{' '}
              {request.destination} 경로로{' '}
              {moving ? '옮깁니다.' : '복사합니다.'}
            </p>
            {needsRecovery && (
              <p role="alert">목록을 다시 확인한 뒤 검토하세요.</p>
            )}
            {plan?.reason && <p role="alert">{plan.reason}</p>}
            {request.filtering && (
              <p>현재 필터에 해당하는 항목만 포함합니다.</p>
            )}
            <details className="copy-paths">
              <summary>경로 및 선택 범위</summary>
              <p>
                <FolderOutput size={16} aria-hidden="true" />
                출발 폴더 <bdi>{request.from}</bdi>
              </p>
              <p>
                <FolderInput size={16} aria-hidden="true" />
                대상 폴더 <bdi>{request.to}</bdi>
              </p>
              <p>
                선택 {request.selected.length}개 ·{' '}
                <bdi>{request.selected.join(', ')}</bdi>
                {request.recursive &&
                  ' · 접힌 하위 항목과 해당 범위의 빈 폴더 포함'}
              </p>
            </details>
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
              <button type="button" disabled={saving} onClick={cancel}>
                취소
              </button>
              <button
                className="copy-action"
                type="button"
                disabled={!canConfirm}
                onClick={() => void register()}
              >
                {request.replacing
                  ? '재확인'
                  : request.reviewed
                    ? '대기 등록'
                    : operation}
              </button>
            </footer>
          </>
        )}
      </dialog>
    </>
  );
}
