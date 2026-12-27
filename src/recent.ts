import { native, type Source } from './files';

export const statusModes = [
  'all',
  'diff',
  'structure',
  'changed',
  'left',
  'right',
  'same',
  'error',
] as const;

export type FolderSettings = {
  mode: (typeof statusModes)[number];
  include: string[];
  exclude: string[];
  lastFile: string;
};

export type RecentComparison = {
  pair: [Source, Source];
  settings: FolderSettings;
};

export const defaultSettings: FolderSettings = {
  mode: 'all',
  include: [],
  exclude: [],
  lastFile: '',
};

export const recentKey = 'diffs.recent-comparisons';

function isStoredPatterns(value: unknown): value is string | string[] {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) &&
      value.every((pattern) => typeof pattern === 'string'))
  );
}

function restorePatterns(value: string | string[]): string[] {
  return typeof value === 'string' ? [value] : value;
}

export function loadRecent(): { items: RecentComparison[]; warning: string } {
  try {
    const stored = native ? localStorage.getItem(recentKey) : null;
    const items = stored === null ? [] : JSON.parse(stored);
    if (
      !Array.isArray(items) ||
      !items.every(
        (item) =>
          Array.isArray(item?.pair) &&
          item.pair.length === 2 &&
          item.pair.every(
            (source: Source) =>
              typeof source?.path === 'string' &&
              typeof source.folder === 'boolean' &&
              source.files === undefined,
          ) &&
          item.pair[0].folder === item.pair[1].folder &&
          typeof item.settings?.mode === 'string' &&
          typeof item.settings.lastFile === 'string' &&
          isStoredPatterns(item.settings.include) &&
          isStoredPatterns(item.settings.exclude),
      )
    ) {
      throw new Error('Invalid recent comparisons');
    }
    return {
      items: items.map(({ pair, settings }) => ({
        pair,
        settings: {
          ...settings,
          mode:
            statusModes.find((mode) => mode === settings.mode) ??
            defaultSettings.mode,
          include: restorePatterns(settings.include),
          exclude: restorePatterns(settings.exclude),
        },
      })),
      warning: '',
    };
  } catch {
    return {
      items: [],
      warning:
        '최근 비교 기록을 읽을 수 없습니다. 새 기록은 이번 실행에서만 유지됩니다.',
    };
  }
}

export function remember(
  items: RecentComparison[],
  entry: RecentComparison,
): RecentComparison[] {
  // Do not persist the address of a network share in the recent list.
  if (entry.pair.some((source) => source.pin || source.share)) return items;
  const remaining = items.filter(
    ({ pair }) =>
      !pair.every((source, i) => {
        const other = entry.pair[i];
        return (
          source.path === other.path &&
          source.folder === other.folder &&
          source.files === other.files
        );
      }),
  );
  return [entry, ...remaining].slice(0, 10);
}
