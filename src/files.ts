import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';

export type Source = {
  path: string;
  folder: boolean;
  pin?: string;
  share?: boolean;
  files?: Map<string, File>;
};
type Info = { size: number; modified: number };
export type Row = {
  left_dir?: boolean;
  right_dir?: boolean;
  left_dir_modified?: number;
  right_dir_modified?: number;
  path: string;
  left?: Info;
  right?: Info;
  // Present only on discovery rows; directory presence uses the usual flags.
  scan?: { left?: true; right?: true };
  metadata_incomplete?: [boolean, boolean];
  scopeIncomplete?: true;
  status:
    'left' | 'right' | 'changed' | 'same' | 'error' | 'pending' | 'limited';
  error?: string;
};
export const native = isTauri();

export async function fromPath(path: string): Promise<Source> {
  const selection = await invoke<boolean | { pin: string } | { folder: true }>(
    'directory',
    { path },
  );
  if (typeof selection === 'boolean') return { path, folder: selection };
  if ('folder' in selection) return { path, folder: true, share: true };
  return { path, folder: false, pin: selection.pin };
}

export function fromFiles(files: File[], folder: boolean): Source {
  if (!files.length || (!folder && files.length !== 1))
    throw Error('한 번에 하나만 선택하세요.');
  const path = folder
    ? files[0].webkitRelativePath.split('/')[0]
    : files[0].name;
  return {
    path,
    folder,
    files: new Map(
      files.map((f) => [
        folder ? f.webkitRelativePath.slice(path.length + 1) : '',
        f,
      ]),
    ),
  };
}

export async function pick(folder: boolean): Promise<Source | null> {
  if (native) {
    const path = await open({ directory: folder });
    return path ? fromPath(path) : null;
  }
  const files = await new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = folder;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
  return files.length ? fromFiles(files, folder) : null;
}

export function fileName(source: Source, key = '') {
  const file = source.files?.get(key);
  return file?.name ?? (key || source.path).split(/[/\\]/).pop()!;
}

export type TextSnapshot = {
  large?: boolean;
  value: string;
  parent: string;
  revision: string | null;
};

export function textTarget(source: Source, key: string) {
  return { root: source.path, key: key || null };
}

export class BinaryTextError extends Error {}
const nulText = '바이너리 파일은 열 수 없습니다.';
const invalidUtf8 = 'UTF-8로 읽을 수 없습니다.';

export async function withReadRequest<T>(
  signal: AbortSignal,
  read: (requestId: string) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const requestId = native ? crypto.randomUUID() : '';
  const cancel = () => {
    if (native) void invoke('cancel_text_read', { requestId }).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await read(requestId);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // On failure the other side may still be reading with the same ID.
    if (!signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function readText(
  source: Source,
  key: string,
  requestId: string,
  signal: AbortSignal,
): Promise<{
  value: string;
  snapshot?: TextSnapshot;
  readOnly?: boolean;
  large?: boolean;
}> {
  signal.throwIfAborted();
  if (!source.files) {
    let snapshot: TextSnapshot;
    try {
      snapshot = await invoke<TextSnapshot>('read_text', {
        requestId,
        ...textTarget(source, key),
        pin: source.pin,
      });
    } catch (error) {
      // Only the native text-format rejections allow reopening as bytes.
      const message = error instanceof Error ? error.message : error;
      if (message === nulText || message === invalidUtf8)
        throw new BinaryTextError(message);
      throw error;
    }
    signal.throwIfAborted();
    if (snapshot.large)
      return { value: snapshot.value, large: true, readOnly: true };
    return source.pin
      ? { value: snapshot.value, readOnly: true }
      : { value: snapshot.value, snapshot };
  }
  const file = source.files.get(key);
  if (!file) throw Error('선택한 텍스트 파일을 찾을 수 없습니다.');
  if (file.size > 8 * 1024 * 1024)
    throw Error('텍스트는 파일당 8 MiB까지 비교할 수 있습니다.');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  const large = file.size > 5 * 1024 * 1024;
  const chunk = large ? 1024 * 1024 : file.size;
  for (let i = 0; i < file.size; i += chunk) {
    signal.throwIfAborted();
    const part = large ? file.slice(i, i + chunk) : file;
    const bytes = new Uint8Array(await part.arrayBuffer());
    signal.throwIfAborted();
    if (bytes.includes(0)) throw new BinaryTextError(nulText);
    try {
      parts.push(decoder.decode(bytes, { stream: i + chunk < file.size }));
    } catch {
      throw new BinaryTextError(invalidUtf8);
    }
  }
  return { value: parts.join(''), large, readOnly: true };
}

export async function readBinary(
  source: Source,
  key: string,
  requestId: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  const limit = 1024 * 1024;
  const tooLarge =
    'Hex 비교는 파일당 1 MiB까지 읽을 수 있습니다. 비교하지 않았습니다.';
  const incomplete = 'Hex 파일을 끝까지 읽지 못했습니다.';
  let buffer: ArrayBuffer;
  if (source.files) {
    const file = source.files.get(key);
    if (!file) throw Error('선택한 Hex 파일을 찾을 수 없습니다.');
    if (file.size > limit) throw Error(tooLarge);
    buffer = await file.arrayBuffer();
    if (buffer.byteLength !== file.size) throw Error(incomplete);
  } else {
    buffer = await invoke<ArrayBuffer>('read_binary', {
      requestId,
      ...textTarget(source, key),
      pin: source.pin,
    });
  }
  signal.throwIfAborted();
  if (!(buffer instanceof ArrayBuffer)) throw Error(incomplete);
  if (buffer.byteLength > limit) throw Error(tooLarge);
  return new Uint8Array(buffer);
}

export async function readImage(
  source: Source,
  key: string,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  signal.throwIfAborted();
  const limit = 16 * 1024 * 1024;
  const tooLarge = '이미지는 파일당 16 MiB까지 열 수 있습니다.';
  let bytes: ArrayBuffer;
  if (!source.files) {
    bytes = source.folder
      ? await invoke<ArrayBuffer>('read_image', { root: source.path, key })
      : await invoke<ArrayBuffer>('read_image_file', {
          path: source.path,
          pin: source.pin,
        });
  } else {
    const file = source.files.get(key);
    if (!file) throw Error('선택한 이미지 파일을 찾을 수 없습니다.');
    if (file.size > limit) throw Error(tooLarge);
    bytes = await file.arrayBuffer();
  }
  signal.throwIfAborted();
  if (bytes.byteLength > limit) throw Error(tooLarge);
  return bytes;
}

async function equal(a: File, b: File, signal: AbortSignal) {
  if (a.size !== b.size) return false;
  const chunk = 65536;
  for (let i = 0; i < a.size; i += chunk) {
    if (signal.aborted) throw Error('폴더 비교가 취소되었습니다.');
    const x = new Uint8Array(await a.slice(i, i + chunk).arrayBuffer());
    const y = new Uint8Array(await b.slice(i, i + chunk).arrayBuffer());
    if (!x.every((v, j) => v === y[j])) return false;
  }
  return true;
}

export async function resolveComparison(
  left: Source,
  right: Source,
  id: string,
  previous: Row,
  signal: AbortSignal,
): Promise<{ id: string; row: Row }> {
  const path = previous.path;
  if (!left.files || !right.files)
    return invoke('resolve_comparison', { id, path });
  const a = left.files.get(path);
  const b = right.files.get(path);
  if (!a || !b) throw Error('양쪽 파일이 필요합니다.');
  const status = (await equal(a, b, signal)) ? 'same' : 'changed';
  return { id, row: { ...previous, status } };
}

export function cancelComparison(id: string) {
  if (native) void invoke('cancel_comparison', { id }).catch(() => {});
}

export type ScanEntry = {
  side: 'left' | 'right';
  path: string;
  directory: boolean;
};

// A child establishes that its ancestors are directories on the same side.
// Stop at an already known ancestor: its own ancestors are already present.
export function mergeScanEntries(
  byPath: Map<string, Row>,
  entries: ScanEntry[],
) {
  let changed = false;
  for (const entry of entries) {
    let { path, directory } = entry;
    const side = entry.side;
    const dirFlag = `${side}_dir` as const;
    while (path) {
      const previous = byPath.get(path);
      if (
        previous &&
        (!previous.scan ||
          (directory ? previous[dirFlag] : previous.scan[side]))
      )
        break;
      const row: Row = previous ?? { path, status: 'pending', scan: {} };
      byPath.set(
        path,
        directory
          ? { ...row, [dirFlag]: true }
          : { ...row, scan: { ...row.scan, [side]: true } },
      );
      changed = true;
      const separator = path.lastIndexOf('/');
      if (separator < 0) break;
      path = path.slice(0, separator);
      directory = true;
    }
  }
  return changed;
}

export type ComparisonProgress = { id: string } & (
  | { phase: 'started' }
  | { phase: 'scanning'; left: number; right: number; entries?: ScanEntry[] }
  | { phase: 'metadata'; completed: number; total: number; rows?: Row[] }
);

type InitialComparison = {
  signal: AbortSignal;
  report: (event: ComparisonProgress) => void;
};
type ComparisonResult = { id: string; rows: Row[] };

async function startNativeComparison(
  roots: { left: string; right: string },
  { signal, report }: InitialComparison,
): Promise<ComparisonResult> {
  signal.throwIfAborted();
  const progress = new Channel<ComparisonProgress>();
  let session: string | undefined;
  let cancelled: string | undefined;
  function cancel() {
    if (!session || session === cancelled) return;
    cancelled = session;
    cancelComparison(session);
  }
  progress.onmessage = (event) => {
    session ??= event.id;
    if (event.id !== session) return;
    if (signal.aborted) cancel();
    // Forward scan and metadata deltas intact. The first event orders registration.
    report(event);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await invoke<ComparisonResult>('start_comparison', {
      ...roots,
      progress,
    });
    if (session !== undefined && session !== result.id) {
      cancelComparison(result.id);
      throw Error('폴더 비교 응답이 현재 요청과 일치하지 않습니다.');
    }
    session = result.id;
    signal.throwIfAborted();
    return result;
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    progress.onmessage = () => {};
  }
}

async function comparisonTurn(signal: AbortSignal) {
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  signal.throwIfAborted();
}

async function parentFolders(files: Map<string, File>, signal?: AbortSignal) {
  const dirs = new Set<string>();
  let visited = 0;
  for (const path of files.keys()) {
    if (signal && ++visited % 512 === 0) await comparisonTurn(signal);
    let parent = path;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      if (dirs.has(parent)) break;
      dirs.add(parent);
    }
  }
  return dirs;
}

let browserComparisonId = 0;

export async function startComparison(
  left: Source,
  right: Source,
  replacementSide?: 0 | 1,
  initial?: InitialComparison,
  refresh = false,
  scanExclusions?: string[],
): Promise<ComparisonResult & { omitted?: string[] }> {
  if (!left.files || !right.files) {
    const roots = {
      left: left.path,
      right: right.path,
      ...(refresh ? { refresh } : {}),
      ...(scanExclusions === undefined ? {} : { scanExclusions }),
    };
    if (replacementSide !== undefined)
      return invoke('replace_comparison', {
        ...roots,
        replaceLeft: replacementSide === 0,
      });
    return initial
      ? startNativeComparison(roots, initial)
      : invoke('start_comparison', roots);
  }
  const id = `browser-${++browserComparisonId}`;
  const signal = initial?.signal;
  if (initial) {
    initial.report({
      id,
      phase: 'scanning',
      left: left.files.size,
      right: right.files.size,
    });
    await comparisonTurn(initial.signal);
  }
  const rows: Row[] = [];
  const leftDirs = await parentFolders(left.files, signal);
  const rightDirs = await parentFolders(right.files, signal);
  const info = (f?: File) => f && { size: f.size, modified: f.lastModified };
  const paths = [
    ...new Set([
      ...left.files.keys(),
      ...right.files.keys(),
      ...leftDirs,
      ...rightDirs,
    ]),
  ].sort();
  let reported = 0;
  const reportMetadata = () => {
    initial?.report({
      id,
      phase: 'metadata',
      completed: rows.length,
      total: paths.length,
      rows: rows.slice(reported),
    });
    reported = rows.length;
  };
  reportMetadata();
  for (const path of paths) {
    if (signal && rows.length % 512 === 0) {
      if (rows.length) reportMetadata();
      await comparisonTurn(signal);
    }
    const a = left.files.get(path),
      b = right.files.get(path);
    const row: Row = {
      path,
      left: info(a),
      right: info(b),
      status: 'error',
      left_dir: leftDirs.has(path),
      right_dir: rightDirs.has(path),
    };
    if (row.left_dir || row.right_dir) {
      if (a || b) row.error = '파일과 폴더의 경로가 겹칩니다.';
      else
        row.status = !row.left_dir ? 'right' : !row.right_dir ? 'left' : 'same';
      rows.push(row);
      continue;
    }
    row.status = !a
      ? 'right'
      : !b
        ? 'left'
        : a.size === b.size
          ? 'pending'
          : 'changed';
    rows.push(row);
  }
  if (rows.length) reportMetadata();
  return { id, rows };
}
