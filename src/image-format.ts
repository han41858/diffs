export function imageType(path: string) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  if (!path.includes('.')) return null;
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  return null;
}

function invalid(): never {
  throw Error('이미지가 손상되었거나 확장자와 형식이 일치하지 않습니다.');
}

function animated(): never {
  throw Error('정지 이미지만 열 수 있습니다.');
}

type Size = { width: number; height: number };

export function inspectImage(bytes: ArrayBuffer, path: string) {
  const type = imageType(path);
  const data = new DataView(bytes);
  const end = bytes.byteLength;
  const u8 = (i: number) => data.getUint8(i);
  const tag = (i: number, value: string) =>
    i + value.length <= end &&
    [...value].every((c, j) => u8(i + j) === c.charCodeAt(0));
  const u24le = (i: number) => u8(i) + u8(i + 1) * 256 + u8(i + 2) * 65536;

  function png(): Size {
    if (
      end < 33 ||
      data.getUint32(0) !== 0x89504e47 ||
      data.getUint32(4) !== 0x0d0a1a0a ||
      data.getUint32(8) !== 13 ||
      !tag(12, 'IHDR')
    )
      return invalid();
    let imageData = false;
    for (let i = 33; i + 12 <= end;) {
      const length = data.getUint32(i);
      const next = i + 12 + length;
      if (next > end) return invalid();
      if (tag(i + 4, 'acTL') || tag(i + 4, 'fcTL') || tag(i + 4, 'fdAT'))
        return animated();
      if (tag(i + 4, 'IDAT')) imageData = true;
      if (tag(i + 4, 'IEND')) {
        if (!imageData || length !== 0 || next !== end) return invalid();
        return { width: data.getUint32(16), height: data.getUint32(20) };
      }
      i = next;
    }
    return invalid();
  }

  function jpeg(): Size {
    if (
      end < 4 ||
      data.getUint16(0) !== 0xffd8 ||
      data.getUint16(end - 2) !== 0xffd9
    )
      return invalid();
    let size: Size | undefined;
    for (let i = 2; i + 4 <= end;) {
      if (u8(i++) !== 0xff) return invalid();
      while (i < end && u8(i) === 0xff) i++;
      if (i + 3 > end) return invalid();
      const marker = u8(i++);
      const length = data.getUint16(i);
      if (length < 2 || i + length > end - 2) return invalid();
      if (marker === 0xda && size && length >= 6) return size;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (size || length < 11) return invalid();
        size = {
          width: data.getUint16(i + 5),
          height: data.getUint16(i + 3),
        };
      }
      i += length;
    }
    return invalid();
  }

  function webp(): Size {
    if (
      end < 20 ||
      !tag(0, 'RIFF') ||
      !tag(8, 'WEBP') ||
      data.getUint32(4, true) !== end - 8
    )
      return invalid();
    let canvas: Size | undefined;
    let size: Size | undefined;
    for (let i = 12; i < end;) {
      if (i + 8 > end) return invalid();
      const length = data.getUint32(i + 4, true);
      const p = i + 8;
      const next = p + length + (length % 2);
      if (next > end) return invalid();
      if (tag(i, 'ANIM') || tag(i, 'ANMF')) return animated();
      if (tag(i, 'VP8X')) {
        if (i !== 12 || length !== 10) return invalid();
        if (u8(p) & 2) return animated();
        canvas = { width: 1 + u24le(p + 4), height: 1 + u24le(p + 7) };
      } else if (tag(i, 'VP8 ')) {
        if (size || length < 10 || u8(p) & 1 || u24le(p + 3) !== 0x2a019d)
          return invalid();
        size = {
          width: data.getUint16(p + 6, true) & 0x3fff,
          height: data.getUint16(p + 8, true) & 0x3fff,
        };
      } else if (tag(i, 'VP8L')) {
        if (size || length < 5 || u8(p) !== 0x2f) return invalid();
        const bits = data.getUint32(p + 1, true);
        size = {
          width: 1 + (bits & 0x3fff),
          height: 1 + ((bits >>> 14) & 0x3fff),
        };
      }
      i = next;
    }
    if (
      !size ||
      (canvas && (canvas.width !== size.width || canvas.height !== size.height))
    )
      return invalid();
    return size;
  }

  if (!type) return invalid();
  const size =
    type === 'image/png' ? png() : type === 'image/jpeg' ? jpeg() : webp();
  const { width, height } = size;
  if (!width || !height) return invalid();
  if (width > 8192 || height > 8192 || width * height > 24_000_000)
    throw Error(
      '이미지는 한 변 8192픽셀, 전체 2400만 픽셀까지 열 수 있습니다.',
    );
  return { type, ...size };
}
