import type { Row } from './files';

export type Entry = Row & {
  name: string;
  depth: number;
  folder: boolean;
  waiting: number;
  structureChanged: boolean;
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

function sortValue(node: Entry, { side, column }: TreeSort) {
  if (column === 'size' && directoryOn(node, side))
    return node.folderBytes?.[side] ?? undefined;
  if (column !== 'name') return node[side]?.[column];
  const directory = side === 'left' ? node.left_dir : node.right_dir;
  return directory || node[side] ? node.name : undefined;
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
      waiting: row.status === 'pending' ? 1 : 0,
      structureChanged: !failedPaths.has(row.path) && hasStructureChange(row),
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
        if (node.folder) node.status = 'pending';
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
        if (incomplete.has(node.path) || missingMetadata) bytes = null;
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
      if (!node.folder) continue;
      node.waiting += node.children.reduce(
        (sum, child) => sum + child.waiting,
        0,
      );
      if (node.children.some((child) => child.status === 'error')) {
        node.status = 'error';
      } else if (node.status === 'same') {
        if (
          node.children.some(
            ({ status }) => status !== 'same' && status !== 'pending',
          )
        )
          node.status = 'changed';
        else if (node.waiting) node.status = 'pending';
      }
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
): Entry[] {
  const work = filterTreeSteps(nodes, matches, canMatchOnItsOwn);
  for (let step = work.next(); ; step = work.next()) {
    if (step.done) return step.value;
  }
}

export function* filterTreeSteps(
  nodes: Entry[],
  matches: (row: Entry) => boolean,
  canMatchOnItsOwn: (node: Entry) => boolean = () => false,
): Generator<void, Entry[]> {
  let operations = 0;
  function* visit(group: Entry[]): Generator<void, Entry[]> {
    const result: Entry[] = [];
    for (const node of group) {
      if (++operations % 256 === 0) yield;
      const children = yield* visit(node.children);
      if (++operations % 256 === 0) yield;
      if (
        children.length ||
        ((!node.children.length || node.error || canMatchOnItsOwn(node)) &&
          matches(node))
      )
        result.push({ ...node, children });
    }
    return result;
  }
  return yield* visit(nodes);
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
