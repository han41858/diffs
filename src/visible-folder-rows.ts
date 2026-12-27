import type { Entry } from './tree';

// Filtered sibling arrays are immutable. Index only groups reached by the
// projection, and reuse their index when a previously closed folder reopens.
const indexes = new WeakMap<readonly Entry[], ReadonlyMap<string, Entry>>();
const noRows: readonly Entry[] = [];

function folders(nodes: readonly Entry[]) {
  const cached = indexes.get(nodes);
  if (cached) return cached;
  const index = new Map<string, Entry>();
  for (const node of nodes) {
    if (node.children.length) index.set(node.path, node);
  }
  indexes.set(nodes, index);
  return index;
}

// Each group shares the sorted sibling array and stores only visible child
// segments. A toggle replaces the affected segment and its ancestor groups.
// Sibling offsets are shared across projections. Only expanded branches
// need an additional offset in the flattened sequence.
const positions = new WeakMap<readonly Entry[], Map<string, number>>();
function offsets(nodes: readonly Entry[]) {
  let map = positions.get(nodes);
  if (!map) {
    map = new Map(nodes.map((node, index) => [node.path, index]));
    positions.set(nodes, map);
  }
  return map;
}

export class VisibleGroup {
  private readonly spans: {
    start: number;
    end: number;
    sibling: number;
    child: VisibleGroup;
  }[];
  private readonly nodes: readonly Entry[];
  private readonly branches: ReadonlyMap<string, VisibleGroup>;
  readonly length: number;

  private constructor(
    nodes: readonly Entry[],
    branches: ReadonlyMap<string, VisibleGroup>,
    length: number,
  ) {
    this.nodes = nodes;
    this.branches = branches;
    this.length = length;
    this.spans = Array.from(branches, ([path, child]) => ({
      sibling: offsets(nodes).get(path)!,
      child,
      start: 0,
      end: 0,
    })).sort((a, b) => a.sibling - b.sibling);
    let extra = 0;
    for (const span of this.spans) {
      span.start = span.sibling + extra + 1;
      span.end = span.start + span.child.length;
      extra += span.child.length;
    }
  }

  private preceding(value: number, by: 'start' | 'sibling') {
    let lo = 0,
      hi = this.spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.spans[mid][by] < value) lo = mid + 1;
      else hi = mid;
    }
    return this.spans[lo - 1];
  }

  at(index: number): Entry | undefined {
    if (index < 0 || index >= this.length) return;
    const span = this.preceding(index + 1, 'start');
    if (!span) return this.nodes[index];
    if (index < span.end) return span.child.at(index - span.start);
    return this.nodes[span.sibling + 1 + index - span.end];
  }

  indexOf(path: string): number {
    const index = offsets(this.nodes);
    for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) {
      const key = path.slice(0, end);
      const sibling = index.get(key);
      if (sibling === undefined) continue;
      const span = this.preceding(sibling, 'sibling');
      const position = span ? span.end + sibling - span.sibling - 1 : sibling;
      if (key === path) return position;
      const nested = this.branches.get(key)?.indexOf(path) ?? -1;
      return nested < 0 ? -1 : position + 1 + nested;
    }
    return -1;
  }

  static project(
    nodes: readonly Entry[],
    open: ReadonlySet<string>,
    previous?: VisibleGroup,
  ): VisibleGroup {
    if (previous?.nodes === nodes) return previous;
    const branches = new Map<string, VisibleGroup>();
    let length = nodes.length;
    if (open.size) {
      for (const [path, node] of folders(nodes)) {
        if (!open.has(path)) continue;
        const child = VisibleGroup.project(
          node.children,
          open,
          previous?.branches.get(path),
        );
        branches.set(path, child);
        length += child.length;
      }
    }
    return new VisibleGroup(nodes, branches, length);
  }

  withFolder(
    path: string,
    open: ReadonlySet<string>,
    parentEnd = 0,
  ): VisibleGroup {
    const index = folders(this.nodes);
    // Look for the longest match: an orphan with slashes in its path can be
    // a root while the metadata scan is still publishing rows.
    for (
      let end = path.length;
      end > parentEnd;
      end = path.lastIndexOf('/', end - 1)
    ) {
      const key = path.slice(0, end);
      const node = index.get(key);
      if (!node) continue;
      const previous = this.branches.get(key);
      const next =
        end !== path.length
          ? previous?.withFolder(path, open, end)
          : open.has(path)
            ? (previous ?? VisibleGroup.project(node.children, open))
            : undefined;
      if (next === previous) return this;
      const branches = new Map(this.branches);
      if (next) branches.set(key, next);
      else branches.delete(key);
      return new VisibleGroup(
        this.nodes,
        branches,
        this.length - (previous?.length ?? 0) + (next?.length ?? 0),
      );
    }
    return this;
  }

  private visit(
    fn: (row: Entry, expanded: boolean) => boolean | void,
  ): boolean {
    for (const node of this.nodes) {
      const branch = this.branches.size
        ? this.branches.get(node.path)
        : undefined;
      if (fn(node, branch !== undefined) || branch?.visit(fn)) return true;
    }
    return false;
  }

  map<T>(fn: (row: Entry, index: number, expanded: boolean) => T): T[] {
    const result: T[] = [];
    this.visit((row, expanded) => {
      result.push(fn(row, result.length, expanded));
    });
    return result;
  }

  filter(matches: (row: Entry) => boolean): Entry[] {
    const result: Entry[] = [];
    this.visit((row) => {
      if (matches(row)) result.push(row);
    });
    return result;
  }

  find(matches: (row: Entry) => boolean): Entry | undefined {
    let result: Entry | undefined;
    this.visit((row) => {
      if (!matches(row)) return false;
      result = row;
      return true;
    });
    return result;
  }
}

export class FolderProjection {
  private readonly tree: readonly Entry[] | null;
  private readonly open: ReadonlySet<string>;
  readonly visible: VisibleGroup;

  constructor(
    tree: readonly Entry[] | null,
    open: ReadonlySet<string>,
    visible = VisibleGroup.project(tree ?? noRows, open),
  ) {
    this.tree = tree;
    this.open = open;
    this.visible = visible;
  }

  expanded(path: string) {
    return this.open.has(path);
  }

  withTree(tree: readonly Entry[] | null): FolderProjection {
    return tree === this.tree
      ? this
      : new FolderProjection(
          tree,
          this.open,
          VisibleGroup.project(tree ?? noRows, this.open, this.visible),
        );
  }

  toggle(path: string): FolderProjection {
    const open = new Set(this.open);
    if (!open.delete(path)) open.add(path);
    return new FolderProjection(
      this.tree,
      open,
      this.visible.withFolder(path, open),
    );
  }

  copyExpansion(from: string, to: string): FolderProjection {
    const open = new Set(this.open);
    const added: string[] = [];
    for (const path of this.open) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      const destination = to + path.slice(from.length);
      if (open.has(destination)) continue;
      open.add(destination);
      added.push(destination);
    }
    if (!added.length) return this;
    let visible = this.visible;
    for (const path of added) visible = visible.withFolder(path, open);
    return new FolderProjection(this.tree, open, visible);
  }
}
