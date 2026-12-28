import type { ComponentType } from 'react';
import {
  BinaryTextError,
  fileName,
  type Source,
  type TextSnapshot,
} from './files';
import { hexViewer } from './HexView';
import { imageType } from './image-format';
import { imageViewer } from './ImageView';
import type { TextSide } from './Text';
import { textViewer } from './text-viewer';
import { zipViewer } from './ZipView';

export type FileSides = [Source | null, Source | null];

type ViewerControls = {
  swapped: boolean;
  back: () => void;
  reportDirty: (dirty: boolean) => void;
  saveFile: (
    side: TextSide,
    expected: TextSnapshot,
    value: string,
  ) => Promise<TextSnapshot>;
};

export type OpenFileViewer = ComponentType<ViewerControls>;

export type FileViewer = {
  label: string;
  rememberPair?: boolean;
  open: (input: {
    sources: FileSides;
    path: string;
    signal: AbortSignal;
    readOnly: boolean;
  }) => Promise<OpenFileViewer>;
};

const byteExtensions = new Set([
  'avif',
  'bin',
  'bmp',
  'gif',
  'heic',
  'heif',
  'ico',
  'jxl',
  'pdf',
  'svg',
  'tif',
  'tiff',
]);

export function resolveFileViewer(
  sources: FileSides,
  path = '',
): { format: FileViewer } | { error: string } {
  let zip = false;
  let image = false;
  let other = false;
  let binary = false;
  for (const source of sources) {
    if (!source) continue;
    const name = fileName(source, path);
    if (name.toLowerCase().endsWith('.zip')) {
      zip = true;
      continue;
    }
    if (imageType(name)) {
      image = true;
      continue;
    }
    other = true;
    const dot = name.lastIndexOf('.');
    if (dot >= 0 && byteExtensions.has(name.slice(dot + 1).toLowerCase()))
      binary = true;
  }
  if (zip) {
    return image || other
      ? { error: 'ZIP과 다른 형식은 함께 비교할 수 없습니다.' }
      : { format: zipViewer };
  }
  if (image && other) {
    return {
      error: `이미지와 ${binary ? '바이너리' : '텍스트'}는 함께 비교할 수 없습니다. 같은 종류의 파일을 선택하세요.`,
    };
  }
  if (image) return { format: imageViewer };
  if (other) return { format: binary ? hexViewer : textViewer };
  return { error: '열 파일을 선택하세요.' };
}

export async function openFileViewer(
  format: FileViewer,
  input: Parameters<FileViewer['open']>[0],
  onFallback: (format: FileViewer) => void,
): Promise<OpenFileViewer> {
  try {
    return await format.open(input);
  } catch (error) {
    input.signal.throwIfAborted();
    if (format !== textViewer || !(error instanceof BinaryTextError))
      throw error;
    onFallback(hexViewer);
    return hexViewer.open(input);
  }
}
