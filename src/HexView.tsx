import { useLayoutEffect, useRef, useState } from 'react';
import type { FileViewer } from './file-viewer';
import { fileName, readBinary, withReadRequest, type Source } from './files';

const columns = 16;
const rowHeight = 24;
const overscan = 4;
const hex = (value: number, width: number) =>
  value.toString(16).toUpperCase().padStart(width, '0');
const byteLabels = Array.from({ length: 256 }, (_, byte) => hex(byte, 2));
type Pane = { name: string; bytes: Uint8Array } | null;
type Panes = [Pane, Pane];

function summarize(files: Panes) {
  const [a, b] = files.map((file) => file?.bytes ?? new Uint8Array(0));
  const common = Math.min(a.length, b.length);
  const length = Math.max(a.length, b.length);
  let first = -1;
  let last = -1;
  let changed = 0;
  for (let i = 0; i < common; i++) {
    if (a[i] !== b[i]) {
      if (first < 0) first = i;
      last = i;
      changed++;
    }
  }
  if (length > common) {
    if (first < 0) first = common;
    last = length - 1;
  }
  return { length, common, changed, first, last };
}

type Summary = ReturnType<typeof summarize>;

export const hexViewer: FileViewer = {
  label: 'Hex',
  async open({ sources, path, signal }) {
    const files = await withReadRequest(signal, async (requestId) => {
      const read = async (source: Source | null): Promise<Pane> =>
        source && {
          name: fileName(source, path),
          bytes: await readBinary(source, path, requestId, signal),
        };
      // Do not retain a partial comparison or start another read on failure.
      const a = await read(sources[0]);
      const b = await read(sources[1]);
      return [a, b] satisfies Panes;
    });
    const summary = summarize(files);
    return function OpenHex({ swapped }) {
      return <HexView files={files} summary={summary} swapped={swapped} />;
    };
  },
};

function HexView({
  files,
  summary,
  swapped,
}: {
  files: Panes;
  summary: Summary;
  swapped: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [firstRow, setFirstRow] = useState(0);
  const [visible, setVisible] = useState(24);
  const [active, setActive] = useState(-1);
  const { length, common, changed, first, last } = summary;
  const [left, right] = swapped ? [files[1], files[0]] : files;
  const rowCount = Math.ceil(length / columns);
  const start = Math.max(0, firstRow - overscan);
  const end = Math.min(rowCount, firstRow + visible + overscan);
  const [a, b] = files;
  const status = !a || !b ? '한쪽 파일만 있음 · ' : '';

  useLayoutEffect(() => {
    const element = scroller.current!;
    const measure = () =>
      setVisible(Math.ceil(element.clientHeight / rowHeight) + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function move(direction: -1 | 1) {
    const bound = direction === 1 ? last : first;
    let offset =
      active < 0 ? (direction === 1 ? first : last) : active + direction;
    while (offset >= first && offset <= last) {
      if (offset >= common || a?.bytes[offset] !== b?.bytes[offset]) {
        const element = scroller.current!;
        element.scrollTop = Math.floor(offset / columns) * rowHeight;
        setFirstRow(Math.floor(element.scrollTop / rowHeight));
        setActive(offset);
        return;
      }
      if (offset === bound) break;
      offset += direction;
    }
  }

  return (
    <section className="hex-view" aria-label="바이너리 Hex 비교">
      <div className="tools">
        <strong>Hex 비교 · 읽기 전용</strong>
        <button
          type="button"
          disabled={first < 0 || active === first}
          onClick={() => move(-1)}
        >
          이전 차이
        </button>
        <button
          type="button"
          disabled={last < 0 || active === last}
          onClick={() => move(1)}
        >
          다음 차이
        </button>
        <span role="status">
          {a && b && first < 0
            ? '전체 바이트 동일'
            : `${status}값 차이 ${changed}바이트 · 한쪽 끝 ${length - common}바이트`}
          {active >= 0 && ` · 오프셋 0x${hex(active, 6)}`}
        </span>
      </div>
      <div
        className="hex-scroll"
        ref={scroller}
        role="region"
        aria-label="좌우 바이트 스크롤"
        tabIndex={0}
        onScroll={(event) =>
          setFirstRow(Math.floor(event.currentTarget.scrollTop / rowHeight))
        }
      >
        <div className="hex-grid hex-head">
          {[left, right].map((file, i) => (
            <div className="hex-pane" key={i}>
              <strong title={file?.name}>
                {i === 0 ? '왼쪽' : '오른쪽'} · {file?.name ?? '파일 없음'}
                {file && ` · ${file.bytes.length}바이트`}
              </strong>
              <div className="hex-line">
                <span>오프셋</span>
                <span>16진수</span>
                <span>문자</span>
              </div>
            </div>
          ))}
        </div>
        <div className="hex-body" style={{ height: rowCount * rowHeight }}>
          <div className="hex-window" style={{ top: start * rowHeight }}>
            {Array.from({ length: Math.max(0, end - start) }, (_, i) => {
              const offset = (start + i) * columns;
              const offsets = Array.from(
                { length: columns },
                (_, j) => offset + j,
              );
              const differences = offsets.map((at) =>
                at >= length
                  ? undefined
                  : at >= common
                    ? 'tail'
                    : a?.bytes[at] !== b?.bytes[at]
                      ? 'value'
                      : undefined,
              );
              return (
                <div
                  className="hex-grid"
                  data-row-offset={offset}
                  key={offset}
                  style={{ height: rowHeight }}
                >
                  {[left, right].map((file, side) => (
                    <div className="hex-line hex-pane" key={side}>
                      <span>{hex(offset, 6)}</span>
                      <span className="hex-bytes">
                        {offsets.map((at, j) => {
                          const byte = file?.bytes[at];
                          const kind = differences[j];
                          return (
                            <span
                              key={at}
                              data-difference={kind}
                              data-active={at === active || undefined}
                              title={
                                kind === 'tail'
                                  ? '한쪽 끝'
                                  : kind === 'value'
                                    ? '값 차이'
                                    : undefined
                              }
                            >
                              {byte !== undefined
                                ? byteLabels[byte]
                                : at < length
                                  ? '--'
                                  : ' '}
                            </span>
                          );
                        })}
                      </span>
                      <span className="hex-chars">
                        {offsets.map((at, j) => {
                          const byte = file?.bytes[at];
                          return (
                            <span key={at} data-difference={differences[j]}>
                              {byte === undefined
                                ? ' '
                                : byte >= 32 && byte <= 126
                                  ? String.fromCharCode(byte)
                                  : '.'}
                            </span>
                          );
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
