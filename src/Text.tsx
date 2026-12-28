import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { native, type TextSnapshot } from './files';
import { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';
import {
  describeLineSpan,
  firstLineEndingDifference,
  observeDiffBlocks,
  projectLines,
  type DiffBlocks,
  type SelectedLines,
  type TextNormalization,
} from './text-blocks';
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

export type TextFile = {
  name: string;
  value: string;
  snapshot?: TextSnapshot;
  readOnly?: boolean;
  missing?: true;
};
export type TextSide = 0 | 1;

type Draft = {
  model: editor.ITextModel;
  saved: string;
  snapshot?: TextSnapshot;
};

function createDraft(file: TextFile): Draft {
  const model = createModel(file);
  return { model, saved: model.getValue(), snapshot: file.snapshot };
}

function createModel(file: TextFile) {
  return editor.createModel(file.value, textLanguage(file.name));
}

const ignoreOptions = [
  ['indentation', '들여쓰기 무시'],
  ['whitespace', '본문·끝 공백 무시'],
  ['blankLines', '빈 줄 무시'],
  ['letterCase', '대소문자 무시'],
] as const;

export default function Text({
  files,
  swapped,
  reportDirty,
  saveFile,
}: {
  files: [TextFile, TextFile];
  swapped: boolean;
  reportDirty: (dirty: boolean) => void;
  saveFile: (
    side: TextSide,
    expected: TextSnapshot,
    value: string,
  ) => Promise<TextSnapshot>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const diff = useRef<editor.IStandaloneDiffEditor | null>(null);
  const drafts = useRef<[Draft, Draft] | null>(null);
  const focused = useRef<TextSide | null>(null);
  const writing = useRef(false);
  const [saving, setSaving] = useState<TextSide | null>(null);
  const [dirty, setDirty] = useState<[boolean, boolean]>([false, false]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [normalization, setNormalization] = useState<TextNormalization>({
    indentation: false,
    whitespace: false,
    blankLines: false,
    letterCase: false,
  });
  const [ignoreLineEndings, setIgnoreLineEndings] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const rawView = useRef<{
    side: TextSide;
    state: editor.IDiffEditorViewState | null;
  } | null>(null);
  const hasNormalization = Object.values(normalization).some(Boolean);
  const projected = hasNormalization && !showOriginal;
  const endingDifference = useMemo(
    () => firstLineEndingDifference(files[0].value, files[1].value),
    [files],
  );
  const [diffBlocks, setDiffBlocks] = useState<DiffBlocks | null>(null);
  const [selectedLines, setSelectedLines] = useState<SelectedLines | null>(
    null,
  );
  const [blockIndex, setBlockIndex] = useState(0);
  const selectedBlock = Math.min(
    blockIndex,
    (diffBlocks?.blocks.length ?? 0) - 1,
  );
  const leftSide: TextSide = swapped ? 1 : 0;
  const rightSide: TextSide = swapped ? 0 : 1;
  const showEndingDifference = endingDifference && !ignoreLineEndings;
  const position = !diffBlocks
    ? '계산 중…'
    : diffBlocks.blocks.length
      ? `${selectedBlock + 1} / ${diffBlocks.blocks.length}`
      : showEndingDifference
        ? '본문 동일'
        : projected
          ? '옵션 적용 후 동일'
          : '텍스트 동일';

  function updateDirty(pair: [Draft, Draft]) {
    const next: [boolean, boolean] = [
      pair[0].model.getValue() !== pair[0].saved,
      pair[1].model.getValue() !== pair[1].saved,
    ];
    reportDirty(next.some(Boolean));
    setDirty(next);
  }

  useLayoutEffect(() => {
    rawView.current = null;
    const view = editor.createDiffEditor(host.current!, {
      theme: 'diffs',
      readOnly: !native,
      occurrencesHighlight: 'off',
      automaticLayout: true,
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: false,
      ignoreTrimWhitespace: false,
      renderIndicators: true,
      renderMarginRevertIcon: false,
      minimap: { enabled: false },
      fontSize: 14,
      lineHeight: 23,
      scrollBeyondLastLine: false,
      originalEditable: native,
      maxComputationTime: 0,
    });
    diff.current = view;
    const pair: [Draft, Draft] = [createDraft(files[0]), createDraft(files[1])];
    drafts.current = pair;
    focused.current = null;
    setError('');
    setMessage('');
    updateDirty(pair);
    for (const draft of pair) {
      draft.model.onDidChangeContent(() => updateDirty(pair));
    }

    return () => {
      diff.current = null;
      drafts.current = null;
      reportDirty(false);
      view.dispose();
      for (const draft of pair) draft.model.dispose();
    };
  }, [files, reportDirty]);

  useLayoutEffect(() => {
    const pair = drafts.current!;
    const view = diff.current!;
    setSelectedLines(null);
    setBlockIndex(0);
    const source = {
      original: pair[leftSide].model,
      modified: pair[rightSide].model,
    };
    const originalPane = view.getOriginalEditor();
    const modifiedPane = view.getModifiedEditor();
    const canEdit = (side: 'original' | 'modified') =>
      native && !files[side === 'original' ? leftSide : rightSide].readOnly;
    function preview(raw: editor.ITextModel) {
      let projection = projectLines(raw, normalization);
      const model = editor.createModel(projection.value, raw.getLanguageId());
      const refresh = raw.onDidChangeContent(() => {
        projection = projectLines(raw, normalization);
        model.setValue(projection.value);
      });
      return {
        model,
        lines: () => projection.originalLines,
        lineNumber: (line: number) =>
          projection.originalLines[line - 1]?.toString() ?? '',
        dispose() {
          refresh.dispose();
          model.dispose();
        },
      };
    }
    const previews = projected
      ? {
          original: preview(source.original),
          modified: preview(source.modified),
        }
      : undefined;
    view.updateOptions({
      originalEditable: !projected && canEdit('original'),
      readOnly: projected || !canEdit('modified'),
    });
    originalPane.updateOptions({
      lineNumbers: previews?.original.lineNumber ?? 'on',
    });
    modifiedPane.updateOptions({
      lineNumbers: previews?.modified.lineNumber ?? 'on',
    });
    const viewModel = view.createViewModel(
      previews
        ? {
            original: previews.original.model,
            modified: previews.modified.model,
          }
        : source,
    );
    view.setModel(viewModel);
    const restored =
      !projected && rawView.current?.side === leftSide
        ? rawView.current.state
        : null;
    if (restored) view.restoreViewState(restored);

    let current: DiffBlocks | null = null;
    let first = !restored;
    const update = () => {
      if (!current) return;
      const line = modifiedPane.getPosition()?.lineNumber ?? 1;
      const index = current.blocks.filter(
        (block) => block.modifiedAnchor <= line,
      ).length;
      setBlockIndex(Math.max(0, index - 1));
    };
    const subscriptions = [
      modifiedPane.onDidChangeCursorPosition(update),
      originalPane.onDidFocusEditorText(() => (focused.current = leftSide)),
      modifiedPane.onDidFocusEditorText(() => (focused.current = rightSide)),
    ];
    const stop = observeDiffBlocks(
      view,
      viewModel,
      (snapshot) => {
        current = snapshot;
        setDiffBlocks(snapshot);
        const start = snapshot?.blocks[0]?.modifiedAnchor;
        if (first && start !== undefined) {
          first = false;
          const lineNumber = Math.max(1, start);
          modifiedPane.setPosition({ lineNumber, column: 1 });
          modifiedPane.revealLineInCenter(lineNumber);
        }
        update();
      },
      native ? setSelectedLines : undefined,
      source,
      canEdit,
      previews ? (side) => previews[side].lines() : undefined,
    );
    return () => {
      stop();
      for (const subscription of subscriptions) subscription.dispose();
      if (diff.current === view) {
        if (!projected)
          rawView.current = { side: leftSide, state: view.saveViewState() };
        view.setModel(null);
      }
      viewModel.dispose();
      previews?.original.dispose();
      previews?.modified.dispose();
    };
  }, [files, leftSide, rightSide, normalization, projected, reportDirty]);

  async function save(side: TextSide) {
    const pair = drafts.current;
    if (!pair || writing.current || files[side].readOnly) return;
    const draft = pair[side];
    const value = draft.model.getValue();
    if (value === draft.saved) return;
    if (!draft.snapshot?.revision) {
      setError(
        '저장 기준을 확인할 수 없습니다. 편집 내용을 보관한 뒤 다시 비교하세요.',
      );
      return;
    }
    writing.current = true;
    setSaving(side);
    setError('');
    setMessage('');
    try {
      draft.snapshot = await saveFile(side, draft.snapshot, value);
      draft.saved = value;
      if (drafts.current === pair) {
        updateDirty(pair);
        if (!draft.snapshot.revision) {
          setMessage('저장했습니다. 다음 저장 전에 파일을 다시 여세요.');
        }
      }
    } catch (err) {
      if (drafts.current === pair) setError('저장 실패: ' + String(err));
    } finally {
      writing.current = false;
      setSaving(null);
    }
  }

  useEffect(() => {
    if (!native) return;
    const mac = navigator.platform.startsWith('Mac');
    function onSave(event: KeyboardEvent) {
      if (
        event.key.toLowerCase() !== 's' ||
        event.altKey ||
        event.shiftKey ||
        !(mac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey)
      )
        return;
      event.preventDefault();
      if (
        event.repeat ||
        event.isComposing ||
        document.querySelector('dialog[open]')
      )
        return;
      const side =
        focused.current ?? (dirty[0] !== dirty[1] ? (dirty[0] ? 0 : 1) : null);
      if (side !== null) void save(side);
      else if (dirty.some(Boolean))
        setMessage('왼쪽 또는 오른쪽 저장 버튼을 선택하세요.');
    }
    window.addEventListener('keydown', onSave, true);
    return () => window.removeEventListener('keydown', onSave, true);
  });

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
      <div className="tools" role="group" aria-label="텍스트 비교 무시 옵션">
        {ignoreOptions.map(([option, label]) => (
          <label key={option}>
            <input
              type="checkbox"
              checked={normalization[option]}
              onChange={(event) => {
                const checked = event.target.checked;
                setNormalization((previous) => ({
                  ...previous,
                  [option]: checked,
                }));
                setShowOriginal(false);
              }}
            />{' '}
            {label}
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={ignoreLineEndings}
            onChange={(event) => setIgnoreLineEndings(event.target.checked)}
          />{' '}
          줄바꿈 형식 무시
        </label>
        {hasNormalization && (
          <>
            <span>
              {projected ? '정규화 미리보기 · 원문 줄 번호' : '원문 표시 중'}
            </span>
            <button type="button" onClick={() => setShowOriginal(projected)}>
              {projected
                ? native
                  ? '원문 편집'
                  : '원문 보기'
                : '정규화 미리보기'}
            </button>
          </>
        )}
      </div>
      {showEndingDifference && (
        <div className="tools" role="status">
          줄바꿈 형식 다름 · 원문 {endingDifference.line}줄: 왼쪽{' '}
          {swapped ? endingDifference.right : endingDifference.left} / 오른쪽{' '}
          {swapped ? endingDifference.left : endingDifference.right}
        </div>
      )}
      {native && diffBlocks && selectedBlock >= 0 && (
        <div
          className="tools text-block-actions"
          role="group"
          aria-label="변경 블록 반영"
        >
          <label htmlFor="text-block-select">반영할 변경 블록</label>
          <select
            id="text-block-select"
            value={selectedBlock}
            onChange={(event) => {
              const index = Number(event.target.value);
              const pane = diff.current?.getModifiedEditor();
              const lineNumber = Math.max(
                1,
                diffBlocks.blocks[index].modifiedAnchor,
              );
              pane?.setPosition({ lineNumber, column: 1 });
              pane?.revealLineInCenter(lineNumber);
              setBlockIndex(index);
            }}
          >
            {diffBlocks.blocks.map((block, index) => (
              <option key={index} value={index}>
                {`${index + 1}번 · 왼쪽 ${describeLineSpan(block.original)} / 오른쪽 ${describeLineSpan(block.modified)}`}
              </option>
            ))}
          </select>
          {(['modified', 'original'] as const).map((target) => {
            const toRight = target === 'modified';
            const direction = toRight
              ? '왼쪽에서 오른쪽으로'
              : '오른쪽에서 왼쪽으로';
            const name = files[toRight ? rightSide : leftSide].name;
            const label = `${selectedBlock + 1}번 블록을 ${direction} 반영 (${name})`;
            return (
              <button
                key={target}
                type="button"
                aria-label={label}
                title={label}
                disabled={files[toRight ? rightSide : leftSide].readOnly}
                onClick={() => diffBlocks.apply(selectedBlock, target)}
              >
                {toRight ? '반영 →' : '← 반영'}
              </button>
            );
          })}
        </div>
      )}
      {native && (
        <div className="tools" role="group" aria-label="선택 줄 반영">
          <button
            type="button"
            aria-label="왼쪽 선택 줄을 오른쪽으로 반영"
            disabled={
              files[rightSide].readOnly ||
              selectedLines?.source !== 'original' ||
              !selectedLines.to
            }
            onClick={() => selectedLines?.apply()}
          >
            선택 줄 반영 →
          </button>
          <button
            type="button"
            aria-label="오른쪽 선택 줄을 왼쪽으로 반영"
            disabled={
              files[leftSide].readOnly ||
              selectedLines?.source !== 'modified' ||
              !selectedLines.to
            }
            onClick={() => selectedLines?.apply()}
          >
            ← 선택 줄 반영
          </button>
          <span role="status">
            {selectedLines ? (
              <>
                {selectedLines.source === 'original' ? '왼쪽' : '오른쪽'}{' '}
                {describeLineSpan(selectedLines.from)}:{' '}
                {selectedLines.to
                  ? `${selectedLines.source === 'original' ? '오른쪽' : '왼쪽'} ${describeLineSpan(selectedLines.to)}${selectedLines.to.start === selectedLines.to.end ? '에 삽입' : ' 교체'}`
                  : '반대편의 대응 범위를 확정할 수 없어 반영할 수 없습니다.'}
              </>
            ) : (
              '차이 계산 후 한쪽 편집기에 커서를 두거나 연속 줄을 선택하세요.'
            )}
          </span>
        </div>
      )}
      {(native || files.some((file) => file.missing)) && (
        <div className="paths text-actions">
          {([leftSide, rightSide] as const).map((side, index) => {
            const label = index === 0 ? '왼쪽' : '오른쪽';
            if (!native)
              return (
                <div key={side}>
                  {label}: {files[side].name}
                </div>
              );
            return (
              <div key={side}>
                <button
                  type="button"
                  disabled={
                    files[side].readOnly || !dirty[side] || saving !== null
                  }
                  onClick={() => void save(side)}
                >
                  {label} 저장
                </button>
                <span role="status" aria-label={`${label} 저장 상태`}>
                  {files[side].missing
                    ? '파일 없음'
                    : files[side].readOnly
                      ? '공유 파일 · 읽기 전용'
                      : saving === side
                        ? '저장 중…'
                        : dirty[side]
                          ? '미저장'
                          : '저장됨'}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="editor" ref={host} />
    </>
  );
}
