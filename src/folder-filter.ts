import match from 'picomatch';
import { filterTree, filterTreeSteps, type Entry } from './tree';
import type { Row } from './files';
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

function filterArguments({ criteria, tree, partial, empty }: FilterInput) {
  const options = { dot: true, strictBrackets: true, nonegate: true };
  const included = criteria.include.map((pattern) => match(pattern, options));
  const excluded = criteria.exclude.map((pattern) => match(pattern, options));
  return [
    tree,
    (row: Row) =>
      !(partial && (row.left_dir || row.right_dir)) &&
      (criteria.mode === 'all' ||
        (criteria.mode === 'diff'
          ? ['left', 'right', 'changed', 'pending'].includes(row.status)
          : row.status === criteria.mode)) &&
      (!included.length || included.some((test) => test(row.path))) &&
      !excluded.some((test) => test(row.path)),
    (row: Entry) => empty.left.has(row.path) || empty.right.has(row.path),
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
