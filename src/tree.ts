import type { Row } from './files';

export type Entry = Row & {
  name: string;
  depth: number;
  folder: boolean;
  waiting: number;
  structureChanged: boolean;
  descendantStructureChanged: boolean;
  contentChanged: boolean;
  folderBytes?: Partial<Record<TreeSort['side'], number | null>>;
  children: Entry[];
};

export type TreeSort = {
  side: 'left' | 'right';
  column: 'name' | 'size' | 'modified';
  descending: boolean;
};

const sides = ['left', 'right'] as const;

function directoryOn(node: Row, side: TreeSort['side']) {
  return side === 'left' ? node.left_dir : node.right_dir;
}

export function modifiedOn(node: Row, side: TreeSort['side']) {
  if (directoryOn(node, side))
    return side === 'left' ? node.left_dir_modified : node.right_dir_modified;
  return node[side]?.modified;
}

function sortValue(node: Entry, { side, column }: TreeSort) {
  if (column === 'modified') return modifiedOn(node, side);
  if (column === 'size' && directoryOn(node, side))
    return node.folderBytes?.[side] ?? undefined;
  if (column !== 'name') return node[side]?.[column];
  const directory = side === 'left' ? node.left_dir : node.right_dir;
  return directory || node[side] || node.scan?.[side] ? node.name : undefined;
}

// Classify the path itself before folder statuses summarize their children.
function hasStructureChange(row: Row) {
  if (row.metadata_incomplete?.some(Boolean)) return false;
  const left = row.left_dir ? 'folder' : row.left ? 'file' : undefined;
  const right = row.right_dir ? 'folder' : row.right ? 'file' : undefined;
  if (left === right) return false;
  if (left && right) return true;
  return left ? row.status === 'left' : row.status === 'right';
}

export function isCommonFolder(row: Row) {
  return Boolean(row.left_dir && row.right_dir);
}

function hasContentChange(row: Row) {
  return (
    row.status === 'changed' &&
    !row.left_dir &&
    !row.right_dir &&
    !!row.left &&
    !!row.right &&
    !row.metadata_incomplete?.some(Boolean)
  );
}

function summarizeFolder(node: Entry, partial = false) {
  let childError = false;
  let childDifference = false;
  for (const child of node.children) {
    node.waiting += child.waiting;
    node.descendantStructureChanged ||=
      child.structureChanged || child.descendantStructureChanged;
    node.contentChanged ||= child.contentChanged;
    childError ||= child.status === 'error';
    childDifference ||=
      child.status !== 'same' &&
      child.status !== 'pending' &&
      child.status !== 'limited';
  }
  // A descendant can receive metadata before the directory itself.
  if (node.scan) return;
  if (childError) node.status = 'error';
  else if (partial) {
    if (node.status !== 'error' && !node.structureChanged)
      node.status = 'pending';
  } else if (node.status === 'same') {
    if (childDifference) node.status = 'changed';
    else if (node.waiting) node.status = 'pending';
  }
}

export function buildTree(
  rows: Row[],
  sort?: TreeSort,
  failedPaths: ReadonlySet<string> = new Set(),
  partial = false,
) {
  const byPath = new Map<string, Entry>();
  const roots: Entry[] = [];
  for (const row of rows) {
    const parts = row.path.split('/');
    byPath.set(row.path, {
      ...row,
      name: parts.at(-1)!,
      depth: parts.length - 1,
      folder: !!(row.left_dir || row.right_dir),
      waiting: row.status === 'pending' && !row.scan ? 1 : 0,
      structureChanged: !failedPaths.has(row.path) && hasStructureChange(row),
      descendantStructureChanged: false,
      contentChanged: !failedPaths.has(row.path) && hasContentChange(row),
      children: [],
    });
  }
  for (const node of byPath.values()) {
    const parent = node.depth
      ? byPath.get(node.path.slice(0, node.path.lastIndexOf('/')))
      : undefined;
    const group = parent?.children ?? roots;
    group.push(node);
  }
  const incomplete = new Set<string>();
  function markNearest(path: string) {
    while (true) {
      if (byPath.has(path)) {
        incomplete.add(path);
        return;
      }
      const separator = path.lastIndexOf('/');
      if (separator < 0) return;
      path = path.slice(0, separator);
    }
  }
  for (const path of failedPaths) markNearest(path);
  for (const node of roots) {
    // An orphan is still displayed as before, but cannot establish a total.
    if (node.depth) markNearest(node.path.slice(0, node.path.lastIndexOf('/')));
  }
  function compareSiblings(a: Entry, b: Entry) {
    const folderFirst = Number(b.folder) - Number(a.folder);
    if (folderFirst) return folderFirst;
    if (sort) {
      const x = sortValue(a, sort);
      const y = sortValue(b, sort);
      const missingLast = Number(x === undefined) - Number(y === undefined);
      if (missingLast) return missingLast;
      const order =
        typeof x === 'number' && typeof y === 'number'
          ? x - y
          : typeof x === 'string' && typeof y === 'string'
            ? x.localeCompare(y)
            : 0;
      if (order) return sort.descending ? -order : order;
    }
    return a.name.localeCompare(b.name);
  }
  type Bytes = number | null | undefined;
  function summarize(group: Entry[]): [Bytes, Bytes] {
    const totals: [Bytes, Bytes] = [undefined, undefined];
    for (const node of group) {
      const children = summarize(node.children);
      if (partial) {
        if (node.folder) summarizeFolder(node, true);
        continue;
      }
      for (const side of sides) {
        const index = side === 'left' ? 0 : 1;
        const file = node[side];
        const directory = directoryOn(node, side);
        const descendants = children[index];
        const missingMetadata =
          node.metadata_incomplete?.[index] ??
          (node.status === 'error' && !file && !directory);
        let bytes: Bytes;
        if (
          node.scopeIncomplete ||
          incomplete.has(node.path) ||
          missingMetadata
        )
          bytes = null;
        else if (directory) bytes = descendants === undefined ? 0 : descendants;
        else if (descendants !== undefined) bytes = null;
        else if (file)
          bytes =
            Number.isSafeInteger(file.size) && file.size >= 0
              ? file.size
              : null;
        if (directory) (node.folderBytes ??= {})[side] = bytes ?? null;
        if (bytes === undefined) continue;
        const total = totals[index];
        if (bytes === null || total === null) totals[index] = null;
        else {
          const sum = (total ?? 0) + bytes;
          totals[index] = Number.isSafeInteger(sum) ? sum : null;
        }
      }
      if (node.folder) summarizeFolder(node);
    }
    group.sort(compareSiblings);
    return totals;
  }
  summarize(roots);
  return roots;
}

export function filterTree(
  nodes: Entry[],
  matches: (row: Entry) => boolean,
  canMatchOnItsOwn?: (node: Entry) => boolean,
  cache?: WeakMap<Entry[], Entry[]>,
  opensScope?: (node: Entry) => boolean,
): Entry[] {
  const work = filterTreeSteps(
    nodes,
    matches,
    canMatchOnItsOwn,
    cache,
    opensScope,
  );
  for (let step = work.next(); ; step = work.next()) {
    if (step.done) return step.value;
  }
}

export function* filterTreeSteps(
  nodes: Entry[],
  matches: (row: Entry) => boolean,
  canMatchOnItsOwn: (node: Entry) => boolean = () => false,
  cache?: WeakMap<Entry[], Entry[]>,
  opensScope?: (node: Entry) => boolean,
): Generator<void, Entry[]> {
  let operations = 0;
  function* project(
    node: Entry,
    inScope: boolean,
  ): Generator<void, Entry | undefined> {
    const children = node.children.length
      ? yield* visit(node.children, inScope || !!opensScope?.(node))
      : node.children;
    if (
      children.length ||
      (inScope &&
        (!node.children.length || node.error || canMatchOnItsOwn(node)) &&
        matches(node))
    )
      return children === node.children ? node : { ...node, children };
  }
  function* visit(group: Entry[], inScope: boolean): Generator<void, Entry[]> {
    // Scope depends on ancestor metadata, which verdict deltas do not change.
    const cached = cache?.get(group);
    if (cached) return cached;
    const delta = deltas.get(group);
    const previous = delta?.previous.deref();
    const base = previous && cache?.get(previous);
    if (base && delta) {
      let result = base;
      for (const index of delta.indices) {
        const node = group[index];
        const value = yield* project(node, inScope);
        let lo = 0,
          hi = result.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (delta.order.get(result[mid].path)! < index) lo = mid + 1;
          else hi = mid;
        }
        const present = result[lo]?.path === node.path;
        if (!present && !value) continue;
        if (result === base) result = base.slice();
        if (value && present) result[lo] = value;
        else if (value) result.splice(lo, 0, value);
        else result.splice(lo, 1);
      }
      cache!.set(group, result);
      return result;
    }
    const result: Entry[] = [];
    for (const node of group) {
      if (++operations % 256 === 0) yield;
      const value = yield* project(node, inScope);
      if (value) result.push(value);
      if (++operations % 256 === 0) yield;
    }
    cache?.set(group, result);
    return result;
  }
  return yield* visit(nodes, !opensScope);
}

export function visibleRows(
  nodes: Entry[],
  expanded: (node: Entry) => boolean,
) {
  const result: Entry[] = [];
  function visit(group: Entry[]) {
    for (const node of group) {
      result.push(node);
      if (expanded(node)) visit(node.children);
    }
  }
  visit(nodes);
  return result;
}

// Metadata describes a pending pair without resolving its content status.
export function pendingMetadata(row: Row) {
  if (
    row.status !== 'pending' ||
    row.scan ||
    row.left_dir ||
    row.right_dir ||
    !row.left ||
    !row.right ||
    row.metadata_incomplete?.some(Boolean) ||
    !Number.isFinite(row.left.modified) ||
    !Number.isFinite(row.right.modified)
  )
    return;
  return row.left.size === row.right.size &&
    row.left.modified === row.right.modified
    ? 'metadata-same'
    : 'metadata-different';
}

type Counts = {
  remaining: number;
  errors: number;
  differences: number;
  sameFiles: number;
  changedFiles: number;
  metadataSame: number;
  metadataDifferent: number;
};
type Snapshot = {
  positions: ReadonlyMap<string, number>;
  counts: Counts;
  previous?: WeakRef<Row[]>;
  changes?: Row[];
};
const snapshots = new WeakMap<Row[], Snapshot>();

function count(counts: Counts, row: Row, delta: number) {
  if (row.status === 'pending') {
    counts.remaining += delta;
    const metadata = pendingMetadata(row);
    if (metadata === 'metadata-same') counts.metadataSame += delta;
    else if (metadata === 'metadata-different')
      counts.metadataDifferent += delta;
  } else if (row.status === 'error') counts.errors += delta;
  else if (row.status !== 'same' && row.status !== 'limited')
    counts.differences += delta;
  if (hasContentChange(row)) counts.changedFiles += delta;
  else if (row.status === 'same' && row.left && row.right)
    counts.sameFiles += delta;
}

export function snapshot(rows: Row[]): Snapshot {
  const cached = snapshots.get(rows);
  if (cached) return cached;
  const positions = new Map<string, number>();
  const counts: Counts = {
    remaining: 0,
    errors: 0,
    differences: 0,
    sameFiles: 0,
    changedFiles: 0,
    metadataSame: 0,
    metadataDifferent: 0,
  };
  rows.forEach((row, i) => {
    positions.set(row.path, i);
    count(counts, row, 1);
  });
  const value = { positions, counts };
  snapshots.set(rows, value);
  return value;
}

type PathMatcher = (path: string) => boolean;
const refined = new WeakSet<Row>();
const precisionSummaries = new WeakMap<
  Row[],
  { matchesPath: PathMatcher; remaining: number; completed: number }
>();

export function precisionCounts(rows: Row[], matchesPath: PathMatcher | null) {
  if (!matchesPath) return { remaining: 0, completed: 0 };
  const cached = precisionSummaries.get(rows);
  if (cached?.matchesPath === matchesPath) return cached;

  const { previous, changes } = snapshot(rows);
  const baseRows = previous?.deref();
  const base = baseRows && precisionSummaries.get(baseRows);
  let remaining = 0;
  let completed = 0;
  if (base?.matchesPath === matchesPath && changes) {
    remaining = base.remaining;
    completed = base.completed;
    for (const row of changes) {
      if (!matchesPath(row.path)) continue;
      remaining--;
      completed++;
    }
  } else {
    for (const row of rows) {
      if (row.status === 'pending') {
        if (matchesPath(row.path)) remaining++;
      } else if (refined.has(row) && matchesPath(row.path)) completed++;
    }
  }
  const result = { matchesPath, remaining, completed };
  precisionSummaries.set(rows, result);
  return result;
}

// Verdicts only resolve pending pairs. Metadata patches always start a new snapshot.
export function applyVerdicts(
  rows: Row[],
  verdicts: ReadonlyMap<string, { previous: Row; row: Row }>,
) {
  const { positions, counts } = snapshot(rows);
  const nextCounts = { ...counts };
  const changes: Row[] = [];
  let next = rows;
  for (const [path, { previous, row }] of verdicts) {
    const index = positions.get(path);
    if (
      index === undefined ||
      rows[index] !== previous ||
      previous.status !== 'pending' ||
      row.status === 'pending' ||
      row.path !== path
    )
      continue;
    if (next === rows) next = rows.slice();
    const updated = { ...previous, status: row.status, error: row.error };
    refined.add(updated);
    next[index] = updated;
    changes.push(updated);
    count(nextCounts, previous, -1);
    count(nextCounts, updated, 1);
  }
  if (next !== rows)
    snapshots.set(next, {
      positions,
      counts: nextCounts,
      previous: new WeakRef(rows),
      changes,
    });
  return next;
}

type Delta = {
  previous: WeakRef<Entry[]>;
  indices: number[];
  order: Map<string, number>;
};
const deltas = new WeakMap<Entry[], Delta>();

// Store paths as sibling indices so a batch copies each affected group once.
function indexTree(tree: Entry[]) {
  const routes = new Map<string, number[]>();
  function visit(group: Entry[], prefix: number[]) {
    group.forEach((node, i) => {
      const route = [...prefix, i];
      routes.set(node.path, route);
      if (node.children.length) visit(node.children, route);
    });
  }
  visit(tree, []);
  return routes;
}

function updateGroup(
  group: Entry[],
  updates: { route: number[]; row: Row }[],
  depth = 0,
): Entry[] {
  const buckets = new Map<number, typeof updates>();
  for (const update of updates) {
    const i = update.route[depth];
    const bucket = buckets.get(i);
    if (bucket) bucket.push(update);
    else buckets.set(i, [update]);
  }
  const next = group.slice();
  for (const [i, bucket] of buckets) {
    const node = group[i];
    const { row, route } = bucket[0];
    if (route.length === depth + 1) {
      next[i] = {
        ...node,
        status: row.status,
        error: row.error,
        waiting: 0,
        contentChanged: hasContentChange(row),
      };
      continue;
    }
    const children = updateGroup(node.children, bucket, depth + 1);
    // Pending -> terminal is monotonic until a new metadata scan.
    const waiting = node.waiting - bucket.length;
    let status = node.status;
    if (bucket.some((u) => u.row.status === 'error')) status = 'error';
    else if (status === 'pending') {
      if (bucket.some((u) => u.row.status !== 'same')) status = 'changed';
      else if (!waiting) status = 'same';
    }
    const contentChanged =
      node.contentChanged || bucket.some(({ row }) => hasContentChange(row));
    next[i] = { ...node, children, waiting, status, contentChanged };
  }
  const order =
    deltas.get(group)?.order ?? new Map(group.map((node, i) => [node.path, i]));
  deltas.set(next, {
    previous: new WeakRef(group),
    indices: [...buckets.keys()],
    order,
  });
  return next;
}

export function treeBuilder(
  sort: TreeSort | undefined,
  failed: ReadonlySet<string>,
  partial: boolean,
) {
  const cache = new WeakMap<
    Row[],
    { tree: Entry[]; routes: Map<string, number[]> }
  >();
  return (rows: Row[]) => {
    const cached = cache.get(rows);
    if (cached) return cached.tree;
    const info = snapshots.get(rows);
    const previous = info?.previous?.deref();
    const base = previous && cache.get(previous);
    if (base && info?.changes) {
      const updates = info.changes.map((row) => ({
        row,
        route: base.routes.get(row.path)!,
      }));
      const tree = updateGroup(base.tree, updates);
      cache.set(rows, { tree, routes: base.routes });
      return tree;
    }
    const tree = buildTree(rows, sort, failed, partial);
    if (!partial) cache.set(rows, { tree, routes: indexTree(tree) });
    return tree;
  };
}
