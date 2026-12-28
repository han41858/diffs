import { lazy, Suspense } from 'react';
import { LargeText } from './LargeText';
import { fileName, readText, withReadRequest, type Source } from './files';
import type { FileViewer } from './file-viewer';
import type { TextFile } from './Text';

const Text = lazy(() => import('./Text'));
type OpenText = TextFile & { large?: boolean };

const missing: OpenText = {
  name: '파일 없음',
  value: '',
  readOnly: true,
  missing: true,
};

export const textViewer: FileViewer = {
  label: '텍스트',
  rememberPair: true,
  async open({ sources, path, signal, readOnly }) {
    async function openSide(
      source: Source | null,
      requestId: string,
    ): Promise<OpenText> {
      if (!source) return missing;
      const result = await readText(source, path, requestId, signal);
      const name = fileName(source, path);
      return readOnly || source.share || result.snapshot?.parent === ''
        ? { name, value: result.value, large: result.large, readOnly: true }
        : { name, ...result };
    }
    const files = await withReadRequest(signal, (requestId) =>
      Promise.all([
        openSide(sources[0], requestId),
        openSide(sources[1], requestId),
      ]),
    );
    const large = files.some((file) => file.large);
    return function TextViewer(controls) {
      return large ? (
        <LargeText
          files={files}
          swapped={controls.swapped}
          onCancel={controls.back}
        />
      ) : (
        <Suspense fallback={<p>편집기 준비 중…</p>}>
          <Text files={files} {...controls} />
        </Suspense>
      );
    };
  },
};
