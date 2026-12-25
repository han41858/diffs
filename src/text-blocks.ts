import type {
  editor,
  Selection,
} from 'monaco-editor/esm/vs/editor/editor.api.js';

type LineSpan = { start: number; end: number };
type DiffSide = 'original' | 'modified';

type Block = {
  original: LineSpan;
  modified: LineSpan;
  modifiedAnchor: number;
  charChanges?: editor.ICharChange[];
};

export type SelectedLines = {
  source: DiffSide;
  from: LineSpan;
  to: LineSpan | null;
  apply: () => void;
};

export type DiffBlocks = {
  blocks: Block[];
  apply: (index: number, target: DiffSide) => void;
};

function lineSpan(start: number, end: number): LineSpan {
  // The legacy Monaco API uses inclusive ends, or the preceding line and 0
  // for an empty range. Internally use half-open ranges, including at EOF.
  return end === 0
    ? { start: start + 1, end: start + 1 }
    : { start, end: end + 1 };
}

export function describeLineSpan({ start, end }: LineSpan) {
  if (start === end) return start === 1 ? '파일 시작' : `${start - 1}줄 뒤`;
  return end === start + 1 ? `${start}줄` : `${start}–${end - 1}줄`;
}

function opposite(side: DiffSide): DiffSide {
  return side === 'original' ? 'modified' : 'original';
}

function selectedSpan(selection: Selection): LineSpan {
  const { startLineNumber: start, endLineNumber, endColumn } = selection;
  // A selection ending at the start of the next line excludes that line.
  const end =
    endColumn === 1 && endLineNumber > start
      ? endLineNumber
      : endLineNumber + 1;
  return { start, end };
}

function mappedSelection(blocks: Block[], source: DiffSide, from: LineSpan) {
  const block = blocks.find(
    (block) =>
      block[source].start <= from.start && from.end <= block[source].end,
  );
  if (!block) return null;
  const target = opposite(source);
  const destination = block[target];
  const size = (span: LineSpan) => span.end - span.start;
  if (size(destination) === 0) return destination;
  if (size(destination) === 1 && size(block[source]) === 1) return destination;

  // In mixed blocks, only use line pairs evidenced by Monaco's inner edits.
  // A multiline edit touches both endpoint lines and cannot establish a pair.
  const inner = (block.charChanges ?? []).map((change) => ({
    original: {
      start: change.originalStartLineNumber,
      end: change.originalEndLineNumber + 1,
    },
    modified: {
      start: change.modifiedStartLineNumber,
      end: change.modifiedEndLineNumber + 1,
    },
  }));
  const overlaps = (a: LineSpan, b: LineSpan) =>
    a.start < b.end && b.start < a.end;
  const paired = new Set<number>();
  let offset: number | undefined;
  for (const edit of inner) {
    const a = edit[source];
    const b = edit[target];
    if (!overlaps(from, a)) continue;
    if (size(a) !== 1 || size(b) !== 1) return null;
    const next = b.start - a.start;
    if (offset !== undefined && offset !== next) return null;
    offset = next;
    paired.add(a.start);
  }
  if (offset === undefined || paired.size !== size(from)) return null;
  const to = { start: from.start + offset, end: from.end + offset };
  if (to.start < destination.start || to.end > destination.end) return null;
  if (
    inner.some(
      (edit) => overlaps(to, edit[target]) && !overlaps(from, edit[source]),
    )
  ) {
    return null;
  }
  return to;
}

function applyMappedLines(
  source: editor.ITextModel,
  from: LineSpan,
  pane: editor.IStandaloneCodeEditor,
  to: LineSpan,
) {
  const target = pane.getModel();
  if (!target) return;
  const valid = ({ start, end }: LineSpan, model: editor.ITextModel) =>
    start >= 1 && start <= end && end <= model.getLineCount() + 1;
  if (!valid(from, source) || !valid(to, target)) return;

  const last = target.getLineCount();
  const hasSuffix = to.end <= last;
  // Before a shared suffix, replace through the following separator. At EOF,
  // include the preceding separator instead so tail deletions leave no EOL.
  const withPrefixEol = !hasSuffix && to.start > 1;
  const startLineNumber = withPrefixEol ? to.start - 1 : to.start;
  const range = {
    startLineNumber,
    startColumn: withPrefixEol ? target.getLineMaxColumn(startLineNumber) : 1,
    endLineNumber: hasSuffix ? to.end : last,
    endColumn: hasSuffix ? 1 : target.getLineMaxColumn(last),
  };
  let text = '';
  if (from.start !== from.end) {
    text = source.getValueInRange({
      startLineNumber: from.start,
      startColumn: 1,
      endLineNumber: from.end - 1,
      endColumn: source.getLineMaxColumn(from.end - 1),
    });
    const eol = target.getEOL();
    text = text.split(source.getEOL()).join(eol);
    if (hasSuffix) text += eol;
    else if (withPrefixEol) text = eol + text;
  }

  pane.pushUndoStop();
  if (pane.executeEdits('diffs.applyLines', [{ range, text }])) {
    pane.pushUndoStop();
    pane.focus();
  }
}

export function observeDiffBlocks(
  view: editor.IStandaloneDiffEditor,
  viewModel: ReturnType<editor.IStandaloneDiffEditor['createViewModel']>,
  publish: (snapshot: DiffBlocks | null) => void,
  publishSelection: (selection: SelectedLines | null) => void,
) {
  const { original, modified } = viewModel.model;
  const panes = {
    original: view.getOriginalEditor(),
    modified: view.getModifiedEditor(),
  };
  let generation = 0;
  let selectionGeneration = 0;
  let active: DiffSide | null = null;
  let currentSelection: (() => SelectedLines | null) | undefined;

  function updateSelection() {
    selectionGeneration++;
    publishSelection(currentSelection?.() ?? null);
  }

  function refresh() {
    const ticket = ++generation;
    const originalVersion = original.getVersionId();
    const modifiedVersion = modified.getVersionId();
    const isCurrent = () => {
      const model = view.getModel();
      return (
        ticket === generation &&
        model?.original === original &&
        model.modified === modified &&
        original.getVersionId() === originalVersion &&
        modified.getVersionId() === modifiedVersion
      );
    };
    publish(null);
    currentSelection = undefined;
    updateSelection();
    // Let Monaco's model listeners invalidate the previous calculation before
    // waiting; an update event alone can also represent provisional mappings.
    queueMicrotask(async () => {
      if (!isCurrent()) return;
      await viewModel.waitForDiff();
      if (!isCurrent()) return;
      const changes = view.getLineChanges();
      if (!changes) return;
      const blocks = changes.map((change) => ({
        original: lineSpan(
          change.originalStartLineNumber,
          change.originalEndLineNumber,
        ),
        modified: lineSpan(
          change.modifiedStartLineNumber,
          change.modifiedEndLineNumber,
        ),
        modifiedAnchor: change.modifiedStartLineNumber,
        charChanges: change.charChanges,
      }));
      currentSelection = () => {
        const source = active;
        if (!source || !isCurrent()) return null;
        const pane = panes[source];
        const selection = pane.getSelection();
        if (!selection || pane.getSelections()?.length !== 1) return null;
        const from = selectedSpan(selection);
        const to = mappedSelection(blocks, source, from);
        const selectionTicket = selectionGeneration;
        return {
          source,
          from,
          to,
          apply() {
            if (
              !to ||
              !isCurrent() ||
              selectionTicket !== selectionGeneration ||
              pane.getSelections()?.length !== 1 ||
              !pane.getSelection()?.equalsRange(selection)
            ) {
              return;
            }
            applyMappedLines(
              viewModel.model[source],
              from,
              panes[opposite(source)],
              to,
            );
          },
        };
      };
      updateSelection();
      publish({
        blocks,
        apply(index, target) {
          const block = blocks[index];
          if (!block || !isCurrent()) return;
          if (target === 'modified') {
            applyMappedLines(
              original,
              block.original,
              view.getModifiedEditor(),
              block.modified,
            );
          } else {
            applyMappedLines(
              modified,
              block.modified,
              view.getOriginalEditor(),
              block.original,
            );
          }
        },
      });
    });
  }

  const subscriptions = [
    original.onDidChangeContent(refresh),
    modified.onDidChangeContent(refresh),
    view.onDidUpdateDiff(refresh),
    ...(['original', 'modified'] as const).flatMap((side) => {
      const pane = panes[side];
      return [
        pane.onDidFocusEditorText(() => {
          active = side;
          updateSelection();
        }),
        pane.onDidChangeCursorSelection(() => {
          if (pane.hasTextFocus()) active = side;
          if (active === side) updateSelection();
        }),
      ];
    }),
  ];
  refresh();
  return () => {
    generation++;
    for (const subscription of subscriptions) subscription.dispose();
  };
}
