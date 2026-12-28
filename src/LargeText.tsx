import { useEffect, useState } from 'react';
import type { TextFile } from './Text';

type Block = { values: string[]; different: boolean };

// Advance each side independently so even offset emoji runs have a bounded page.
function reader(text: string) {
  let offset = 0;
  return () => {
    const start = offset;
    for (let n = 0; n < 4096 && offset < text.length; n++) {
      offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
    }
    return text.slice(start, offset);
  };
}

function highlight(value: string, other: string) {
  if (!value) return <em>파일 끝</em>;
  if (value === other) return value;
  const a = Array.from(value),
    b = Array.from(other);
  let start = 0,
    suffix = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (
    suffix < Math.min(a.length, b.length) - start &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix++;
  const end = a.length - suffix;
  return (
    <>
      {a.slice(0, start).join('')}
      <mark>{a.slice(start, end).join('')}</mark>
      {a.slice(end).join('')}
    </>
  );
}

export function LargeText({
  files,
  swapped,
  onCancel,
}: {
  files: [TextFile, TextFile];
  swapped: boolean;
  onCancel: () => void;
}) {
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [index, setIndex] = useState(0);
  const [complete, setComplete] = useState(false);
  useEffect(() => {
    const read = files.map((file) => reader(file.value));
    let timer: number;
    function batch() {
      const next: Block[] = [];
      let done = false;
      for (let n = 0; n < 32; n++) {
        const values = read.map((advance) => advance());
        if (!values[0] && !values[1]) {
          done = true;
          break;
        }
        next.push({ values, different: values[0] !== values[1] });
      }
      setBlocks((old) => old.concat(next));
      if (done) setComplete(true);
      else timer = window.setTimeout(batch, 0);
    }
    timer = window.setTimeout(batch, 0);
    return () => clearTimeout(timer);
  }, [files]);
  const block = blocks[index];
  const order = swapped ? [1, 0] : [0, 1];
  const count = blocks.filter((item) => item.different).length;
  const prev = blocks
    .slice(0, index)
    .map((item) => item.different)
    .lastIndexOf(true);
  const next = blocks.findIndex((item, i) => i > index && item.different);
  return (
    <section className="large-text" aria-label="대용량 텍스트 비교">
      <p>
        5 MiB 초과 · 읽기 전용 · 공백과 줄바꿈을 포함해 같은 위치의 원문을
        비교합니다.
      </p>
      <div className="tools">
        <span role="status">
          {complete
            ? count
              ? '다른 구간 ' + count + '개'
              : files.some((file) => file.missing)
                ? '한쪽 파일만 있음'
                : '전체 동일'
            : '비교 중…'}
        </span>
        {!complete && <button onClick={onCancel}>비교 취소</button>}
        <button disabled={prev < 0} onClick={() => setIndex(prev)}>
          이전 차이
        </button>
        <button disabled={index === 0} onClick={() => setIndex(index - 1)}>
          이전 구간
        </button>
        <span>
          {block ? index + 1 : 0} / {blocks.length}
        </span>
        <button
          disabled={index + 1 >= blocks.length}
          onClick={() => setIndex(index + 1)}
        >
          다음 구간
        </button>
        <button disabled={next < 0} onClick={() => setIndex(next)}>
          다음 차이
        </button>
      </div>
      {block && (
        <>
          <div className="paths">
            {order.map((side, i) => (
              <strong key={i}>{files[side].name}</strong>
            ))}
          </div>
          <div
            className="large-pages"
            key={index}
            data-different={block.different}
          >
            {order.map((side, i) => (
              <pre
                key={i}
                tabIndex={0}
                aria-label={i ? '오른쪽 원문' : '왼쪽 원문'}
              >
                {highlight(block.values[side], block.values[1 - side])}
              </pre>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
