import { useEffect, useState } from 'react';
import { readImage, type Source } from './files';
import { inspectImage } from './image-format';

function Preview({ source, path }: { source: Source; path: string }) {
  const [image, setImage] = useState<{
    url: string;
    width: number;
    height: number;
  }>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    async function load() {
      try {
        const bytes = await readImage(source, path);
        if (!active) return;
        const { type, width, height } = inspectImage(bytes, path);
        url = URL.createObjectURL(new Blob([bytes], { type }));
        setImage({ url, width, height });
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
    }
    void load();
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, path]);

  if (error) return <p role="alert">{error}</p>;
  return (
    <>
      {!ready && <p role="status">이미지 읽는 중…</p>}
      {image && (
        <>
          <img
            src={image.url}
            alt={path}
            hidden={!ready}
            onLoad={() => setReady(true)}
            onError={() => {
              URL.revokeObjectURL(image.url);
              setError(
                '이미지를 디코딩할 수 없습니다. 손상 여부를 확인하세요.',
              );
            }}
          />
          {ready && (
            <p>
              원본: {image.width} × {image.height} px
            </p>
          )}
        </>
      )}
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
  return (
    <section className="image-view" aria-label="이미지 비교">
      {sources.map((source, i) => {
        const side = i === 0 ? '왼쪽' : '오른쪽';
        return (
          <section key={i} aria-label={side}>
            <h2>{side}</h2>
            {source ? (
              <Preview source={source} path={path} />
            ) : (
              <p>파일 없음</p>
            )}
          </section>
        );
      })}
    </section>
  );
}
