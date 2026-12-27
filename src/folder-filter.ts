import match from 'picomatch';
import { filterTree, filterTreeSteps, type Entry } from './tree';
import type { FolderSettings } from './recent';

export type FolderFilter = Pick<FolderSettings, 'mode' | 'include' | 'exclude'>;
export type FilterInput = {
  criteria: FolderFilter;
  tree: Entry[];
  partial: boolean;
  empty: { left: Set<string>; right: Set<string> };
};

export function hasFilter({ mode, include, exclude }: FolderFilter) {
  return mode !== 'all' || include.length > 0 || exclude.length > 0;
}

function matchesStatus(
  row: Entry,
  mode: FolderFilter['mode'],
  partial: boolean,
) {
  if (mode === 'structure') return row.structureChanged;
  if (partial && row.folder) return false;
  if (mode === 'all') return true;
  if (mode === 'diff')
    return ['left', 'right', 'changed', 'pending'].includes(row.status);
  if (mode === 'changed')
    return !row.folder && !!row.left && !!row.right && row.status === 'changed';
  return row.status === mode;
}

const projections = new WeakMap<FolderFilter, WeakMap<Entry[], Entry[]>>();

function filterArguments({ criteria, tree, partial, empty }: FilterInput) {
  let cache = projections.get(criteria);
  if (!cache) projections.set(criteria, (cache = new WeakMap()));
  const options = { dot: true, strictBrackets: true, nonegate: true };
  const included = criteria.include.map((pattern) => match(pattern, options));
  const excluded = criteria.exclude.map((pattern) => match(pattern, options));
  return [
    tree,
    (row: Entry) =>
      matchesStatus(row, criteria.mode, partial) &&
      (!included.length || included.some((test) => test(row.path))) &&
      !excluded.some((test) => test(row.path)),
    (row: Entry) =>
      criteria.mode === 'structure' ||
      empty.left.has(row.path) ||
      empty.right.has(row.path),
    cache,
  ] as const;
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
