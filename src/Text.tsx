import { useEffect, useRef, useState } from 'react';
import { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';
import { textLanguage } from './text-language';

self.MonacoEnvironment = { getWorker: () => new Worker() };

const palette = getComputedStyle(document.documentElement);
const left = palette.getPropertyValue('--blue').trim();
const right = palette.getPropertyValue('--orange').trim();
editor.defineTheme('diffs', {
  base: 'vs',
  inherit: true,
  rules: [],
  colors: {
    'diffEditor.removedLineBackground': left + '19',
    'diffEditor.removedTextBackground': left + '45',
    'diffEditor.insertedLineBackground': right + '1f',
    'diffEditor.insertedTextBackground': right + '50',
    'diffEditorOverview.removedForeground': left + 'aa',
    'diffEditorOverview.insertedForeground': right + 'aa',
    'editorOverviewRuler.deletedForeground': left,
    'editorOverviewRuler.addedForeground': right,
  },
});

export type TextFile = { name: string; value: string };

function createModel(file: TextFile) {
  return editor.createModel(file.value, textLanguage(file.name));
}

export default function Text({
  files,
  swapped,
}: {
  files: [TextFile, TextFile];
  swapped: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const diff = useRef<editor.IStandaloneDiffEditor | null>(null);
  const [position, setPosition] = useState('계산 중…');
  useEffect(() => {
    setPosition('계산 중…');
    const view = editor.createDiffEditor(host.current!, {
      theme: 'diffs',
      readOnly: true,
      occurrencesHighlight: 'off',
      automaticLayout: true,
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: false,
      ignoreTrimWhitespace: false,
      renderIndicators: true,
      minimap: { enabled: false },
      fontSize: 14,
      lineHeight: 23,
      scrollBeyondLastLine: false,
      originalEditable: false,
      maxComputationTime: 0,
    });
    diff.current = view;
    const original = createModel(files[swapped ? 1 : 0]);
    const modified = createModel(files[swapped ? 0 : 1]);
    function update() {
      const changes = view.getLineChanges();
      if (!changes) return;
      const line = view.getModifiedEditor().getPosition()?.lineNumber ?? 1;
      const index = changes.filter(
        (c) => c.modifiedStartLineNumber <= line,
      ).length;
      setPosition(
        changes.length
          ? Math.max(1, index) + ' / ' + changes.length
          : '텍스트 동일',
      );
    }
    let first = true;
    view.onDidUpdateDiff(() => {
      const start = view.getLineChanges()?.[0]?.modifiedStartLineNumber;
      if (first && start !== undefined) {
        first = false;
        const pane = view.getModifiedEditor();
        pane.setPosition({ lineNumber: Math.max(1, start), column: 1 });
        pane.revealLineInCenter(Math.max(1, start));
      }
      update();
    });
    view.getModifiedEditor().onDidChangeCursorPosition(update);
    view.setModel({ original, modified });
    return () => {
      view.dispose();
      original.dispose();
      modified.dispose();
    };
  }, [files, swapped]);
  return (
    <>
      <div className="tools">
        <strong>Text Compare</strong>
        <span className="spacer" />
        <span>{position}</span>
        <button onClick={() => diff.current?.goToDiff('previous')}>
          ↑ 이전
        </button>
        <button onClick={() => diff.current?.goToDiff('next')}>↓ 다음</button>
      </div>
      <div className="editor" ref={host} />
    </>
  );
}
