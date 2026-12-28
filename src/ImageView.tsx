import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type { FileSides, FileViewer } from './file-viewer';
import { readImage, type Source } from './files';
import { inspectImage } from './image-format';
import {
  comparePixels,
  drawDiffMask,
  type DiffTile,
  type ImageDiff,
  type Rect,
  type Size,
} from './image-diff';

type ImagePane = { image?: HTMLImageElement; error?: string };

async function openImage(
  source: Source | null,
  path: string,
  signal: AbortSignal,
): Promise<ImagePane> {
  if (!source) return {};
  let url: string | undefined;
  const release = () => {
    if (url !== undefined) URL.revokeObjectURL(url);
    url = undefined;
  };
  try {
    const bytes = await readImage(source, path, signal);
    signal.throwIfAborted();
    const { type, width, height } = inspectImage(bytes, path || source.path);
    url = URL.createObjectURL(new Blob([bytes], { type }));
    signal.addEventListener('abort', release, { once: true });
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw Error('이미지를 디코딩할 수 없습니다. 손상 여부를 확인하세요.');
    }
    signal.throwIfAborted();
    const w = image.naturalWidth;
    const h = image.naturalHeight;
    const rotated = type === 'image/jpeg' && w === height && h === width;
    if (!rotated && (w !== width || h !== height)) {
      throw Error('원본 해상도로 이미지를 디코딩할 수 없습니다.');
    }
    return { image };
  } catch (error) {
    signal.removeEventListener('abort', release);
    release();
    signal.throwIfAborted();
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export const imageViewer: FileViewer = {
  label: '이미지',
  async open({ sources, path, signal }) {
    const images = await Promise.all([
      openImage(sources[0], path, signal),
      openImage(sources[1], path, signal),
    ]);
    signal.throwIfAborted();
    return function OpenImages({ swapped }) {
      return (
        <ImageView
          path={path}
          sources={sources}
          images={images}
          swapped={swapped}
        />
      );
    };
  },
};

function useDiff(left?: HTMLImageElement, right?: HTMLImageElement) {
  const [result, setResult] = useState<{ diff?: ImageDiff; error?: string }>(
    {},
  );
  useEffect(() => {
    setResult({});
    if (!left || !right) return;
    const controller = new AbortController();
    void comparePixels(left, right, controller.signal).then(
      (diff) => {
        if (!controller.signal.aborted) setResult({ diff });
      },
      (e: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ error: e instanceof Error ? e.message : String(e) });
        }
      },
    );
    return () => controller.abort();
  }, [left, right]);
  return result;
}

function place({ x, y, width, height }: Rect, frame: Size): CSSProperties {
  return {
    left: `${(x / frame.width) * 100}%`,
    top: `${(y / frame.height) * 100}%`,
    width: `${(width / frame.width) * 100}%`,
    height: `${(height / frame.height) * 100}%`,
  };
}

function MaskCanvas({
  diff,
  frame,
  tile,
}: {
  diff: ImageDiff;
  frame: Size;
  tile?: DiffTile;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => {
      try {
        drawDiffMask(canvas, diff, tile);
        setError('');
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      canvas.width = canvas.height = 0;
    };
  }, [diff, tile]);

  return (
    <>
      <canvas
        ref={ref}
        className="image-mask"
        aria-hidden="true"
        style={place(
          tile ?? { x: 0, y: 0, width: diff.width, height: diff.height },
          frame,
        )}
      />
      {error && <p role="alert">{error}</p>}
    </>
  );
}

function DiffMask({
  diff,
  frame,
  zoom,
}: {
  diff: ImageDiff;
  frame: Size;
  zoom: number;
}) {
  if (!diff.tiles.length) return null;
  // At large scales, avoid merging neighboring source pixels into a capped mask.
  if (zoom > 1 && (diff.width > 4096 || diff.height > 4096)) {
    return diff.tiles.map((tile) => (
      <MaskCanvas
        key={`${tile.x},${tile.y}`}
        diff={diff}
        frame={frame}
        tile={tile}
      />
    ));
  }
  return <MaskCanvas diff={diff} frame={frame} />;
}

// x and y are the source frame fractions at the center of the viewport.
const initialView = { zoom: 1, x: 0.5, y: 0.5 };
type View = typeof initialView;
type Pan = (dx: number, dy: number) => void;
const arrows: Record<string, [number, number] | undefined> = {
  ArrowLeft: [32, 0],
  ArrowRight: [-32, 0],
  ArrowUp: [0, 32],
  ArrowDown: [0, -32],
};

function Stage({
  frame,
  view,
  pan,
  side,
  children,
}: {
  frame: Size;
  view: View;
  pan: Pan;
  side: string;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const pannable = view.zoom > 1;
  function move(dx: number, dy: number) {
    const bounds = content.current?.getBoundingClientRect();
    if (bounds?.width && bounds.height) {
      pan(dx / bounds.width, dy / bounds.height);
    }
  }

  return (
    <div
      className="image-stage"
      data-pannable={pannable || undefined}
      role="group"
      aria-label={`${side} 이미지${pannable ? ' 이동 (방향키)' : ''}`}
      tabIndex={pannable ? 0 : undefined}
      onPointerDown={(event) => {
        if (!pannable || !event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
        };
      }}
      onPointerMove={(event) => {
        const previous = drag.current;
        if (!pannable || previous?.id !== event.pointerId) return;
        const { clientX, clientY } = event;
        move(clientX - previous.x, clientY - previous.y);
        previous.x = clientX;
        previous.y = clientY;
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id === event.pointerId) drag.current = null;
      }}
      onKeyDown={(event) => {
        if (!pannable || event.altKey || event.ctrlKey || event.metaKey) return;
        const delta = arrows[event.key];
        if (!delta) return;
        event.preventDefault();
        move(...delta);
      }}
    >
      <div
        ref={content}
        className="image-frame"
        style={
          {
            '--frame-width': `${frame.width}px`,
            '--frame-ratio': frame.width / frame.height,
            '--image-zoom': view.zoom,
            transform: `translate(${-100 * view.x}%, ${-100 * view.y}%)`,
          } as CSSProperties
        }
      >
        {children}
      </div>
    </div>
  );
}

type Layer = { image: HTMLImageElement; path: string };

function dimensions(image: HTMLImageElement) {
  return `${image.naturalWidth} × ${image.naturalHeight} px`;
}

function Preview({
  image,
  path,
  frame,
  diff,
  view,
  pan,
  side,
  upper,
}: Layer & {
  frame: Size;
  diff?: ImageDiff;
  view: View;
  pan: Pan;
  side: string;
  upper?: Layer & { opacity: number };
}) {
  const layers = upper
    ? [
        { image, path: `왼쪽: ${path}` },
        { ...upper, path: `오른쪽: ${upper.path}` },
      ]
    : [{ image, path }];
  return (
    <>
      <Stage frame={frame} view={view} pan={pan} side={side}>
        {layers.map(({ image, path }, i) => (
          <img
            key={i}
            className="image-original"
            src={image.src}
            alt={path}
            draggable={false}
            style={{
              ...place(
                {
                  x: 0,
                  y: 0,
                  width: image.naturalWidth,
                  height: image.naturalHeight,
                },
                frame,
              ),
              opacity: i === 1 ? upper?.opacity : undefined,
            }}
          />
        ))}
        {diff && <DiffMask diff={diff} frame={frame} zoom={view.zoom} />}
        {diff &&
          layers.map(({ image }, i) => {
            const { naturalWidth: width, naturalHeight: height } = image;
            const extra = [
              { x: diff.width, y: 0, width: width - diff.width, height },
              {
                x: 0,
                y: diff.height,
                width: diff.width,
                height: height - diff.height,
              },
            ];
            return (
              <div key={i} aria-hidden="true">
                {extra.map((rect, j) =>
                  rect.width > 0 && rect.height > 0 ? (
                    <span
                      key={j}
                      className="image-extra"
                      style={place(rect, frame)}
                    />
                  ) : null,
                )}
              </div>
            );
          })}
      </Stage>
      <p className="image-size">
        {upper
          ? `왼쪽 원본: ${dimensions(image)} · 오른쪽 원본: ${dimensions(upper.image)}`
          : `원본: ${dimensions(image)}`}
      </p>
    </>
  );
}

function ImageView({
  path,
  sources,
  images,
  swapped,
}: {
  path: string;
  sources: FileSides;
  images: [ImagePane, ImagePane];
  swapped: boolean;
}) {
  const [left, right] = images;
  // The overlap mask is symmetric; only the pane order needs to change.
  const { diff, error } = useDiff(left.image, right.image);
  const panes = [
    { ...left, source: sources[0] },
    { ...right, source: sources[1] },
  ];
  if (swapped) panes.reverse();
  const [highlight, setHighlight] = useState(true);
  const [view, setView] = useState(initialView);
  const [overlaid, setOverlaid] = useState(false);
  const [opacity, setOpacity] = useState(50);
  function zoomBy(factor: number) {
    setView((current) => {
      const zoom = Math.min(8, Math.max(0.25, current.zoom * factor));
      return { ...(zoom <= 1 ? initialView : current), zoom };
    });
  }
  const pan: Pan = (dx, dy) => {
    setView((current) =>
      current.zoom > 1
        ? {
            ...current,
            x: Math.min(1, Math.max(0, current.x - dx)),
            y: Math.min(1, Math.max(0, current.y - dy)),
          }
        : current,
    );
  };
  const frame = {
    width: Math.max(
      left.image?.naturalWidth ?? 0,
      right.image?.naturalWidth ?? 0,
    ),
    height: Math.max(
      left.image?.naturalHeight ?? 0,
      right.image?.naturalHeight ?? 0,
    ),
  };
  return (
    <section className="image-view" aria-label="이미지 비교">
      {sources[0] && sources[1] && (
        <div className="image-tools">
          <label>
            <input
              type="checkbox"
              checked={highlight}
              disabled={!diff}
              onChange={(e) => setHighlight(e.target.checked)}
            />{' '}
            픽셀 차이 강조
          </label>
          {left.image && right.image && (
            <>
              <button
                type="button"
                disabled={view.zoom <= 0.25}
                onClick={() => zoomBy(0.5)}
              >
                축소
              </button>
              <span aria-live="polite">{view.zoom * 100}%</span>
              <button
                type="button"
                disabled={view.zoom >= 8}
                onClick={() => zoomBy(2)}
              >
                확대
              </button>
              <button
                type="button"
                disabled={view.zoom === 1}
                onClick={() => setView(initialView)}
              >
                배율 복원
              </button>
              <button
                type="button"
                aria-pressed={overlaid}
                onClick={() => setOverlaid(!overlaid)}
              >
                겹쳐 보기
              </button>
              {overlaid && (
                <label className="image-opacity">
                  오른쪽 이미지 불투명도
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={opacity}
                    aria-valuetext={`${opacity}%`}
                    onChange={(event) => setOpacity(event.target.valueAsNumber)}
                  />
                  <span aria-hidden="true">{opacity}%</span>
                </label>
              )}
            </>
          )}
          {error ? (
            <span role="alert">{error}</span>
          ) : left.image && right.image && !diff ? (
            <span role="status">픽셀 비교 중…</span>
          ) : null}
        </div>
      )}
      {overlaid && panes[0].image && panes[1].image ? (
        <div className="image-panes image-panes--overlay">
          <section aria-label="겹쳐 보기">
            <h2>겹쳐 보기</h2>
            <Preview
              image={panes[0].image}
              path={path || panes[0].source?.path || ''}
              upper={{
                image: panes[1].image,
                path: path || panes[1].source?.path || '',
                opacity: opacity / 100,
              }}
              frame={frame}
              diff={highlight ? diff : undefined}
              view={view}
              pan={pan}
              side="겹쳐 보기"
            />
          </section>
        </div>
      ) : (
        <div className="image-panes">
          {panes.map(({ image, error, source }, i) => {
            const side = i === 0 ? '왼쪽' : '오른쪽';
            return (
              <section key={side} aria-label={side}>
                <h2>{side}</h2>
                {!source ? (
                  <p>파일 없음</p>
                ) : error ? (
                  <p role="alert">{error}</p>
                ) : image ? (
                  <Preview
                    image={image}
                    path={path || source.path}
                    frame={frame}
                    diff={highlight ? diff : undefined}
                    view={view}
                    pan={pan}
                    side={side}
                  />
                ) : null}
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}
