import { useEffect, useState, type CSSProperties } from 'react';
import { readImage, type Source } from './files';
import { inspectImage } from './image-format';
import {
  comparePixels,
  type ImageDiff,
  type Rect,
  type Size,
} from './image-diff';

function useImage(source: Source | null, path: string) {
  const [result, setResult] = useState<{
    image?: HTMLImageElement;
    error?: string;
  }>({});
  useEffect(() => {
    setResult({});
    if (!source) return;
    const input = source;
    let active = true;
    let url: string | undefined;
    async function load() {
      try {
        const bytes = await readImage(input, path);
        if (!active) return;
        const { type, width, height } = inspectImage(bytes, path);
        url = URL.createObjectURL(new Blob([bytes], { type }));
        const image = new Image();
        image.src = url;
        try {
          await image.decode();
        } catch {
          throw Error('이미지를 디코딩할 수 없습니다. 손상 여부를 확인하세요.');
        }
        if (!active) return;
        const w = image.naturalWidth;
        const h = image.naturalHeight;
        const rotated = type === 'image/jpeg' && w === height && h === width;
        if (!rotated && (w !== width || h !== height)) {
          throw Error('원본 해상도로 이미지를 디코딩할 수 없습니다.');
        }
        setResult({ image });
      } catch (e) {
        if (url) URL.revokeObjectURL(url);
        if (active) {
          setResult({ error: e instanceof Error ? e.message : String(e) });
        }
      }
    }
    void load();
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, path]);
  return result;
}

function useDiff(left?: HTMLImageElement, right?: HTMLImageElement) {
  const [result, setResult] = useState<{ diff?: ImageDiff; error?: string }>({});
  useEffect(() => {
    setResult({});
    if (!left || !right) return;
    const controller = new AbortController();
    const urls: string[] = [];
    function release() {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.length = 0;
    }
    void comparePixels(left, right, controller.signal, (blob) => {
      const url = URL.createObjectURL(blob);
      urls.push(url);
      return url;
    }).then(
      (diff) => {
        if (!controller.signal.aborted) setResult({ diff });
      },
      (e: unknown) => {
        release();
        if (!controller.signal.aborted) {
          setResult({ error: e instanceof Error ? e.message : String(e) });
        }
      },
    );
    return () => {
      controller.abort();
      release();
    };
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
          {diff && (
            <div aria-hidden="true">
              {diff.tiles.map((tile) => (
                <img
                  key={tile.url}
                  className="image-mask"
                  src={tile.url}
                  alt=""
                  style={place(tile, frame)}
                />
              ))}
              {extra?.map((rect, i) =>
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

export default function ImageView({
  path,
  sources,
}: {
  path: string;
  sources: [Source | null, Source | null];
}) {
  const left = useImage(sources[0], path);
  const right = useImage(sources[1], path);
  const { diff, error } = useDiff(left.image, right.image);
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
        {[left, right].map(({ image, error }, i) => {
          const side = i === 0 ? '왼쪽' : '오른쪽';
          return (
            <section key={side} aria-label={side}>
              <h2>{side}</h2>
              {!sources[i] ? (
                <p>파일 없음</p>
              ) : error ? (
                <p role="alert">{error}</p>
              ) : image ? (
                <Preview
                  image={image}
                  path={path}
                  frame={frame}
                  diff={highlight ? diff : undefined}
                />
              ) : (
                <p role="status">이미지 읽는 중…</p>
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}
