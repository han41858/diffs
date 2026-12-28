import type {
  editor,
  IRange,
  Range,
  Selection,
} from 'monaco-editor/esm/vs/editor/editor.api.js';
import type { CommentRange, CommentScannerFactory } from './text-language';

type LineSpan = { start: number; end: number };
type DiffSide = 'original' | 'modified';

export type TextNormalization = {
  indentation: boolean;
  whitespace: boolean;
  blankLines: boolean;
  letterCase: boolean;
};

const blank = /^[ \t]*$/;

function withoutComments(line: string, ranges: CommentRange[]) {
  const parts: string[] = [];
  let offset = 0;
  let previous = '';
  for (const [start, end] of ranges) {
    const part = line.slice(offset, start);
    parts.push(part);
    previous = part.at(-1) ?? previous;
    offset = end;
    if (/[ \t]/.test(previous)) {
      // Keep one side of the spacing around an inline comment.
      while (/[ \t]/.test(line[offset] ?? '')) offset++;
    } else if (/[\w.+-]/.test(previous) && /[\w.+-]/.test(line[offset] ?? '')) {
      // Removing a comment must not join two bare tokens.
      parts.push(' ');
      previous = ' ';
    }
  }
  const suffix = line.slice(offset);
  const prefix = parts.join('');
  return blank.test(suffix) ? prefix.replace(/[ \t]+$/, '') : prefix + suffix;
}

export function projectLines(
  model: editor.ITextModel,
  options: TextNormalization,
  comments?: { createScanner: CommentScannerFactory; only: boolean },
) {
  const lines: string[] = [];
  const originalLines: number[] = [];
  const scan = comments?.createScanner();
  for (let line = 1; line <= model.getLineCount(); line++) {
    const original = model.getLineContent(line);
    const ranges = scan?.(original);
    if (comments?.only) {
      if (ranges?.length) {
        lines.push(
          ranges.map(([start, end]) => original.slice(start, end)).join(' '),
        );
        originalLines.push(line);
      }
      continue;
    }
    let value = ranges?.length ? withoutComments(original, ranges) : original;
    if ((ranges?.length || options.blankLines) && blank.test(value)) continue;
    if (options.indentation || options.whitespace) {
      const indent = /^[ \t]*/.exec(value)![0];
      let body = value.slice(indent.length);
      if (options.whitespace) body = body.replace(/[ \t]/g, '');
      value = (options.indentation ? '' : indent) + body;
    }
    lines.push(options.letterCase ? value.toLowerCase() : value);
    originalLines.push(line);
  }
  return { value: lines.join('\n'), originalLines };
}

export function firstLineEndingDifference(left: string, right: string) {
  // Monaco uses a single EOL per model. Compare the loaded separators before
  // that conversion, without treating extra lines as a format change.
  const a = /\r\n|\n|\r/g;
  const b = /\r\n|\n|\r/g;
  const label = (eol: string) =>
    eol === '\r\n' ? 'CRLF' : eol === '\n' ? 'LF' : 'CR';
  for (let line = 1; ; line++) {
    const from = a.exec(left);
    const to = b.exec(right);
    if (!from || !to) return null;
    if (from[0] !== to[0]) {
      return { line, left: label(from[0]), right: label(to[0]) };
    }
  }
}

function originalSpan(span: LineSpan, lines: readonly number[]): LineSpan {
  // An empty diff range inserts before the next visible source line, or after
  // the last visible one at EOF. Omitted lines outside a block stay untouched.
  const start = lines[span.start - 1] ?? (lines.at(-1) ?? 0) + 1;
  const last = lines[span.end - 2];
  return {
    start,
    end: span.start === span.end || last === undefined ? start : last + 1,
  };
}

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

type CapturedRange = { range: Range; version: number };

export type CharacterRanges = {
  ranges: Partial<Record<DiffSide, CapturedRange>>;
  capture: (side: DiffSide) => void;
  apply: (source: DiffSide) => void;
};

export function describeCharacterRange(range: Range) {
  const start = `${range.startLineNumber}줄 ${range.startColumn}열`;
  return range.isEmpty()
    ? `${start} (삽입 위치)`
    : `${start}–${range.endLineNumber}줄 ${range.endColumn}열`;
}

export function observeCharacterRanges(
  view: editor.IStandaloneDiffEditor,
  drafts: Record<DiffSide, editor.ITextModel>,
  canEdit: (side: DiffSide) => boolean,
  publish: (selection: CharacterRanges) => void,
) {
  const panes = {
    original: view.getOriginalEditor(),
    modified: view.getModifiedEditor(),
  };
  let ranges: CharacterRanges['ranges'] = {};
  let disposed = false;

  function capture(side: DiffSide) {
    const pane = panes[side];
    const model = drafts[side];
    if (disposed || pane.getModel() !== model) return;
    const selection =
      pane.getSelections()?.length === 1 ? pane.getSelection() : null;
    // Reject invalid endpoints rather than expanding the user's selection.
    const captured =
      selection && model.validateRange(selection).equalsRange(selection)
        ? { range: selection, version: model.getVersionId() }
        : undefined;
    ranges = { ...ranges, [side]: captured };
    update();
  }

  function update() {
    const snapshot = ranges;
    publish({
      ranges: snapshot,
      capture,
      apply(source) {
        const target = opposite(source);
        const from = snapshot[source];
        const to = snapshot[target];
        const sourceModel = drafts[source];
        const targetModel = drafts[target];
        if (
          disposed ||
          snapshot !== ranges ||
          !from ||
          !to ||
          from.range.isEmpty() ||
          !canEdit(target) ||
          panes[source].getModel() !== sourceModel ||
          panes[target].getModel() !== targetModel ||
          sourceModel.getVersionId() !== from.version ||
          targetModel.getVersionId() !== to.version
        ) {
          return;
        }
        const text = sourceModel
          .getValueInRange(from.range)
          .split(sourceModel.getEOL())
          .join(targetModel.getEOL());
        if (text === targetModel.getValueInRange(to.range)) return;
        applyTextEdit(
          panes[target],
          targetModel,
          to.range,
          text,
          'diffs.applyCharacters',
        );
      },
    });
  }

  function clear() {
    if (!ranges.original && !ranges.modified) return;
    ranges = {};
    update();
  }

  const subscriptions = Object.values(drafts).map((model) =>
    model.onDidChangeContent(clear),
  );
  update();
  return () => {
    disposed = true;
    for (const subscription of subscriptions) subscription.dispose();
  };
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
  target: editor.ITextModel,
  to: LineSpan,
  pane: editor.IStandaloneCodeEditor,
) {
  // An empty model has a virtual empty line, not a suffix to preserve.
  if (to.start === 1 && to.end === 1 && target.getValueLength() === 0) {
    to = { start: 1, end: 2 };
  }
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

  applyTextEdit(pane, target, range, text, 'diffs.applyLines');
}

function applyTextEdit(
  pane: editor.IStandaloneCodeEditor,
  target: editor.ITextModel,
  range: IRange,
  text: string,
  command: string,
) {
  if (pane.getModel() === target) {
    pane.pushUndoStop();
    if (!pane.executeEdits(command, [{ range, text }])) return;
    pane.pushUndoStop();
  } else {
    target.pushStackElement();
    target.pushEditOperations(null, [{ range, text }], () => null);
    target.pushStackElement();
  }
  pane.focus();
}

export function observeDiffBlocks(
  view: editor.IStandaloneDiffEditor,
  viewModel: ReturnType<editor.IStandaloneDiffEditor['createViewModel']>,
  publish: (snapshot: DiffBlocks | null) => void,
  publishSelection: ((selection: SelectedLines | null) => void) | undefined,
  drafts: Record<DiffSide, editor.ITextModel>,
  canEdit: (side: DiffSide) => boolean,
  projection: ((side: DiffSide) => readonly number[]) | undefined,
) {
  const { original, modified } = viewModel.model;
  const map = (side: DiffSide, span: LineSpan) =>
    projection ? originalSpan(span, projection(side)) : span;
  function apply(source: DiffSide, from: LineSpan, to: LineSpan) {
    const target = opposite(source);
    if (!canEdit(target)) return;
    applyMappedLines(drafts[source], from, drafts[target], to, panes[target]);
  }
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
    publishSelection?.(currentSelection?.() ?? null);
  }

  function refresh() {
    const ticket = ++generation;
    const originalVersion = original.getVersionId();
    const modifiedVersion = modified.getVersionId();
    const leftDraftVersion = drafts.original.getVersionId();
    const rightDraftVersion = drafts.modified.getVersionId();
    const isCurrent = () => {
      const model = view.getModel();
      return (
        ticket === generation &&
        model?.original === original &&
        model.modified === modified &&
        original.getVersionId() === originalVersion &&
        modified.getVersionId() === modifiedVersion &&
        drafts.original.getVersionId() === leftDraftVersion &&
        drafts.modified.getVersionId() === rightDraftVersion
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
        const span = selectedSpan(selection);
        const mapped = mappedSelection(blocks, source, span);
        const from = map(source, span);
        if (from.start === from.end) return null;
        const to = mapped ? map(opposite(source), mapped) : null;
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
            apply(source, from, to);
          },
        };
      };
      updateSelection();
      const originalBlocks = blocks.map((block) => ({
        original: map('original', block.original),
        modified: map('modified', block.modified),
        // Cursor and reveal calls still address the displayed Monaco model.
        modifiedAnchor: block.modifiedAnchor,
      }));
      publish({
        blocks: originalBlocks,
        apply(index, target) {
          const block = originalBlocks[index];
          if (!block || !isCurrent()) return;
          const source = opposite(target);
          apply(source, block[source], block[target]);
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
