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
class VisibleGroup {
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
  }

  static project(nodes: readonly Entry[], open: ReadonlySet<string>) {
    const branches = new Map<string, VisibleGroup>();
    let length = nodes.length;
    if (open.size) {
      for (const [path, node] of folders(nodes)) {
        if (!open.has(path)) continue;
        const child = VisibleGroup.project(node.children, open);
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

  withTree(tree: readonly Entry[] | null): FolderProjection {
    return tree === this.tree ? this : new FolderProjection(tree, this.open);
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
