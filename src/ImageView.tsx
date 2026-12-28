import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { FileSides, FileViewer } from './file-viewer';
import { readImage, type Source } from './files';
import { inspectImage } from './image-format';
import {
  comparePixels,
  drawDiffMask,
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

function DiffMask({ diff, frame }: { diff: ImageDiff; frame: Size }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => {
      try {
        drawDiffMask(canvas, diff);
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
  }, [diff]);

  return (
    <>
      <canvas
        ref={ref}
        className="image-mask"
        aria-hidden="true"
        style={place(
          { x: 0, y: 0, width: diff.width, height: diff.height },
          frame,
        )}
      />
      {error && <p role="alert">{error}</p>}
    </>
  );
}

function Preview({
  image,
  path,
  frame,
  diff,
}: {
  image: HTMLImageElement;
  path: string;
  frame: Size;
  diff?: ImageDiff;
}) {
  const { naturalWidth: width, naturalHeight: height } = image;
  const extra = diff && [
    { x: diff.width, y: 0, width: width - diff.width, height },
    { x: 0, y: diff.height, width: diff.width, height: height - diff.height },
  ];
  return (
    <>
      <div className="image-stage">
        <div
          className="image-frame"
          style={
            {
              '--frame-width': `${frame.width}px`,
              '--frame-ratio': frame.width / frame.height,
            } as CSSProperties
          }
        >
          <img
            className="image-original"
            src={image.src}
            alt={path}
            style={place({ x: 0, y: 0, width, height }, frame)}
          />
          {diff && diff.tiles.length > 0 && (
            <DiffMask diff={diff} frame={frame} />
          )}
          {extra && (
            <div aria-hidden="true">
              {extra.map((rect, i) =>
                rect.width > 0 && rect.height > 0 ? (
                  <span
                    key={i}
                    className="image-extra"
                    style={place(rect, frame)}
                  />
                ) : null,
              )}
            </div>
          )}
        </div>
      </div>
      <p className="image-size">
        원본: {width} × {height} px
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
          {error ? (
            <span role="alert">{error}</span>
          ) : left.image && right.image && !diff ? (
            <span role="status">픽셀 비교 중…</span>
          ) : null}
        </div>
      )}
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
                />
              ) : null}
            </section>
          );
        })}
      </div>
    </section>
  );
}
