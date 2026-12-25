import type { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';

type LineSpan = { start: number; end: number };
type DiffSide = 'original' | 'modified';

type Block = {
  original: LineSpan;
  modified: LineSpan;
  modifiedAnchor: number;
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
  if (pane.executeEdits('diffs.applyBlock', [{ range, text }])) {
    pane.pushUndoStop();
    pane.focus();
  }
}

export function observeDiffBlocks(
  view: editor.IStandaloneDiffEditor,
  viewModel: ReturnType<editor.IStandaloneDiffEditor['createViewModel']>,
  publish: (snapshot: DiffBlocks | null) => void,
) {
  const { original, modified } = viewModel.model;
  let generation = 0;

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
      }));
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
  ];
  refresh();
  return () => {
    generation++;
    for (const subscription of subscriptions) subscription.dispose();
  };
}
