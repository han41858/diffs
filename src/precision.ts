import { cancelComparison, type Row } from './files';
import type { PathScope } from './folder-filter';
import type { ComparisonMode } from './recent';

export type Verdict = { previous: Row; row: Row };
export type PrecisionView = {
  priority: () => string[];
  beforeBatch: () => void;
};

type Resolver = (
  id: string,
  previous: Row,
  signal: AbortSignal,
) => Promise<{ id: string; row: Row }>;

const parallel = 2;
const batchSize = 24;
const batchInterval = 64;

export class PrecisionQueue {
  private waiting = new Map<string, Row>();
  private eligible = new Set<string>();
  private scope: PathScope = null;
  private reading = new Map<string, Row>();
  private ready = new Map<string, Verdict>();
  private requested = new Set<string>();
  private mode: ComparisonMode = 'quick';
  private automaticPaused = false;
  private controller = new AbortController();
  private paused = false;
  private closed = false;
  private dispatched = 0;
  private dispatchTimer?: number;
  private flushTimer?: number;

  constructor(
    private id: string,
    rows: Row[],
    private resolve: Resolver,
    private priority: () => string[],
    private publish: (verdicts: Map<string, Verdict>) => void,
    private protocolError: () => void,
  ) {
    this.add(rows);
  }

  private enqueue(row: Row) {
    this.waiting.set(row.path, row);
    if (this.scope?.(row.path)) this.eligible.add(row.path);
  }

  add(rows: Row[]) {
    for (const row of rows) {
      if (row.status === 'pending') this.enqueue(row);
    }
  }

  // Policy only gates new dispatches. In-flight answers still have to match
  // the live session and the pending row before they can be published.
  setPolicy(mode: ComparisonMode, automaticPaused: boolean, scope: PathScope) {
    if (mode !== this.mode) this.requested.clear();
    this.mode = mode;
    this.automaticPaused = automaticPaused;
    if (scope !== this.scope) {
      this.scope = scope;
      this.eligible.clear();
      // Keep excluded rows in their original FIFO order without walking them
      // on every dispatch. An invalid pattern admits no new work.
      if (scope) {
        for (const path of this.waiting.keys()) {
          if (scope(path)) this.eligible.add(path);
        }
      }
      for (const path of this.requested) {
        if (!scope?.(path)) this.requested.delete(path);
      }
    }
    this.schedule();
  }

  request(paths: Iterable<string>) {
    if (this.mode !== 'manual' || this.paused || this.closed) return;
    for (const path of paths) {
      if (this.eligible.has(path)) this.requested.add(path);
    }
    this.schedule();
  }

  private manualPath() {
    for (const path of this.requested) {
      if (this.eligible.has(path)) return path;
    }
  }

  private get automatic() {
    return this.mode === 'automatic' && !this.automaticPaused;
  }

  private clearTimers() {
    window.clearTimeout(this.dispatchTimer);
    window.clearTimeout(this.flushTimer);
    this.dispatchTimer = this.flushTimer = undefined;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.controller.abort();
    cancelComparison(this.id);
  }

  pause(paused: boolean) {
    this.paused = paused;
    if (paused) this.clearTimers();
    else this.schedule();
  }

  forget(paths: Iterable<string>) {
    for (const path of paths) {
      this.waiting.delete(path);
      this.eligible.delete(path);
      this.reading.delete(path);
      this.ready.delete(path);
      this.requested.delete(path);
    }
  }

  // The transfer retired the native generation. Do not publish its buffered
  // answers, even if their IPC delivery beat the patch response.
  rebind(id: string) {
    this.controller.abort();
    for (const row of this.reading.values()) this.enqueue(row);
    for (const { previous } of this.ready.values()) this.enqueue(previous);
    this.reading.clear();
    this.ready.clear();
    this.controller = new AbortController();
    this.id = id;
    this.dispatched = 0;
  }

  schedule() {
    if (this.closed || this.paused) return;
    if (this.ready.size && this.flushTimer === undefined) {
      this.flushTimer = window.setTimeout(() => {
        this.flushTimer = undefined;
        const ready = this.ready;
        this.ready = new Map();
        for (const path of ready.keys()) this.requested.delete(path);
        if (ready.size) this.publish(ready);
        this.schedule();
      }, batchInterval);
    }
    if (
      this.dispatchTimer === undefined &&
      this.eligible.size &&
      this.reading.size < parallel &&
      this.ready.size + this.reading.size < batchSize &&
      (this.automatic ||
        (this.mode === 'manual' && this.manualPath() !== undefined))
    ) {
      this.dispatchTimer = window.setTimeout(() => {
        this.dispatchTimer = undefined;
        this.pump();
      });
    }
  }

  private pump() {
    const automatic = this.automatic;
    if (this.closed || this.paused || (!automatic && this.mode !== 'manual'))
      return;
    const priority = automatic ? this.priority() : [];
    while (
      this.eligible.size &&
      this.reading.size < parallel &&
      this.ready.size + this.reading.size < batchSize
    ) {
      // Reserve one slot in every eight for FIFO work, even when the viewport
      // keeps changing. An empty viewport also falls back to FIFO.
      const visible =
        automatic && ++this.dispatched % 8 !== 0
          ? priority.find((path) => this.eligible.has(path))
          : undefined;
      const path = automatic
        ? (visible ?? this.eligible.values().next().value)
        : this.manualPath();
      if (path === undefined) return;
      const previous = this.waiting.get(path)!;
      this.waiting.delete(path);
      this.eligible.delete(path);
      this.reading.set(path, previous);
      const id = this.id;
      const { signal } = this.controller;
      const current = () =>
        !signal.aborted && this.reading.get(path) === previous;
      const finish = (row: Row) => {
        if (!current()) return;
        this.reading.delete(path);
        this.ready.set(path, { previous, row });
        this.schedule();
      };
      void this.resolve(id, previous, signal).then(
        (result) => {
          if (!current()) return;
          if (
            result.id !== id ||
            result.row.path !== path ||
            !['same', 'changed', 'error'].includes(result.row.status)
          ) {
            this.protocolError();
            return;
          }
          finish(result.row);
        },
        (error) =>
          finish({ ...previous, status: 'error', error: String(error) }),
      );
    }
  }
}

// Exclude the part of the viewport covered by the sticky heading.
export function viewportRows(list: HTMLElement): HTMLElement[] {
  const heading = list.firstElementChild;
  if (!heading || !list.clientHeight) return [];
  const bounds = list.getBoundingClientRect();
  const top = Math.max(0, bounds.top, heading.getBoundingClientRect().bottom);
  const bottom = Math.min(window.innerHeight, bounds.top + list.clientHeight);
  if (top >= bottom || bounds.right <= 0 || bounds.left >= window.innerWidth)
    return [];
  // The mounted window is bounded, and may also contain a distant focused row.
  return Array.from(
    list.querySelectorAll<HTMLElement>('[data-row-path]'),
  ).filter((row) => {
    const rect = row.getBoundingClientRect();
    return rect.bottom > top && rect.top < bottom;
  });
}
