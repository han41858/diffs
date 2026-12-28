import { Range, type editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import type { TextNormalization } from './text-blocks';

type Token = { text: string; start: number; end: number };
type Edit = { start: [number, number]; end: [number, number] };
type Side = 0 | 1;
const sides = [0, 1] as const;
const segmenter =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;

function tokens(value: string, options?: TextNormalization): Token[] {
  let text = value;
  let offsets: number[] | undefined;
  if (options?.indentation || options?.whitespace || options?.letterCase) {
    offsets = [];
    text = '';
    const indent = /^[ \t]*/.exec(value)![0].length;
    let offset = 0;
    for (const point of value) {
      const space = point === ' ' || point === '\t';
      if (
        !space ||
        !(offset < indent ? options.indentation : options.whitespace)
      ) {
        text += point;
        // Lowercase the whole string below for contextual mappings. The
        // per-code-point length also accounts for expansions such as İ.
        const length = options.letterCase
          ? point.toLowerCase().length
          : point.length;
        for (let i = 0; i < length; i++) {
          offsets.push(offset + Math.min(i, point.length - 1));
        }
      }
      offset += point.length;
    }
    if (options.letterCase) text = text.toLowerCase();
  }
  const token = (part: string, index: number) => ({
    text: part,
    start: offsets?.[index] ?? index,
    end: (offsets?.[index + part.length - 1] ?? index + part.length - 1) + 1,
  });
  if (segmenter && text.length <= 16_384) {
    return Array.from(segmenter.segment(text), ({ segment, index }) =>
      token(segment, index),
    );
  }
  let index = 0;
  return Array.from(text, (point) => {
    const result = token(point, index);
    index += point.length;
    return result;
  });
}

function characterEdits(a: Token[], b: Token[]): Edit[] {
  let prefix = 0;
  while (prefix < a.length && a[prefix].text === b[prefix]?.text) prefix++;
  let n = a.length - prefix;
  let m = b.length - prefix;
  while (n && m && a[prefix + n - 1].text === b[prefix + m - 1].text) {
    n--;
    m--;
  }
  if (!n && !m) return [];
  const coarse: Edit[] = [
    { start: [prefix, prefix], end: [prefix + n, prefix + m] },
  ];
  if (!n || !m) return coarse;

  // Bounded Myers search: distant short changes need not allocate a matrix
  // proportional to the length of the whole line.
  const limit = 128;
  if (Math.abs(n - m) > limit) return coarse;
  const center = limit + 1;
  const trace: Int32Array[] = [];
  let comparisons = 500_000;
  const previousDiagonal = (row: Int32Array, k: number, d: number) =>
    k === -d || (k !== d && row[center + k - 1] < row[center + k + 1])
      ? k + 1
      : k - 1;
  for (let d = 0; d <= limit; d++) {
    const previous = trace[d - 1];
    const row = new Int32Array(center * 2 + 1);
    trace.push(row);
    for (let k = -d; k <= d; k += 2) {
      const from = d ? previousDiagonal(previous, k, d) : 0;
      let x = d ? previous[center + from] + Number(from < k) : 0;
      let y = x - k;
      while (x < n && y < m) {
        if (--comparisons < 0) return coarse;
        if (a[prefix + x].text !== b[prefix + y].text) break;
        x++;
        y++;
      }
      row[center + k] = x;
      if (x < n || y < m) continue;
      const steps: Edit[] = [];
      let diagonal = k;
      for (let i = d; i > 0; i--) {
        const prior = trace[i - 1];
        const next = previousDiagonal(prior, diagonal, i);
        const startX = prefix + prior[center + next];
        const startY = startX - next;
        steps.push({
          start: [startX, startY],
          end: [
            startX + Number(next < diagonal),
            startY + Number(next > diagonal),
          ],
        });
        diagonal = next;
      }
      const edits: Edit[] = [];
      for (const step of steps.reverse()) {
        const last = edits.at(-1);
        if (
          last &&
          sides.every((side) => last.end[side] === step.start[side])
        ) {
          last.end = step.end;
        } else {
          edits.push(step);
        }
      }
      return edits;
    }
  }
  return coarse;
}

function* pairedLines(
  changes: editor.ILineChange[],
): Generator<[number, number]> {
  for (const change of changes) {
    const a = change.originalStartLineNumber;
    const b = change.modifiedStartLineNumber;
    if (!change.originalEndLineNumber || !change.modifiedEndLineNumber)
      continue;
    if (
      a === change.originalEndLineNumber &&
      b === change.modifiedEndLineNumber
    ) {
      yield [a, b];
      continue;
    }
    const inner = change.charChanges ?? [];
    // Keep Monaco's line-only treatment when a block crosses line boundaries
    // without a reliable one-to-one mapping.
    if (
      inner.some(
        (edit) =>
          edit.originalStartLineNumber !== edit.originalEndLineNumber ||
          edit.modifiedStartLineNumber !== edit.modifiedEndLineNumber,
      )
    )
      continue;
    const forward = new Map<number, number>();
    const backward = new Map<number, number>();
    const record = (map: Map<number, number>, from: number, to: number) => {
      const old = map.get(from);
      map.set(from, old === undefined || old === to ? to : 0);
    };
    for (const edit of inner) {
      const from = edit.originalStartLineNumber;
      const to = edit.modifiedStartLineNumber;
      if (
        from < a ||
        from > change.originalEndLineNumber ||
        to < b ||
        to > change.modifiedEndLineNumber
      )
        continue;
      record(forward, from, to);
      record(backward, to, from);
    }
    for (const [from, to] of forward) {
      if (to && backward.get(to) === from) yield [from, to];
    }
  }
}

export function inlineDecorations(
  models: [editor.ITextModel, editor.ITextModel],
  changes: editor.ILineChange[],
  options?: TextNormalization,
): [editor.IModelDeltaDecoration[], editor.IModelDeltaDecoration[]] {
  const decorations: [
    editor.IModelDeltaDecoration[],
    editor.IModelDeltaDecoration[],
  ] = [[], []];
  for (const lines of pairedLines(changes)) {
    const raw = sides.map((side) => models[side].getLineContent(lines[side]));
    if (raw[0] === raw[1] || raw.some((value) => value.length > 65_536))
      continue;
    const units = raw.map((value) => tokens(value, options));
    const direction = ['removed', 'inserted'] as const;
    // Use the same tie-breaking after swapping the panes.
    const compare = (a: Token[], b: Token[]): Edit[] =>
      raw[0] <= raw[1]
        ? characterEdits(a, b)
        : characterEdits(b, a).map(({ start, end }) => ({
            start: [start[1], start[0]],
            end: [end[1], end[0]],
          }));
    const add = (side: Side, start: number, end: number, kind: string) => {
      const line = lines[side];
      const className = `diffs-inline-${kind}`;
      decorations[side].push({
        range: new Range(line, start + 1, line, end + 1),
        options:
          start === end
            ? { description: className, beforeContentClassName: className }
            : { description: className, inlineClassName: className },
      });
    };
    const previous = [0, 0];
    const ignoredBefore = (ends: number[]) => {
      if (!options) return;
      const a = raw[0].slice(previous[0], ends[0]);
      const b = raw[1].slice(previous[1], ends[1]);
      if (a === b) return;
      const parts = [tokens(a), tokens(b)];
      for (const edit of compare(parts[0], parts[1])) {
        for (const side of sides) {
          if (edit.start[side] === edit.end[side]) continue;
          add(
            side,
            previous[side] + parts[side][edit.start[side]].start,
            previous[side] + parts[side][edit.end[side] - 1].end,
            'ignored',
          );
        }
      }
    };
    for (const edit of compare(units[0], units[1])) {
      const starts = sides.map(
        (side) => units[side][edit.start[side]]?.start ?? raw[side].length,
      );
      ignoredBefore(starts);
      for (const side of sides) {
        const from = edit.start[side];
        const to = edit.end[side];
        let start = starts[side];
        let end = start;
        if (from === to) {
          add(side, start, end, `${direction[side === 0 ? 1 : 0]}-anchor`);
        } else {
          for (let i = from; i < to; i++) {
            const token = units[side][i];
            // Do not paint whitespace removed between retained tokens.
            if (end < token.start) {
              add(side, start, end, direction[side]);
              start = token.start;
            }
            end = token.end;
          }
          add(side, start, end, direction[side]);
        }
        previous[side] = end;
      }
    }
    ignoredBefore(raw.map((value) => value.length));
  }
  return decorations;
}
