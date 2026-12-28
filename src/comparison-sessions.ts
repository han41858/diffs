import { invoke } from '@tauri-apps/api/core';
import { native, type Source } from './files';
import { compilePathScope } from './folder-filter';
import { comparisonModes, statusModes, type FolderSettings } from './recent';
import type { TreeSort } from './tree';

export type ComparisonSession = {
  name: string;
  paths: [string, string];
  settings: FolderSettings;
  swapped: boolean;
  sort: TreeSort | null;
  scope: string[];
};

const sessionKey = 'diffs.comparison-sessions';
export const sessionNameLimit = 80;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

export function validScanScope(paths: string[]) {
  return (
    paths.length <= 128 &&
    paths.every(
      (path) =>
        path.length <= 1024 &&
        path
          .split('/')
          .every(
            (part) => /^[A-Za-z0-9._-]+$/.test(part) && !part.endsWith('.'),
          ),
    )
  );
}

function localPathShape(path: string) {
  return !path.includes('\0') && /^(\/(?!\/)|[a-z]:[/\\])/i.test(path);
}

function validSort(value: unknown): value is TreeSort {
  return (
    record(value) &&
    (value.side === 'left' || value.side === 'right') &&
    (value.column === 'name' ||
      value.column === 'size' ||
      value.column === 'modified') &&
    typeof value.descending === 'boolean'
  );
}

function nameKey(name: string) {
  return name.normalize('NFC').toLowerCase();
}

function checkedName(name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > sessionNameLimit)
    throw Error(`세션 이름을 1~${sessionNameLimit}자로 입력하세요.`);
  return trimmed;
}

function readSession(value: unknown): ComparisonSession {
  const invalid = new Error('비교 세션 값이 올바르지 않습니다.');
  if (!record(value)) throw invalid;
  const { name, paths, settings, swapped, sort, scope } = value;
  if (
    typeof name !== 'string' ||
    checkedName(name) !== name ||
    !strings(paths) ||
    paths.length !== 2 ||
    !paths.every(localPathShape) ||
    !record(settings) ||
    typeof swapped !== 'boolean' ||
    (sort !== null && !validSort(sort)) ||
    !strings(scope) ||
    !validScanScope(scope)
  )
    throw invalid;
  const { include, exclude, lastFile } = settings;
  const mode = statusModes.find((item) => item === settings.mode);
  const comparison = comparisonModes.find(
    (item) => item === settings.comparison,
  );
  if (
    !mode ||
    !comparison ||
    !strings(include) ||
    !strings(exclude) ||
    !compilePathScope(include, exclude) ||
    typeof lastFile !== 'string'
  )
    throw invalid;
  return {
    name,
    paths: [paths[0], paths[1]],
    settings: { mode, comparison, include, exclude, lastFile },
    swapped,
    sort: sort && {
      side: sort.side,
      column: sort.column,
      descending: sort.descending,
    },
    scope,
  };
}

export function loadSessions(): ComparisonSession[] {
  try {
    const raw = native ? localStorage.getItem(sessionKey) : null;
    if (raw === null) return [];
    const data: unknown = JSON.parse(raw);
    if (!record(data) || data.version !== 1 || !Array.isArray(data.items))
      throw Error('Invalid comparison session storage');
    const items = data.items.map(readSession);
    if (new Set(items.map(({ name }) => nameKey(name))).size !== items.length)
      throw Error('Duplicate comparison sessions');
    return items;
  } catch {
    throw Error(
      '비교 세션을 읽을 수 없습니다. 기존 저장값은 변경하지 않았습니다.',
    );
  }
}

function writeSessions(items: ComparisonSession[]) {
  try {
    if (!native) throw Error('Desktop storage required');
    localStorage.setItem(sessionKey, JSON.stringify({ version: 1, items }));
    return items;
  } catch {
    throw Error('비교 세션을 저장할 수 없습니다.');
  }
}

function checkDuplicate(items: ComparisonSession[], name: string) {
  if (items.some((item) => nameKey(item.name) === nameKey(name)))
    throw Error('이미 같은 이름의 비교 세션이 있습니다.');
}

export function addSession(entry: ComparisonSession) {
  const items = loadSessions();
  checkDuplicate(items, entry.name);
  return writeSessions([...items, readSession(entry)]);
}

export function renameSession(current: string, draft: string) {
  const name = checkedName(draft);
  const items = loadSessions();
  const selected = items.find((item) => item.name === current);
  if (!selected) throw Error('이름을 바꿀 세션이 없습니다.');
  checkDuplicate(
    items.filter((item) => item !== selected),
    name,
  );
  return writeSessions(
    items.map((item) => (item === selected ? { ...item, name } : item)),
  );
}

export function removeSession(name: string) {
  const items = loadSessions();
  const remaining = items.filter((item) => item.name !== name);
  if (remaining.length === items.length) throw Error('삭제할 세션이 없습니다.');
  return writeSessions(remaining);
}

export async function validateSessionPaths(
  paths: ComparisonSession['paths'],
): Promise<[Source, Source]> {
  const check = async (path: string, side: string): Promise<Source> => {
    try {
      if (
        native &&
        localPathShape(path) &&
        (await invoke('directory', { path, session: true })) === true
      )
        return { path, folder: true };
    } catch {
      // Do not retain native path errors or selection tokens in session data.
    }
    throw Error(`${side} 경로를 로컬 폴더로 확인할 수 없습니다.`);
  };
  return Promise.all([check(paths[0], '왼쪽'), check(paths[1], '오른쪽')]);
}

export function sessionSnapshot(entry: ComparisonSession): ComparisonSession {
  const name = checkedName(entry.name);
  if (!compilePathScope(entry.settings.include, entry.settings.exclude))
    throw Error('잘못된 Include·Exclude 패턴을 수정한 뒤 저장하세요.');
  return readSession({ ...entry, name });
}
