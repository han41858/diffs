import { native, type Source } from './files';

export type FolderSettings = {
  mode: string;
  include: string;
  exclude: string;
  lastFile: string;
};

export type RecentComparison = {
  pair: [Source, Source];
  settings: FolderSettings;
};

export const defaultSettings: FolderSettings = {
  mode: 'all',
  include: '',
  exclude: '',
  lastFile: '',
};

export const recentKey = 'diffs.recent-comparisons';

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
          Object.keys(defaultSettings).every(
            (key) => typeof item.settings?.[key] === 'string',
          ),
      )
    ) {
      throw new Error('Invalid recent comparisons');
    }
    return { items, warning: '' };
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
