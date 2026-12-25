import type { Row } from './files';

export type Entry = Row & {
  name: string;
  depth: number;
  folder: boolean;
  waiting: number;
  children: Entry[];
};

export type TreeSort = {
  side: 'left' | 'right';
  column: 'name' | 'size' | 'modified';
  descending: boolean;
};

function sortValue(node: Entry, { side, column }: TreeSort) {
  if (column !== 'name') return node[side]?.[column];
  const directory = side === 'left' ? node.left_dir : node.right_dir;
  return directory || node[side] ? node.name : undefined;
}

export function buildTree(rows: Row[], sort?: TreeSort) {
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
  function summarize(group: Entry[]) {
    group.sort(compareSiblings);
    for (const node of group) {
      if (!node.folder) continue;
      summarize(node.children);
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
  }
  summarize(roots);
  return roots;
}

export function filterTree(
  nodes: Entry[],
  matches: (row: Row) => boolean,
  keepLeafOnEitherSide: (node: Entry) => boolean = () => false,
): Entry[] {
  const result: Entry[] = [];
  for (const node of nodes) {
    const children = filterTree(node.children, matches, keepLeafOnEitherSide);
    if (
      children.length ||
      ((!node.children.length || node.error || keepLeafOnEitherSide(node)) &&
        matches(node))
    )
      result.push({ ...node, children });
  }
  return result;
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
