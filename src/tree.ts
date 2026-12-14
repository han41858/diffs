import type { Row } from './files';

export type Entry = Row & {
  name: string;
  depth: number;
  folder: boolean;
  children: Entry[];
};

export function buildTree(rows: Row[]) {
  const byPath = new Map<string, Entry>();
  const roots: Entry[] = [];
  for (const row of rows) {
    const parts = row.path.split('/');
    byPath.set(row.path, {
      ...row,
      name: parts.at(-1)!,
      depth: parts.length - 1,
      folder: !!(row.left_dir || row.right_dir),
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
  function summarize(group: Entry[]) {
    group.sort(
      (a, b) =>
        Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name),
    );
    for (const node of group) {
      if (!node.folder) continue;
      summarize(node.children);
      if (node.children.some((child) => child.status === 'error'))
        node.status = 'error';
      else if (
        node.status === 'same' &&
        node.children.some((child) => child.status !== 'same')
      )
        node.status = 'changed';
    }
  }
  summarize(roots);
  return roots;
}

export function filterTree(
  nodes: Entry[],
  matches: (row: Row) => boolean,
): Entry[] {
  const result: Entry[] = [];
  for (const node of nodes) {
    const children = filterTree(node.children, matches);
    if (
      children.length ||
      ((!node.children.length || node.error) && matches(node))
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
