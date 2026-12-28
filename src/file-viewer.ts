import type { ComponentType } from 'react';
import { fileName, type Source, type TextSnapshot } from './files';
import { imageType } from './image-format';
import { imageViewer } from './ImageView';
import type { TextSide } from './Text';
import { textViewer } from './text-viewer';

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

const specializedViewers = [{ matches: imageType, viewer: imageViewer }];
const unsupported = new Set([
  'avif',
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
  'zip',
]);

export function resolveFileViewer(
  sources: FileSides,
  path = '',
): { format: FileViewer } | { error: string } {
  let format: FileViewer | undefined;
  for (const source of sources) {
    if (!source) continue;
    const name = fileName(source, path);
    const specialized = specializedViewers.find(({ matches }) => matches(name));
    const dot = name.lastIndexOf('.');
    const extension = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
    if (!specialized && unsupported.has(extension)) {
      return { error: `지원하지 않는 파일 형식입니다: .${extension}` };
    }
    const next = specialized?.viewer ?? textViewer;
    if (format && format !== next) {
      // Keep the same message when the input order is reversed.
      const [a, b] = format === textViewer ? [next, format] : [format, next];
      return {
        error: `${a.label}와 ${b.label}는 함께 비교할 수 없습니다. 같은 종류의 파일을 선택하세요.`,
      };
    }
    format = next;
  }
  return format ? { format } : { error: '열 파일을 선택하세요.' };
}
