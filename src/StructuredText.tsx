import { useMemo, useState } from 'react';
import { compareStructure, type StructureSide } from './text-structure';

const pageSize = 50;

export function StructuredText({
  left,
  right,
}: {
  left: StructureSide | null;
  right: StructureSide | null;
}) {
  const { changes, errors } = useMemo(
    () => compareStructure(left, right),
    [left, right],
  );
  const [page, setPage] = useState(0);
  const start = page * pageSize;
  const end = Math.min(start + pageSize, changes.length);
  const invalid = errors.some(Boolean);

  return (
    <section className="structured-text" aria-label="구조 비교">
      <div className="paths">
        <strong>{left?.name ?? '파일 없음'}</strong>
        <strong>{right?.name ?? '파일 없음'}</strong>
      </div>
      <div className="tools">
        <span role="status" aria-label="구조 비교 결과">
          {invalid
            ? '구조 비교 불가'
            : changes.length
              ? `구조 변경 ${changes.length}개`
              : '구조 동일'}
        </span>
        <span role="status" aria-label="원본 바이트 비교">
          {left && right
            ? left.original === right.original
              ? '원본 바이트 동일'
              : '원본 바이트 다름'
            : '한쪽 파일만 있음'}
        </span>
        {(left?.draft || right?.draft) && (
          <span>구조는 미저장 초안 포함 · 바이트는 저장본 기준</span>
        )}
      </div>
      {errors.map((error, i) =>
        error ? (
          <p role="alert" key={i}>
            {i === 0 ? '왼쪽' : '오른쪽'}: {error}
          </p>
        ) : null,
      )}
      {changes.length > pageSize && (
        <div className="tools" role="group" aria-label="구조 변경 페이지">
          <button
            type="button"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            이전 경로
          </button>
          <span aria-live="polite">
            {start + 1}–{end} / {changes.length}
          </span>
          <button
            type="button"
            disabled={end === changes.length}
            onClick={() => setPage(page + 1)}
          >
            다음 경로
          </button>
        </div>
      )}
      {changes.length > 0 && (
        <ol aria-label="구조 변경 경로" start={start + 1}>
          {changes.slice(start, end).map(({ action, path }, i) => (
            <li key={start + i}>
              <strong>{action}</strong>{' '}
              <code dir="ltr">{path.join('') || '$'}</code>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
