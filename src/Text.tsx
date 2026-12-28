import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { native, type TextSnapshot } from './files';
import { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import { CommonFindController } from 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';
import {
  describeCharacterRange,
  describeLineSpan,
  firstLineEndingDifference,
  observeCharacterRanges,
  observeDiffBlocks,
  projectLines,
  type CharacterRanges,
  type DiffBlocks,
  type SelectedLines,
  type TextNormalization,
} from './text-blocks';
import { inlineDecorations } from './text-inline';
import { StructuredText } from './StructuredText';
import { TableText } from './TableText';
import {
  structureFormat,
  tableFormat,
  textComparisonRule,
  textLanguage,
} from './text-language';
import type { StructureSide } from './text-structure';
import type { TableSide } from './text-table';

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
    'diffEditor.insertedLineBackground': right + '1f',
    // Keep Monaco's line decorations, but paint our own finer inline ranges.
    'diffEditor.removedTextBackground': '#00000000',
    'diffEditor.insertedTextBackground': '#00000000',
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

type Detail =
  | { kind: 'structure'; sides: [StructureSide | null, StructureSide | null] }
  | { kind: 'table'; sides: [TableSide | null, TableSide | null] };

type Draft = {
  model: editor.ITextModel;
  saved: string;
  original: string;
  snapshot?: TextSnapshot;
};

function createDraft(file: TextFile): Draft {
  const model = createModel(file);
  return {
    model,
    saved: model.getValue(),
    original: file.value,
    snapshot: file.snapshot,
  };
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
function findState(pane: editor.IStandaloneCodeEditor) {
  return CommonFindController.get(pane)?.getState();
}

export default function Text({
  files,
  swapped,
  reportDirty,
  back,
  saveFile,
}: {
  files: [TextFile, TextFile];
  swapped: boolean;
  back: () => void;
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
  const [activeSide, setActiveSide] = useState<TextSide | null>(null);
  const [searching, setSearching] = useState(false);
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
  const [ignoreComments, setIgnoreComments] = useState(false);
  const [comparisonView, setComparisonView] = useState<
    'normalized' | 'original' | 'comments'
  >('normalized');
  const [detail, setDetail] = useState<Detail | null>(null);
  const tableFormats = files.map((file) => tableFormat(file.name));
  const supportsTable =
    tableFormats.some(Boolean) &&
    files.every((file, i) => file.missing || tableFormats[i]);
  const formats = files.map((file) => structureFormat(file.name));
  const families = formats.map((format) =>
    format === 'jsonc' ? 'json' : format,
  );
  const supportsStructure =
    Boolean(formats[0] || formats[1]) &&
    (files[0].missing || files[1].missing || families[0] === families[1]);
  const firstRule = textComparisonRule(files[0].name);
  const commentRule =
    firstRule === textComparisonRule(files[1].name) ? firstRule : undefined;
  const activeRule = ignoreComments ? commentRule : undefined;
  const commentsOnly = Boolean(activeRule) && comparisonView === 'comments';
  const rawView = useRef<{
    side: TextSide;
    state: editor.IDiffEditorViewState | null;
  } | null>(null);
  const hasNormalization =
    Boolean(activeRule) || Object.values(normalization).some(Boolean);
  const projected = hasNormalization && comparisonView !== 'original';
  const endingDifference = useMemo(
    () => firstLineEndingDifference(files[0].value, files[1].value),
    [files],
  );
  const [diffBlocks, setDiffBlocks] = useState<DiffBlocks | null>(null);
  const [selectedLines, setSelectedLines] = useState<SelectedLines | null>(
    null,
  );
  const [characterRanges, setCharacterRanges] =
    useState<CharacterRanges | null>(null);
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
      : files.some((file) => file.missing)
        ? '한쪽 파일만 있음'
        : commentsOnly
          ? '주석 내용 동일'
          : showEndingDifference
            ? '본문 동일'
            : projected
              ? '옵션 적용 후 동일'
              : '텍스트 동일';
  const searchSide = activeSide ?? rightSide;

  function toggleDetail() {
    if (detail) {
      setComparisonView('original');
      setDetail(null);
      return;
    }
    const pair = drafts.current;
    if (!pair || writing.current) return;
    function readSide<F extends string>(
      side: TextSide,
      draft: Draft,
      format: F | undefined,
    ) {
      const file = files[side];
      if (!format || file.missing) return null;
      const value = draft.model.getValue();
      const unsaved = value !== draft.saved;
      return {
        name: file.name,
        format,
        value: unsaved ? value : draft.original,
        original: draft.original,
        draft: unsaved,
      };
    }
    if (supportsTable) {
      setDetail({
        kind: 'table',
        sides: [
          readSide(0, pair[0], tableFormats[0]),
          readSide(1, pair[1], tableFormats[1]),
        ],
      });
    } else if (supportsStructure) {
      setDetail({
        kind: 'structure',
        sides: [
          readSide(0, pair[0], formats[0]),
          readSide(1, pair[1], formats[1]),
        ],
      });
    }
  }

  function activePane() {
    const view = diff.current;
    if (!view) return;
    const original = view.getOriginalEditor();
    const side = focused.current;
    return side === leftSide ? original : view.getModifiedEditor();
  }

  function openFind(replace: boolean) {
    const pane = activePane();
    if (!pane) return;
    const side = focused.current ?? rightSide;
    if (replace && (projected || !native || files[side].readOnly)) return;
    if (!pane.hasWidgetFocus()) pane.focus();
    const action = replace
      ? 'editor.action.startFindReplaceAction'
      : 'actions.find';
    void pane.getAction(action)?.run();
  }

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
    setActiveSide(null);
    setSearching(false);
    setStructure(null);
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
    setCharacterRanges(null);
    setBlockIndex(0);
    const source = {
      original: pair[leftSide].model,
      modified: pair[rightSide].model,
    };
    const originalPane = view.getOriginalEditor();
    const modifiedPane = view.getModifiedEditor();
    const canEdit = (side: 'original' | 'modified') =>
      native &&
      !commentsOnly &&
      !files[side === 'original' ? leftSide : rightSide].readOnly;
    const commentProjection = activeRule
      ? { createScanner: activeRule, only: commentsOnly }
      : undefined;
    function preview(raw: editor.ITextModel) {
      const project = () => projectLines(raw, normalization, commentProjection);
      let projection = project();
      const model = editor.createModel(
        projection.value,
        commentsOnly ? 'plaintext' : raw.getLanguageId(),
      );
      const refresh = raw.onDidChangeContent(() => {
        projection = project();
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
    setSearching(false);
    // Find controllers belong to the panes, not to the drafts being swapped.
    for (const pane of [view.getOriginalEditor(), view.getModifiedEditor()]) {
      findState(pane)?.change(
        {
          isRevealed: false,
          isReplaceRevealed: false,
          searchString: '',
          replaceString: '',
          searchScope: null,
        },
        false,
      );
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
    const panes = [view.getOriginalEditor(), view.getModifiedEditor()];
    function activate(pane: editor.IStandaloneCodeEditor) {
      const model = pane.getModel();
      if (!model) return;
      const side = pane === originalPane ? leftSide : rightSide;
      focused.current = side;
      setActiveSide(side);
      for (const other of panes) {
        if (other === pane) continue;
        const state = findState(other);
        if (!state?.isRevealed) continue;
        // Monaco can restore focus to the old pane when hiding a focused find input.
        state.change({ isRevealed: false }, false);
        if (other.hasWidgetFocus()) pane.focus();
      }
    }
    const searchListeners = panes.flatMap((pane) => {
      const state = findState(pane);
      return [
        pane.onDidFocusEditorText(() => activate(pane)),
        pane.onMouseDown(({ event, target }) => {
          if (
            event.leftButton &&
            (target.type === editor.MouseTargetType.CONTENT_TEXT ||
              target.type === editor.MouseTargetType.CONTENT_EMPTY)
          ) {
            activate(pane);
          }
        }),
        state?.onFindReplaceStateChange(({ isRevealed }) => {
          if (!isRevealed) return;
          if (state.isRevealed) activate(pane);
          setSearching(panes.some((item) => findState(item)?.isRevealed));
        }),
      ];
    });
    const subscriptions = [modifiedPane.onDidChangeCursorPosition(update)];
    const leftInline = originalPane.createDecorationsCollection();
    const rightInline = modifiedPane.createDecorationsCollection();
    const stop = observeDiffBlocks(
      view,
      viewModel,
      (snapshot) => {
        current = snapshot;
        setDiffBlocks(snapshot);
        if (snapshot) {
          const { original, modified } = viewModel.model;
          const [removed, inserted] = inlineDecorations(
            [original, modified],
            view.getLineChanges() ?? [],
            !projected && hasNormalization ? normalization : undefined,
          );
          leftInline.set(removed);
          rightInline.set(inserted);
        } else {
          leftInline.clear();
          rightInline.clear();
        }
        const start = snapshot?.blocks[0]?.modifiedAnchor;
        if (first && start !== undefined) {
          first = false;
          const lineNumber = Math.max(1, start);
          modifiedPane.setPosition({ lineNumber, column: 1 });
          modifiedPane.revealLineInCenter(lineNumber);
        }
        update();
      },
      native && !commentsOnly ? setSelectedLines : undefined,
      source,
      canEdit,
      previews ? (side) => previews[side].lines() : undefined,
    );
    const stopCharacters =
      native && !projected
        ? observeCharacterRanges(view, source, canEdit, setCharacterRanges)
        : undefined;
    return () => {
      stopCharacters?.();
      stop();
      for (const listener of searchListeners) listener?.dispose();
      for (const subscription of subscriptions) subscription.dispose();
      if (diff.current === view) {
        leftInline.clear();
        rightInline.clear();
        if (!projected)
          rawView.current = { side: leftSide, state: view.saveViewState() };
        view.setModel(null);
      }
      viewModel.dispose();
      previews?.original.dispose();
      previews?.modified.dispose();
    };
  }, [
    files,
    leftSide,
    rightSide,
    normalization,
    hasNormalization,
    projected,
    activeRule,
    commentsOnly,
    reportDirty,
  ]);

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
      draft.original = draft.snapshot.value;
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
    const mac = navigator.platform.startsWith('Mac');
    function onSearchKey(event: KeyboardEvent) {
      if (
        detail ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('dialog[open]')
      )
        return;
      if (event.key === 'Escape') {
        const pane = activePane();
        if (!pane || event.repeat) return;
        const state = findState(pane);
        if (!state?.isRevealed) {
          // Monaco otherwise consumes Escape to collapse the last search match.
          if (pane.hasTextFocus()) {
            event.preventDefault();
            event.stopPropagation();
            back();
          }
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        state.change({ isRevealed: false }, false);
        pane.focus();
        return;
      }

      const primary = mac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      const find = event.code === 'KeyF' && !event.altKey;
      const replace = mac
        ? event.code === 'KeyF' && event.altKey
        : event.code === 'KeyH' && !event.altKey;
      if (!primary || event.shiftKey || (!find && !replace)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) openFind(replace);
    }
    window.addEventListener('keydown', onSearchKey, true);
    return () => window.removeEventListener('keydown', onSearchKey, true);
  });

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
        detail ||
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

  const original = (
    <>
      <div className="tools">
        <strong>Text Compare</strong>
        <span role="status" aria-label="검색 대상">
          검색 대상: {searchSide === leftSide ? '왼쪽' : '오른쪽'}
        </span>
        <button
          type="button"
          aria-expanded={searching}
          onClick={() => openFind(false)}
        >
          찾기
        </button>
        <button
          type="button"
          disabled={projected || !native || files[searchSide].readOnly}
          onClick={() => openFind(true)}
        >
          바꾸기
        </button>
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
                setComparisonView('normalized');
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
        {commentRule && (
          <label>
            <input
              type="checkbox"
              checked={ignoreComments}
              onChange={(event) => {
                setIgnoreComments(event.target.checked);
                setComparisonView('normalized');
              }}
            />{' '}
            JSONC 주석 무시
          </label>
        )}
        {activeRule && (
          <button
            type="button"
            aria-pressed={commentsOnly}
            onClick={() =>
              setComparisonView(commentsOnly ? 'normalized' : 'comments')
            }
          >
            주석 차이 보기
          </button>
        )}
        {hasNormalization && (
          <>
            <span>
              {commentsOnly
                ? '주석만 비교 · 원문 줄 번호'
                : projected
                  ? '정규화 미리보기 · 원문 줄 번호'
                  : '원문 표시 중'}
            </span>
            <button
              type="button"
              onClick={() =>
                setComparisonView(projected ? 'original' : 'normalized')
              }
            >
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
      {native && !commentsOnly && diffBlocks && selectedBlock >= 0 && (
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
      {native && !commentsOnly && (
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
      {native && !projected && characterRanges && (
        <div className="tools" role="group" aria-label="문자 범위 반영">
          {(['original', 'modified'] as const).map((side) => (
            <button
              key={side}
              type="button"
              onClick={() => characterRanges.capture(side)}
            >
              {side === 'original' ? '왼쪽' : '오른쪽'} 범위 지정
            </button>
          ))}
          <span id="text-character-ranges" role="status">
            {characterRanges.ranges.original || characterRanges.ranges.modified
              ? (['original', 'modified'] as const)
                  .map((side) => {
                    const range = characterRanges.ranges[side]?.range;
                    const label = side === 'original' ? '왼쪽' : '오른쪽';
                    return `${label} ${range ? describeCharacterRange(range) : '미지정'}`;
                  })
                  .join(' / ') + ' · 범위 끝 제외'
              : '양쪽 편집기에서 범위를 각각 지정하세요. 삽입할 쪽은 커서만 두세요.'}
          </span>
          {(['original', 'modified'] as const).map((source) => {
            const toRight = source === 'original';
            const from = characterRanges.ranges[source]?.range;
            const to =
              characterRanges.ranges[toRight ? 'modified' : 'original']?.range;
            return (
              <button
                key={source}
                type="button"
                aria-label={
                  toRight
                    ? '왼쪽 문자 범위를 오른쪽으로 반영'
                    : '오른쪽 문자 범위를 왼쪽으로 반영'
                }
                aria-describedby="text-character-ranges"
                disabled={
                  !from ||
                  from.isEmpty() ||
                  !to ||
                  files[toRight ? rightSide : leftSide].readOnly
                }
                onClick={() => characterRanges.apply(source)}
              >
                {toRight ? '문자 반영 →' : '← 문자 반영'}
              </button>
            );
          })}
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

  return (
    <>
      {(supportsStructure || supportsTable) && (
        <div className="tools">
          <button
            type="button"
            onClick={toggleDetail}
            disabled={saving !== null}
          >
            {detail ? '원문 보기' : supportsTable ? '테이블 보기' : '구조 보기'}
          </button>
          {detail && <span>읽기 전용</span>}
        </div>
      )}
      <div className="text-original" hidden={detail !== null}>
        {original}
      </div>
      {detail?.kind === 'structure' && (
        <StructuredText
          key={leftSide}
          left={detail.sides[leftSide]}
          right={detail.sides[rightSide]}
        />
      )}
      {detail?.kind === 'table' && (
        <TableText
          left={detail.sides[leftSide]}
          right={detail.sides[rightSide]}
        />
      )}
    </>
  );
}
