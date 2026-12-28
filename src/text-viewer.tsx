import { lazy, Suspense } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { LargeText } from './LargeText';
import { fileName, native, readText, type Source } from './files';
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
    signal.throwIfAborted();
    const requestId = native ? crypto.randomUUID() : '';
    const cancel = () => {
      if (native)
        void invoke('cancel_text_read', { requestId }).catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    async function openSide(source: Source | null): Promise<OpenText> {
      if (!source) return missing;
      const result = await readText(source, path, requestId, signal);
      const name = fileName(source, path);
      return readOnly || source.share || result.snapshot?.parent === ''
        ? { name, value: result.value, large: result.large, readOnly: true }
        : { name, ...result };
    }
    try {
      const files = await Promise.all([
        openSide(sources[0]),
        openSide(sources[1]),
      ]);
      signal.throwIfAborted();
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
    } catch (error) {
      // Stop a sibling read that is still running when one side fails.
      if (!signal.aborted) cancel();
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  },
};
