import { useMemo, useState } from 'react';
import { cellChange, compareTable, type TableSide } from './text-table';

const rowsPerPage = 25;
const columnsPerPage = 12;

function Value({ value }: { value: string | undefined }) {
  if (value === undefined) return <em>(셀 없음)</em>;
  if (value === '') return <em>(빈 값)</em>;
  return <code dir="ltr">{value}</code>;
}

function Cell({
  left,
  right,
}: {
  left: string | undefined;
  right: string | undefined;
}) {
  const action = cellChange(left, right);
  return (
    <td data-change={action ?? undefined}>
      {action ? (
        <>
          <strong>{action}</strong>
          <div>
            왼쪽: <Value value={left} />
          </div>
          <div>
            오른쪽: <Value value={right} />
          </div>
        </>
      ) : (
        <Value value={left} />
      )}
    </td>
  );
}

function PageControls({
  axis,
  page,
  size,
  total,
  onPage,
}: {
  axis: '행' | '열';
  page: number;
  size: number;
  total: number;
  onPage: (page: number) => void;
}) {
  if (total <= size) return null;
  const end = Math.min((page + 1) * size, total);
  return (
    <div className="table-pages" role="group" aria-label={`${axis} 페이지`}>
      <button
        type="button"
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
      >
        이전 {axis}
      </button>
      <span aria-live="polite">
        {page * size + 1}–{end} / {total}
      </span>
      <button
        type="button"
        disabled={end === total}
        onClick={() => onPage(page + 1)}
      >
        다음 {axis}
      </button>
    </div>
  );
}

function formatLabel(side: TableSide | null) {
  if (!side) return '파일 없음';
  return side.format === 'csv' ? 'CSV (쉼표)' : 'TSV (탭)';
}

export function TableText({
  left,
  right,
}: {
  left: TableSide | null;
  right: TableSide | null;
}) {
  const [header, setHeader] = useState(false);
  const [rowPage, setRowPage] = useState(0);
  const [columnPage, setColumnPage] = useState(0);
  const {
    errors,
    leftRows,
    rightRows,
    rowCount,
    columns,
    addedColumns,
    removedColumns,
    reordered,
    changedCells,
  } = useMemo(() => compareTable(left, right, header), [left, right, header]);
  const invalid = errors.some(Boolean);
  const addedRows = rowCount - leftRows.length;
  const removedRows = rowCount - rightRows.length;
  const firstRow = rowPage * rowsPerPage;
  const firstColumn = columnPage * columnsPerPage;
  const visibleColumns = columns.slice(
    firstColumn,
    firstColumn + columnsPerPage,
  );
  const visibleRows = Math.min(rowCount - firstRow, rowsPerPage);

  return (
    <section
      className="structured-text table-comparison"
      aria-label="테이블 비교"
    >
      <div className="paths">
        <strong>{left?.name ?? '파일 없음'}</strong>
        <strong>{right?.name ?? '파일 없음'}</strong>
      </div>
      <div className="tools">
        <span>
          왼쪽: {formatLabel(left)} · 오른쪽: {formatLabel(right)}
        </span>
        <label>
          <input
            type="checkbox"
            checked={header}
            onChange={(event) => {
              setHeader(event.target.checked);
              setRowPage(0);
              setColumnPage(0);
            }}
          />{' '}
          첫 행을 헤더로 사용
        </label>
        <span>
          행: 데이터 순번 · 열:{' '}
          {header ? '헤더 이름과 등장 순번 (헤더 밖은 열 번호)' : '열 번호'}
        </span>
      </div>
      <div className="tools">
        <span role="status" aria-label="테이블 비교 결과">
          {invalid ? '테이블 비교 불가' : `셀 차이 ${changedCells}개`}
        </span>
        {!invalid && (
          <>
            <span>
              행 추가 {addedRows}개 · 삭제 {removedRows}개
            </span>
            <span>
              열 추가 {addedColumns}개 · 삭제 {removedColumns}개
            </span>
            {reordered && <span>공통 열 순서 변경</span>}
          </>
        )}
        <span role="status" aria-label="원본 바이트 비교">
          {left && right
            ? left.original === right.original
              ? '원본 바이트 동일'
              : '원본 바이트 다름'
            : '한쪽 파일만 있음'}
        </span>
        {(left?.draft || right?.draft) && (
          <span>테이블은 미저장 초안 포함 · 바이트는 저장본 기준</span>
        )}
      </div>
      {errors.map((error, i) =>
        error ? (
          <p role="alert" key={i}>
            {i === 0 ? '왼쪽' : '오른쪽'}: {error}
          </p>
        ) : null,
      )}
      {!invalid && columns.length > 0 && (
        <>
          {(rowCount > rowsPerPage || columns.length > columnsPerPage) && (
            <div className="tools">
              <PageControls
                axis="행"
                page={rowPage}
                size={rowsPerPage}
                total={rowCount}
                onPage={setRowPage}
              />
              <PageControls
                axis="열"
                page={columnPage}
                size={columnsPerPage}
                total={columns.length}
                onPage={setColumnPage}
              />
            </div>
          )}
          <div
            className="table-grid"
            tabIndex={0}
            role="region"
            aria-label="셀 목록"
          >
            <table aria-label="셀 비교">
              <thead>
                <tr>
                  <th scope="col">데이터 행</th>
                  {visibleColumns.map((column) => {
                    const action =
                      column.left < 0
                        ? '추가'
                        : column.right < 0
                          ? '삭제'
                          : undefined;
                    return (
                      <th scope="col" key={column.key} data-change={action}>
                        {column.name !== undefined && (
                          <Value value={column.name} />
                        )}
                        <div>
                          왼쪽 {column.left < 0 ? '없음' : column.left + 1} /
                          오른쪽 {column.right < 0 ? '없음' : column.right + 1}
                        </div>
                        {action && <strong>{action}</strong>}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: visibleRows }, (_, index) => {
                  const row = firstRow + index;
                  const a = leftRows[row];
                  const b = rightRows[row];
                  const action = !a ? '추가' : !b ? '삭제' : undefined;
                  return (
                    <tr key={row}>
                      <th scope="row" data-change={action}>
                        행 {row + 1}
                        {action ? ` · ${action}` : ''}
                      </th>
                      {visibleColumns.map((column) => (
                        <Cell
                          key={column.key}
                          left={a?.[column.left]}
                          right={b?.[column.right]}
                        />
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
