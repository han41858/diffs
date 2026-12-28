const maxEntries = 1024;
const maxEntryBytes = 2 * 1024 * 1024;
const maxTotalBytes = 16 * 1024 * 1024;
const invalid = 'ZIP 구조가 손상되었거나 지원하지 않는 형식입니다.';
const unsafePath = 'ZIP에 안전하지 않거나 중복된 경로가 있습니다.';
const corruptBody = 'ZIP 항목의 본문이 손상되었습니다.';
const limit = 'ZIP 항목 수 또는 압축 해제 크기 한도를 초과했습니다.';
const descriptor = 0x0008;

type Entry = {
  dir: boolean;
  body?: {
    data: Uint8Array;
    size: number;
    crc: number;
    flags: number;
    method: number;
  };
};
type Archive = Map<string, Entry>;
type Status = 'left' | 'right' | 'changed' | 'same' | 'unknown';
export type ZipRow = {
  path: string;
  left?: boolean;
  right?: boolean;
  status: Status;
  notice?: string;
};

function requireZip(ok: boolean, message = invalid): asserts ok {
  if (!ok) throw Error(message);
}

function equalBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export function parseZip(bytes: Uint8Array): Archive {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (i: number) => view.getUint16(i, true);
  const u32 = (i: number) => view.getUint32(i, true);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  // Do not interpret alternate names, ZIP64, or attributes that can carry links.
  function checkExtra(start: number, end: number) {
    for (let i = start; i < end;) {
      requireZip(i + 4 <= end);
      const tag = u16(i);
      requireZip(
        tag === 0x5455 || tag === 0x7875 || tag === 0x000a,
        '지원하지 않는 ZIP 확장 필드가 있습니다.',
      );
      i += 4 + u16(i + 2);
      requireZip(i <= end);
    }
  }

  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 65535);
  while (end >= earliest) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length)
      break;
    end--;
  }
  requireZip(end >= earliest);
  const count = u16(end + 10);
  const start = u32(end + 16);
  requireZip(u32(end + 4) === 0 && u16(end + 8) === count);
  requireZip(count <= maxEntries, limit);
  requireZip(start + u32(end + 12) === end);

  const entries: Archive = new Map();
  const ranges: {
    local: number;
    dataEnd: number;
    trail: boolean;
    crc: number;
    packed: number;
    size: number;
  }[] = [];
  let total = 0;
  let at = start;
  for (let i = 0; i < count; i++) {
    requireZip(at + 46 <= end && u32(at) === 0x02014b50);
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const crc = u32(at + 16);
    const packed = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const nameEnd = at + 46 + nameLength;
    const extraEnd = nameEnd + u16(at + 30);
    const next = extraEnd + u16(at + 32);
    const attrs = u32(at + 38);
    const local = u32(at + 42);
    requireZip(next <= end && u16(at + 34) === 0);
    requireZip(nameLength > 0 && nameLength <= 1024, unsafePath);
    checkExtra(nameEnd, extraEnd);
    const nameBytes = bytes.subarray(at + 46, nameEnd);
    requireZip(
      Boolean(flags & 0x0800) || nameBytes.every((byte) => byte < 128),
      'ZIP 경로는 ASCII 또는 UTF-8만 지원합니다.',
    );
    let name: string;
    try {
      name = decoder.decode(nameBytes);
    } catch {
      throw Error('ZIP 경로가 올바른 UTF-8이 아닙니다.');
    }
    const dir = name.endsWith('/');
    const path = dir ? name.slice(0, -1) : name;
    const parts = path.split('/');
    requireZip(
      !/[\p{Cc}\p{Cf}\\:]/u.test(path) &&
        parts.length <= 32 &&
        parts.every((part) => part !== '' && part !== '.' && part !== '..'),
      unsafePath,
    );
    const kind = (attrs >>> 16) & 0xf000;
    requireZip(
      (kind === 0 || kind === (dir ? 0x4000 : 0x8000)) &&
        !(attrs & 0x0408) &&
        (!(attrs & 0x10) || dir),
      'ZIP에 링크 또는 지원하지 않는 항목 유형이 있습니다.',
    );
    total += size;
    requireZip(size <= maxEntryBytes && total <= maxTotalBytes, limit);
    requireZip(!dir || size === 0);

    requireZip(local + 30 <= start && u32(local) === 0x04034b50);
    requireZip(u16(local + 6) === flags && u16(local + 8) === method);
    requireZip(u16(local + 26) === nameLength);
    const localNameEnd = local + 30 + nameLength;
    const dataStart = localNameEnd + u16(local + 28);
    const dataEnd = dataStart + packed;
    requireZip(dataEnd <= start);
    requireZip(equalBytes(nameBytes, bytes.subarray(local + 30, localNameEnd)));
    checkExtra(localNameEnd, dataStart);
    const trail = Boolean(flags & descriptor);
    const headerMatches = (offset: number, expected: number) => {
      const value = u32(local + offset);
      return value === expected || (trail && value === 0);
    };
    requireZip(
      headerMatches(14, crc) &&
        headerMatches(18, packed) &&
        headerMatches(22, size),
    );
    ranges.push({ local, dataEnd, trail, crc, packed, size });

    const existing = entries.get(path);
    requireZip(
      !existing || (dir && existing.dir && !existing.body),
      unsafePath,
    );
    entries.set(path, {
      dir,
      body: {
        data: bytes.subarray(dataStart, dataEnd),
        size,
        crc,
        flags,
        method,
      },
    });
    for (let slash = path.lastIndexOf('/'); slash >= 0;) {
      const parent = path.slice(0, slash);
      const entry = entries.get(parent);
      requireZip(!entry || entry.dir, unsafePath);
      if (entry) break;
      entries.set(parent, { dir: true });
      requireZip(entries.size <= maxEntries, limit);
      slash = path.lastIndexOf('/', slash - 1);
    }
    requireZip(entries.size <= maxEntries, limit);
    at = next;
  }
  requireZip(at === end);

  // Each local record must occupy its own range. A descriptor, when present,
  // must agree with the central directory and end at the next record.
  ranges.sort((a, b) => a.local - b.local);
  requireZip((ranges[0]?.local ?? start) === 0);
  for (const [i, record] of ranges.entries()) {
    const boundary = ranges[i + 1]?.local ?? start;
    const remaining = boundary - record.dataEnd;
    if (!record.trail) {
      requireZip(remaining === 0);
      continue;
    }
    requireZip(remaining === 12 || remaining === 16);
    if (remaining === 16) requireZip(u32(record.dataEnd) === 0x08074b50);
    const fields = boundary - 12;
    requireZip(
      u32(fields) === record.crc &&
        u32(fields + 4) === record.packed &&
        u32(fields + 8) === record.size,
    );
  }
  return entries;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let i = 0; i < 8; i++) byte = (byte >>> 1) ^ (byte & 1 ? 0xedb88320 : 0);
  return byte;
});

async function inflate(data: Uint8Array, size: number, signal: AbortSignal) {
  let decoder: DecompressionStream;
  try {
    decoder = new DecompressionStream('deflate-raw');
  } catch {
    throw Error('이 환경은 ZIP Deflate 해제를 지원하지 않습니다.');
  }
  let offset = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      signal.throwIfAborted();
      if (offset === data.length) {
        controller.close();
      } else {
        const next = Math.min(offset + 1024, data.length);
        controller.enqueue(Uint8Array.from(data.subarray(offset, next)));
        offset = next;
      }
    },
  });
  const reader = input.pipeThrough(decoder, { signal }).getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  const output = new Uint8Array(size);
  let written = 0;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        signal.throwIfAborted();
        throw Error(corruptBody);
      }
      signal.throwIfAborted();
      if (chunk.done) break;
      requireZip(
        chunk.value.length <= size - written,
        'ZIP 압축 해제 출력이 선언된 크기 한도를 초과했습니다.',
      );
      output.set(chunk.value, written);
      written += chunk.value.length;
      // Let cancellation reach the reader even if decoded chunks are queued.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    requireZip(written === size, corruptBody);
    return output;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readEntry(entry: Entry | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!entry?.body) return new Uint8Array(0);
  const { data, size, crc, flags, method } = entry.body;
  requireZip(!(flags & 0x2041), '암호화된 ZIP 항목은 비교할 수 없습니다.');
  requireZip(
    !(flags & ~0x080e) && (method === 0 || method === 8),
    '지원하지 않는 ZIP 압축 방식 또는 옵션입니다.',
  );
  const plain = method === 0 ? data : await inflate(data, size, signal);
  requireZip(plain.length === size, corruptBody);
  let checksum = 0xffffffff;
  for (const byte of plain)
    checksum = crcTable[(checksum ^ byte) & 255] ^ (checksum >>> 8);
  requireZip((checksum ^ 0xffffffff) >>> 0 === crc, corruptBody);
  return plain;
}

export async function compareZip(
  left: Archive,
  right: Archive,
  signal: AbortSignal,
): Promise<ZipRow[]> {
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const rows = new Map<string, ZipRow>();
  for (const [i, path] of paths.entries()) {
    if (i % 16 === 0)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    signal.throwIfAborted();
    const a = left.get(path);
    const b = right.get(path);
    const row: ZipRow = {
      path,
      left: a?.dir,
      right: b?.dir,
      status: 'unknown',
    };
    try {
      const x = await readEntry(a, signal);
      const y = await readEntry(b, signal);
      if (!a) row.status = 'right';
      else if (!b) row.status = 'left';
      else
        row.status = a.dir === b.dir && equalBytes(x, y) ? 'same' : 'changed';
    } catch (error) {
      signal.throwIfAborted();
      row.notice = error instanceof Error ? error.message : corruptBody;
    }
    rows.set(path, row);
  }
  // Propagate leaf verdicts to shared directories, deepest paths first.
  for (let i = paths.length - 1; i >= 0; i--) {
    const path = paths[i];
    const slash = path.lastIndexOf('/');
    if (slash < 0) continue;
    const child = rows.get(path)!;
    const parent = rows.get(path.slice(0, slash));
    if (parent?.left !== true || parent.right !== true) continue;
    if (child.status === 'unknown') {
      parent.status = 'unknown';
      parent.notice ??= '미확정 하위 항목이 있습니다.';
    } else if (child.status !== 'same' && parent.status === 'same') {
      parent.status = 'changed';
    }
  }
  signal.throwIfAborted();
  return [...rows.values()];
}
