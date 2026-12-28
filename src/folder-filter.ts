import match from 'picomatch';
import {
  filterTree,
  filterTreeSteps,
  isCommonFolder,
  pendingMetadata,
  type Entry,
} from './tree';
import type { FolderSettings } from './recent';

export type FolderFilter = Pick<
  FolderSettings,
  'mode' | 'include' | 'exclude'
> & { search?: string };
export type PathScope = ((path: string) => boolean) | null;
export type FilterInput = {
  criteria: FolderFilter;
  matchesPath: PathScope;
  tree: Entry[];
  partial: boolean;
  empty: { left: Set<string>; right: Set<string> };
};

const nonBlank = (pattern: string) => pattern.trim() !== '';
const allPaths = () => true;

export function compilePathScope(
  include: string[],
  exclude: string[],
): PathScope {
  const options = { dot: true, strictBrackets: true, nonegate: true };
  try {
    const included = include
      .filter(nonBlank)
      .map((pattern) => match(pattern, options));
    const excluded = exclude
      .filter(nonBlank)
      .map((pattern) => match(pattern, options));
    if (!included.length && !excluded.length) return allPaths;
    return (path) =>
      (!included.length || included.some((test) => test(path))) &&
      !excluded.some((test) => test(path));
  } catch {
    return null;
  }
}

export function searchKey(path: string) {
  return path.replaceAll('\\', '/').normalize('NFC').toLowerCase();
}

export function hasFilter({ mode, include, exclude, search }: FolderFilter) {
  return (
    !!search ||
    mode !== 'all' ||
    include.some(nonBlank) ||
    exclude.some(nonBlank)
  );
}

export function reverseFilterMode(mode: FolderFilter['mode']) {
  switch (mode) {
    case 'left':
      return 'right';
    case 'right':
      return 'left';
    case 'left-newer':
      return 'right-newer';
    case 'right-newer':
      return 'left-newer';
    default:
      return mode;
  }
}

function matchesStatus(
  row: Entry,
  mode: FolderFilter['mode'],
  partial: boolean,
) {
  if (mode === 'all') return true;
  if (partial && row.folder && !row.scan) return false;
  if (
    mode === 'left-newer' ||
    mode === 'right-newer' ||
    mode === 'modified-different'
  ) {
    if (
      row.folder ||
      row.scan ||
      row.status === 'error' ||
      row.error ||
      row.metadata_incomplete?.some(Boolean)
    )
      return false;
    const left = row.left?.modified;
    const right = row.right?.modified;
    if (
      left === undefined ||
      right === undefined ||
      !Number.isFinite(left) ||
      !Number.isFinite(right)
    )
      return false;
    if (mode === 'left-newer') return left > right;
    if (mode === 'right-newer') return right > left;
    return left !== right;
  }
  if (mode === 'diff')
    return ['left', 'right', 'changed', 'pending'].includes(row.status);
  if (mode === 'changed') return !row.folder && row.contentChanged;
  if (mode === 'metadata-same' || mode === 'metadata-different')
    return pendingMetadata(row) === mode;
  if (mode === 'pending')
    return !row.folder && !row.scan && row.status === mode;
  return row.status === mode;
}

const projections = new WeakMap<FolderFilter, WeakMap<Entry[], Entry[]>>();

function filterArguments({
  criteria,
  matchesPath,
  tree,
  partial,
  empty,
}: FilterInput): Parameters<typeof filterTree> {
  if (!matchesPath) throw Error('잘못된 glob 패턴입니다.');
  // Keep precision and scan scopes independent of the temporary search.
  const inResults = (path: string) =>
    matchesPath(path) &&
    (!criteria.search || searchKey(path).includes(criteria.search));
  let cache = projections.get(criteria);
  if (!cache) projections.set(criteria, (cache = new WeakMap()));
  if (criteria.mode === 'structure') {
    // A common folder matches via surviving evidence below it, never by its
    // unfiltered summary. Outside that scope, evidence cannot match on its own.
    return [
      tree,
      (row: Entry) => row.structureChanged && inResults(row.path),
      () => true,
      cache,
      isCommonFolder,
    ];
  }
  return [
    tree,
    (row: Entry) =>
      matchesStatus(row, criteria.mode, partial) && inResults(row.path),
    (row: Entry) => empty.left.has(row.path) || empty.right.has(row.path),
    cache,
    undefined,
  ];
}

export function filterFolder(input: FilterInput): Entry[] | null {
  if (!hasFilter(input.criteria)) return input.tree;
  try {
    return filterTree(...filterArguments(input));
  } catch {
    return null;
  }
}

export function scheduleFolderFilter(
  input: FilterInput,
  publish: (result: Entry[] | null) => void,
) {
  let cancelled = false;
  let timer: number | undefined;
  let work: ReturnType<typeof filterTreeSteps> | undefined;

  function advance() {
    if (cancelled) return;
    let result: Entry[] | null = input.tree;
    try {
      if (hasFilter(input.criteria)) {
        work ??= filterTreeSteps(...filterArguments(input));
        const step = work.next();
        if (!step.done) {
          timer = window.setTimeout(advance, 0);
          return;
        }
        result = step.value;
      }
    } catch {
      result = null;
    }
    publish(result);
  }

  // Give the closed menu a frame before beginning the calculation.
  let frame = requestAnimationFrame(() => {
    if (cancelled) return;
    frame = requestAnimationFrame(() => {
      if (!cancelled) timer = window.setTimeout(advance, 0);
    });
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
  };
}
