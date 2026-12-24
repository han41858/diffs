import { cancelComparison, type Row } from './files';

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
  private reading = new Map<string, Row>();
  private ready = new Map<string, Verdict>();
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
    for (const row of rows) {
      if (row.status === 'pending') this.waiting.set(row.path, row);
    }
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
      this.reading.delete(path);
      this.ready.delete(path);
    }
  }

  // The transfer retired the native generation. Do not publish its buffered
  // answers, even if their IPC delivery beat the patch response.
  rebind(id: string) {
    this.controller.abort();
    for (const row of this.reading.values()) this.waiting.set(row.path, row);
    for (const { previous } of this.ready.values()) {
      this.waiting.set(previous.path, previous);
    }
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
        if (ready.size) this.publish(ready);
        this.schedule();
      }, batchInterval);
    }
    if (
      this.dispatchTimer === undefined &&
      this.waiting.size &&
      this.reading.size < parallel &&
      this.ready.size + this.reading.size < batchSize
    ) {
      this.dispatchTimer = window.setTimeout(() => {
        this.dispatchTimer = undefined;
        this.pump();
      });
    }
  }

  private pump() {
    if (this.closed || this.paused) return;
    const priority = this.priority();
    while (
      this.waiting.size &&
      this.reading.size < parallel &&
      this.ready.size + this.reading.size < batchSize
    ) {
      // Reserve one slot in every eight for FIFO work, even when the viewport
      // keeps changing. An empty viewport also falls back to FIFO.
      const visible =
        ++this.dispatched % 8 !== 0
          ? priority.find((path) => this.waiting.has(path))
          : undefined;
      const path = visible ?? this.waiting.keys().next().value!;
      const previous = this.waiting.get(path)!;
      this.waiting.delete(path);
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
            result.row.status === 'pending'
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

// The first child is the sticky heading. Rows below it are in document order;
// locate the first intersecting row without measuring the whole list on scroll.
export function viewportRows(list: HTMLElement): HTMLElement[] {
  const { children } = list;
  const first = children[1];
  if (!first?.classList.contains('row-controls') || !list.clientHeight)
    return [];
  const bounds = list.getBoundingClientRect();
  const top = Math.max(
    0,
    bounds.top,
    children[0].getBoundingClientRect().bottom,
  );
  const bottom = Math.min(window.innerHeight, bounds.top + list.clientHeight);
  if (top >= bottom || bounds.right <= 0 || bounds.left >= window.innerWidth)
    return [];
  let start = 1;
  let end = children.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (children[middle].getBoundingClientRect().bottom <= top)
      start = middle + 1;
    else end = middle;
  }
  const visible = [];
  for (let index = start; index < children.length; index++) {
    const wrapper = children[index];
    if (wrapper.getBoundingClientRect().top >= bottom) break;
    const row = wrapper.firstElementChild;
    if (row instanceof HTMLElement && row.dataset.rowPath !== undefined)
      visible.push(row);
  }
  return visible;
}
