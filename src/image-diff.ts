export type Size = { width: number; height: number };
export type Rect = Size & { x: number; y: number };
export type ImageDiff = Size & { tiles: (Rect & { changed: Uint8Array })[] };

export async function comparePixels(
  left: HTMLImageElement,
  right: HTMLImageElement,
  signal: AbortSignal,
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

        const a = read(left).data;
        const b = read(right).data;
        const changed = new Uint8Array(w * h);
        let hasChanges = false;
        for (let p = 0; p < changed.length; p++) {
          const i = p * 4;
          const different =
            a[i + 3] !== b[i + 3] ||
            (a[i + 3] !== 0 &&
              (a[i] !== b[i] ||
                a[i + 1] !== b[i + 1] ||
                a[i + 2] !== b[i + 2]));
          if (different) {
            changed[p] = 1;
            hasChanges = true;
          }
        }
        if (hasChanges) tiles.push({ x, y, width: w, height: h, changed });
      }
    }
    return { width, height, tiles };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function drawDiffMask(canvas: HTMLCanvasElement, diff: ImageDiff) {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;

  // Bound the backing store; resolution beyond the displayed size is not needed.
  const w = Math.min(diff.width, 4096, Math.ceil(bounds.width));
  const h = Math.min(diff.height, 4096, Math.ceil(bounds.height));
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext('2d');
  if (!context) throw Error('픽셀 차이 강조를 그릴 수 없습니다.');
  const mask = context.createImageData(w, h);

  // Map each changed source pixel's center to a display cell. Multiple hits
  // set the same color instead of averaging with transparent pixels.
  const columns = Array.from({ length: diff.width }, (_, x) =>
    Math.floor(((x + 0.5) * w) / diff.width),
  );
  for (const tile of diff.tiles) {
    for (let y = 0; y < tile.height; y++) {
      const row = Math.floor(((tile.y + y + 0.5) * h) / diff.height) * w;
      for (let x = 0; x < tile.width; x++) {
        if (!tile.changed[y * tile.width + x]) continue;
        const i = (row + columns[tile.x + x]) * 4;
        mask.data[i] = 255;
        mask.data[i + 2] = 255;
        mask.data[i + 3] = 102;
      }
    }
  }
  context.putImageData(mask, 0, 0);
}
