export type Size = { width: number; height: number };
export type Rect = Size & { x: number; y: number };
export type ImageDiff = Size & { tiles: (Rect & { url: string })[] };

export async function comparePixels(
  left: HTMLImageElement,
  right: HTMLImageElement,
  signal: AbortSignal,
  createUrl: (blob: Blob) => string,
): Promise<ImageDiff> {
  const width = Math.min(left.naturalWidth, right.naturalWidth);
  const height = Math.min(left.naturalHeight, right.naturalHeight);
  const tiles: ImageDiff['tiles'] = [];
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw Error('픽셀 비교에 필요한 캔버스를 열 수 없습니다.');

  // Keep the scratch canvas bounded even when the original exceeds a browser's canvas limit.
  const step = 1024;
  try {
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (signal.aborted) return { width, height, tiles };
        const w = Math.min(step, width - x);
        const h = Math.min(step, height - y);
        canvas.width = w;
        canvas.height = h;

        const read = (image: HTMLImageElement) => {
          context.clearRect(0, 0, w, h);
          context.drawImage(image, x, y, w, h, 0, 0, w, h);
          return context.getImageData(0, 0, w, h);
        };

        const mask = read(left);
        const a = mask.data;
        const b = read(right).data;
        let changed = false;
        for (let i = 0; i < a.length; i += 4) {
          const different =
            a[i + 3] !== b[i + 3] ||
            (a[i + 3] !== 0 &&
              (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]));
          changed ||= different;
          a[i] = different ? 255 : 0;
          a[i + 1] = 0;
          a[i + 2] = different ? 255 : 0;
          a[i + 3] = different ? 102 : 0;
        }
        if (!changed) continue;

        context.putImageData(mask, 0, 0);
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve),
        );
        if (signal.aborted) return { width, height, tiles };
        if (!blob) throw Error('픽셀 차이 강조 이미지를 만들 수 없습니다.');
        tiles.push({ x, y, width: w, height: h, url: createUrl(blob) });
      }
    }
    return { width, height, tiles };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
