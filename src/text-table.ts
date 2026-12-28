import type { StructureSide } from './text-structure';

export type TableSide = Omit<StructureSide, 'format'> & {
  format: 'csv' | 'tsv';
};

const maxBytes = 256 * 1024;
const maxRows = 1000;
const maxColumns = 100;
const maxCells = 16_384;

class TableError extends Error {}

function parseTable(value: string, delimiter: string) {
  if (
    value.length > maxBytes ||
    new TextEncoder().encode(value).byteLength > maxBytes
  )
    throw new TableError('테이블 비교는 파일당 256 KiB까지 지원합니다.');

  const source = value.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let offset = 0;
  let cells = 0;
  const endsField = () =>
    offset === source.length ||
    source[offset] === delimiter ||
    source[offset] === '\r' ||
    source[offset] === '\n';

  while (offset < source.length) {
    if (rows.length === maxRows)
      throw new TableError(`행은 ${maxRows}개까지 지원합니다.`);
    const row: string[] = [];
    function invalid(): never {
      throw new TableError(
        `${rows.length + 1}행 ${row.length + 1}열의 따옴표가 올바르지 않습니다.`,
      );
    }
    for (;;) {
      if (row.length === maxColumns)
        throw new TableError(`열은 ${maxColumns}개까지 지원합니다.`);
      if (++cells > maxCells)
        throw new TableError(`셀은 ${maxCells}개까지 지원합니다.`);

      let field = '';
      if (source[offset] === '"') {
        offset++;
        for (;;) {
          const quote = source.indexOf('"', offset);
          if (quote < 0) invalid();
          field += source.slice(offset, quote);
          offset = quote + 1;
          if (source[offset] !== '"') break;
          field += '"';
          offset++;
        }
        if (!endsField()) invalid();
      } else {
        const start = offset;
        while (!endsField()) {
          if (source[offset] === '"') invalid();
          offset++;
        }
        field = source.slice(start, offset);
      }
      row.push(field);
      if (source[offset] !== delimiter) break;
      offset++;
    }
    rows.push(row);
    if (source[offset] === '\r' && source[offset + 1] === '\n') offset += 2;
    else if (offset < source.length) offset++;
  }
  return rows;
}

function readTable(side: TableSide | null): {
  rows: string[][];
  error?: string;
} {
  if (!side) return { rows: [] };
  try {
    return { rows: parseTable(side.value, side.format === 'csv' ? ',' : '\t') };
  } catch (error) {
    if (!(error instanceof TableError)) throw error;
    return { rows: [], error: error.message };
  }
}

function columnPositions(rows: string[][], header: boolean) {
  const positions = new Map<string, { index: number; name?: string }>();
  const occurrences = new Map<string, number>();
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  for (let index = 0; index < width; index++) {
    const name = header ? rows[0]?.[index] : undefined;
    if (name === undefined) {
      positions.set(`#${index}`, { index });
    } else {
      const occurrence = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, occurrence);
      positions.set(JSON.stringify([name, occurrence]), { index, name });
    }
  }
  return positions;
}

export function cellChange(
  left: string | undefined,
  right: string | undefined,
) {
  if (left === right) return null;
  if (left === undefined) return '추가';
  if (right === undefined) return '삭제';
  return '변경';
}

export function compareTable(
  left: TableSide | null,
  right: TableSide | null,
  header: boolean,
) {
  const before = readTable(left);
  const after = readTable(right);
  const errors = [before.error, after.error];
  const leftPositions = columnPositions(before.rows, header);
  const rightPositions = columnPositions(after.rows, header);
  const leftRows = header ? before.rows.slice(1) : before.rows;
  const rightRows = header ? after.rows.slice(1) : after.rows;
  const rowCount = Math.max(leftRows.length, rightRows.length);
  let addedColumns = 0;
  let removedColumns = 0;
  let reordered = false;
  let previousRight = -1;
  const keys = new Set([...leftPositions.keys(), ...rightPositions.keys()]);
  const columns = Array.from(keys, (key) => {
    const a = leftPositions.get(key);
    const b = rightPositions.get(key);
    if (!a) addedColumns++;
    else if (!b) removedColumns++;
    else {
      if (b.index < previousRight) reordered = true;
      previousRight = b.index;
    }
    return {
      key,
      name: a?.name ?? b?.name,
      left: a?.index ?? -1,
      right: b?.index ?? -1,
    };
  });

  let changedCells = 0;
  for (let index = 0; index < rowCount; index++) {
    const a = leftRows[index];
    const b = rightRows[index];
    for (const column of columns) {
      if (a?.[column.left] !== b?.[column.right]) changedCells++;
    }
  }

  return {
    errors,
    leftRows,
    rightRows,
    rowCount,
    columns,
    addedColumns,
    removedColumns,
    reordered,
    changedCells,
  };
}
