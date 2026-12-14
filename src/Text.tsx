import { useEffect, useRef, useState } from 'react';
import { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';

self.MonacoEnvironment = { getWorker: () => new Worker() };

export default function Text({ values }: { values: [string, string] }) {
  const host = useRef<HTMLDivElement>(null);
  const diff = useRef<editor.IStandaloneDiffEditor | null>(null);
  const [position, setPosition] = useState('계산 중…');
  useEffect(() => {
    const view = editor.createDiffEditor(host.current!, {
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
    const original = editor.createModel(values[0], 'plaintext');
    const modified = editor.createModel(values[1], 'plaintext');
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
  }, [values]);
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
