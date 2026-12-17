import { useEffect, useRef, useState } from 'react';
import { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';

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

export default function Text({
  values,
  swapped,
}: {
  values: [string, string];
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
    const original = editor.createModel(values[swapped ? 1 : 0], 'plaintext');
    const modified = editor.createModel(values[swapped ? 0 : 1], 'plaintext');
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
  }, [values, swapped]);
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
