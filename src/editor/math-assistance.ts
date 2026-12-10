import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { ChangeSet, EditorState, Prec, StateEffect, StateField, type ChangeDesc, type ChangeSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { findMathRanges, type MathRange, type ProtectedRange } from "./math";
import { closingBrackets, mathBracketPairs } from "./math-brackets";
import { matchSnippet, matrixNames, snippetFieldPattern, visualSnippets } from "./math-snippets";

type StopGroups = ProtectedRange[][];
interface TabStops {
  groups: StopGroups;
  current: number;
}

const setStops = StateEffect.define<TabStops | null>({
  map: (stops, changes) => stops && { ...stops, groups: mapStops(stops.groups, changes) },
});

function mapStops(groups: StopGroups, changes: ChangeDesc): StopGroups {
  return groups.map(group => group.map(({ from, to }) => ({
    from: changes.mapPos(from, -1), to: changes.mapPos(to, 1),
  })));
}

function contains(range: ProtectedRange, from: number, to: number): boolean {
  return range.from <= from && to <= range.to;
}

const tabStops = StateField.define<TabStops | null>({
  create: () => null,
  update(previous, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setStops)) return effect.value;
    }
    if (!previous || transaction.isUserEvent("undo") || transaction.isUserEvent("redo")) return null;
    const groups = mapStops(previous.groups, transaction.changes);
    const { from, to } = transaction.newSelection.main;
    const current = groups.findIndex(group => group.some(range => contains(range, from, to)));
    return current < 0 ? null : { groups, current };
  },
});

const mirrorTabStop = EditorState.transactionFilter.of(transaction => {
  if (!transaction.docChanged || !(transaction.isUserEvent("input") || transaction.isUserEvent("delete"))) {
    return transaction;
  }
  const stops = transaction.startState.field(tabStops);
  const group = stops?.groups[stops.current];
  if (!group || group.length < 2) return transaction;
  const { from, to } = transaction.startState.selection.main;
  const source = group.find(range => contains(range, from, to));
  if (!source) return transaction;

  const mirrors: ChangeSpec[] = [];
  for (const target of group) {
    if (target === source) continue;
    transaction.changes.iterChanges((changeFrom, changeTo, _from, _to, insert) => {
      if (!contains(source, changeFrom, changeTo)) return;
      const offset = target.from - source.from;
      mirrors.push({ from: changeFrom + offset, to: changeTo + offset, insert });
    });
  }
  if (!mirrors.length) return transaction;
  const changes = transaction.startState.changes(mirrors).map(transaction.changes);
  return [transaction, { changes, sequential: true }];
});

function mathContext(state: EditorState, from: number, to: number) {
  const protectedRanges: ProtectedRange[] = [];
  syntaxTree(state).iterate({ enter(node) {
    if (/Code|URL|Link|Image/i.test(node.name)) {
      protectedRanges.push({ from: node.from, to: node.to });
    }
  } });
  const surrounding = findMathRanges(state.doc.toString(), 0, protectedRanges, true).find(range =>
    range.from < from && to < range.to,
  );
  const math = surrounding && contains({
    from: surrounding.from + surrounding.openDelimiter.length,
    to: surrounding.to - surrounding.closeDelimiter.length,
  }, from, to) ? surrounding : undefined;
  const protectedPosition = protectedRanges.some(range =>
    (from < range.to && range.from < to || contains(range, from, to) && from < range.to) &&
    (!math || range.from <= math.from || math.to <= range.to),
  );
  return { math, surrounding, protectedPosition };
}

function canAssist(view: EditorView): boolean {
  return !view.state.readOnly && !view.composing && view.state.selection.ranges.length === 1;
}

function insideLiteralArgument(math: MathRange, position: number): boolean {
  const before = math.expression.slice(0, position - math.from - math.openDelimiter.length);
  const groups: boolean[] = [];
  for (const token of before.matchAll(/\\(text|mbox|ce|pu|begin|end)\s*\{|\\.|[{}]/gs)) {
    if (token[1] || token[0] === "{") groups.push(Boolean(token[1]));
    if (token[0] === "}") groups.pop();
  }
  return groups.includes(true);
}

const sizingTrigger = /\\(?:sum|int|frac|prod|bigcup|bigcap)(?![A-Za-z])/;
const resizable = new Set(["(", "[", "\\{", "\\langle", "\\lvert", "\\lVert", "\\lfloor", "\\lceil"]);

function enlargeBrackets(expression: string, start: number, from: number, to: number): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  for (const { open, close } of mathBracketPairs(expression)) {
    if (open.sized || !resizable.has(open.text) || start + open.from > to || start + close.to < from ||
        !sizingTrigger.test(expression.slice(open.to, close.from))) continue;
    changes.push(
      { from: start + open.from, insert: "\\left" },
      { from: start + open.to, insert: /\s/.test(expression.charAt(open.to)) ? "" : " " },
      { from: start + close.from, insert: (/\s/.test(expression.charAt(close.from - 1)) ? "" : " ") + "\\right" },
    );
  }
  return changes;
}

function closeSizedBracket(view: EditorView, from: number, text: string, math: MathRange): boolean {
  if (text !== ")" && text !== "]" && text !== "}") return false;
  const start = math.from + math.openDelimiter.length;
  const offset = from - start;
  const alreadyPresent = math.expression[offset] === text;
  const expression = alreadyPresent
    ? math.expression : math.expression.slice(0, offset) + text + math.expression.slice(offset);
  const sizing = enlargeBrackets(expression, start, from, from);
  if (!sizing.length) return false;
  const inserted = view.state.changes(alreadyPresent ? [] : { from, insert: text });
  const enlarged = ChangeSet.of(sizing, inserted.newLength);
  view.dispatch({
    changes: inserted.compose(enlarged),
    selection: { anchor: enlarged.mapPos(from + 1, 1) },
    annotations: isolateHistory.of("before"),
    userEvent: "input.math",
  });
  return true;
}

function expand(view: EditorView, from: number, to: number, template: string, math?: MathRange): boolean {
  const fields = new Map<number, ProtectedRange[]>();
  let insert = "";
  let previousEnd = 0;
  for (const mark of template.matchAll(snippetFieldPattern)) {
    insert += template.slice(previousEnd, mark.index);
    if (mark[1] === "VISUAL") {
      insert += view.state.sliceDoc(from, to);
    } else {
      const value = mark[2] ?? "";
      const index = Number(mark[1]);
      const position = from + insert.length;
      const group = fields.get(index) ?? [];
      group.push({ from: position, to: position + value.length });
      fields.set(index, group);
      insert += value;
    }
    previousEnd = mark.index + mark[0].length;
  }
  insert += template.slice(previousEnd);
  let groups = [...fields].sort(([left], [right]) => left - right).map(([, group]) => group);
  let changes = view.state.changes({ from, to, insert });
  let end = from + insert.length;
  if (math) {
    const start = math.from + math.openDelimiter.length;
    const expression = view.state.sliceDoc(start, from) + insert +
      view.state.sliceDoc(to, math.to - math.closeDelimiter.length);
    const sizing = enlargeBrackets(expression, start, from, end);
    if (sizing.length) {
      const enlarged = ChangeSet.of(sizing, changes.newLength);
      changes = changes.compose(enlarged);
      groups = mapStops(groups, enlarged);
      end = enlarged.mapPos(end, 1);
    }
  }
  const first = groups[0]?.[0];
  let current = 0;
  const previous = view.state.field(tabStops);
  const replaced = previous?.groups[previous.current];
  if (groups.length > 1 && previous && replaced?.length === 1 && contains(replaced[0]!, from, to)) {
    const remaining = mapStops(previous.groups, changes);
    current = previous.current;
    // A nested snippet returns to the remaining fields of the outer snippet.
    groups = [...remaining.slice(0, current), ...groups, ...remaining.slice(current + 1)];
  }
  view.dispatch({
    changes,
    selection: first ? { anchor: first.from, head: first.to } : { anchor: end },
    effects: groups.length > 1 ? setStops.of({ groups, current }) : undefined,
    annotations: isolateHistory.of("before"),
    scrollIntoView: true,
    userEvent: "input.math",
  });
  return true;
}

function moveStop(view: EditorView, backward: boolean): boolean {
  const stops = view.state.field(tabStops);
  if (!stops) return false;
  const current = stops.current + (backward ? -1 : 1);
  const target = stops.groups[current]?.[0];
  if (!target) return backward;
  view.dispatch({
    selection: { anchor: target.from, head: target.to },
    effects: setStops.of(!backward && current === stops.groups.length - 1 ? null : { ...stops, current }),
    scrollIntoView: true,
  });
  return true;
}

function moveTo(view: EditorView, anchor: number): boolean {
  view.dispatch({ selection: { anchor }, scrollIntoView: true });
  return true;
}

function deleteEmptyMath(view: EditorView): boolean {
  if (!canAssist(view)) return false;
  const { from, to } = view.state.selection.main;
  const { math, surrounding, protectedPosition } = mathContext(view.state, from, to);
  if (protectedPosition) return false;
  let deletion: ProtectedRange | undefined;
  if (math && math.expression.trim() === "") {
    deletion = math;
  } else if (!surrounding && from === to) {
    const line = view.state.doc.lineAt(from);
    const prefix = view.state.sliceDoc(line.from, from);
    const suffix = view.state.sliceDoc(from, line.to);
    if (/(?<![\\$])\$$/.test(prefix) && /^\$(?!\$)/.test(suffix)) {
      deletion = { from: from - 1, to: to + 1 };
    }
  }
  if (!deletion) return false;
  view.dispatch({
    changes: { from: deletion.from, to: deletion.to },
    selection: { anchor: deletion.from },
    annotations: isolateHistory.of("before"),
    userEvent: "delete.backward",
  });
  return true;
}

function tabOut(view: EditorView, math: MathRange, position: number): boolean {
  const offset = math.from + math.openDelimiter.length;
  const tokens = /(?:\\right\s*)?(?:\\r(?:brack|brace|angle|vert|Vert|floor|ceil)(?![A-Za-z])|\\urcorner(?![A-Za-z])|\\\}|[)\]}])|\\[A-Za-z]+|\\./g;
  const closing = [...math.expression.matchAll(tokens)].find(token => {
    const end = offset + token.index + token[0].length;
    return end > position && /^(?:\\r(?:ight|brack|brace|angle|vert|Vert|floor|ceil)|\\urcorner|\\\}|[)\]}])/.test(token[0]);
  });
  if (closing) return moveTo(view, offset + closing.index + closing[0].length);
  return math.expression.slice(position - offset).trim() === "" && moveTo(view, math.to);
}

function matrixAt(math: MathRange, position: number): { end: number; contentFrom: number } | undefined {
  const offset = math.from + math.openDelimiter.length;
  const environments: { name: string; contentFrom: number }[] = [];
  const tokens = /\\(begin|end)\{([A-Za-z]+\*?)\}|\\eqalign\s*(\{)|\\.|[{}]/g;
  for (const command of math.expression.matchAll(tokens)) {
    const start = offset + command.index;
    const end = start + command[0].length;
    if (command[1] === "begin" || command[3] || command[0] === "{") {
      environments.push({ name: command[2] ?? (command[3] ? "eqalign" : ""), contentFrom: end });
    } else if (command[1] === "end" || command[0] === "}") {
      const open = environments.pop();
      const name = open?.name;
      if (!open || (command[2] ? command[2] !== name : name && name !== "eqalign")) continue;
      if (!contains({ from: open.contentFrom, to: start }, position, position)) continue;
      if (name === "") continue;
      return name === "eqalign" || matrixNames.has(name?.replace(/\*$/, "") ?? "") ? { end, contentFrom: open.contentFrom } : undefined;
    }
  }
}

function matrixKey(view: EditorView, action: "cell" | "row" | "exit", context?: MathRange): boolean {
  if (!canAssist(view)) return false;
  const { from, to } = view.state.selection.main;
  if (from !== to) return false;
  const math = context ?? mathContext(view.state, from, to).math;
  if (!math || insideLiteralArgument(math, from)) return false;
  const matrix = matrixAt(math, from);
  if (!matrix) return false;
  if (action === "exit") return moveTo(view, matrix.end);
  if (action === "row" && from === matrix.contentFrom) return false;
  let insert = " & ";
  if (action === "row") {
    const line = view.state.doc.lineAt(from);
    const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
    insert = math.display ? " \\\\\n" + indent : " \\\\ ";
  }
  view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: "input.math" });
  return true;
}

function mathTab(view: EditorView, backward: boolean): boolean {
  if (!canAssist(view)) return false;
  const { from, to } = view.state.selection.main;
  const { math, protectedPosition } = mathContext(view.state, from, to);
  if (protectedPosition) return false;
  if (!backward && from === to) {
    const line = view.state.doc.lineAt(from);
    const start = math ? Math.max(line.from, math.from + math.openDelimiter.length) : line.from;
    const before = view.state.sliceDoc(start, from);
    if (!math && /(?<![\p{Script=Latin}\p{N}_\\])mk$/u.test(before) &&
        !/^[\p{Script=Latin}\p{N}_]/u.test(view.state.sliceDoc(to, line.to))) {
      return expand(view, from - 2, to, "$$0{ }$");
    }
    if (math && !insideLiteralArgument(math, from)) {
      const snippet = matchSnippet(before, math.display, false);
      if (snippet) {
        const close = /lr([([{])$/.exec(before)?.[1];
        const paired = close && closingBrackets[close] === view.state.sliceDoc(to, to + 1);
        const indent = /^\s*/.exec(line.text)?.[0] ?? "";
        return expand(view, from - snippet.length, to + (paired ? 1 : 0),
          snippet.template.replaceAll("\n", "\n" + indent), math);
      }
    }
    if (!math && /(?<![\p{L}\p{N}_\\])dm$/u.test(before) && view.state.sliceDoc(to, line.to).trim() === "") {
      const prefix = before.slice(0, -2);
      const indent = /^[ \t]*/.exec(prefix)?.[0] ?? "";
      const newLine = prefix.trim() ? "\n" + indent : "";
      return expand(view, from - 2, line.to, newLine + "$$\n" + indent + "$0\n" + indent + "$$");
    }
  }
  if (moveStop(view, backward)) return true;
  if (!math || from !== to || insideLiteralArgument(math, from)) return false;
  return backward ? tabOut(view, math, from) : matrixKey(view, "cell", math);
}

function mathInput(view: EditorView, from: number, to: number, text: string): boolean {
  if (text.length !== 1 || !canAssist(view)) return false;
  if (from !== to && !visualSnippets[text]) return false;
  const line = view.state.doc.lineAt(from);
  const before = view.state.sliceDoc(line.from, from);
  const closing = text === ")" || text === "]" || text === "}";
  if (from === to && !closing && !matchSnippet(before + text, false, true)) return false;
  const { math, protectedPosition } = mathContext(view.state, from, to);
  if (protectedPosition || !math) return false;
  if (insideLiteralArgument(math, from)) return false;
  if (from !== to) return expand(view, from, to, visualSnippets[text]!, math);

  const start = Math.max(line.from, math.from + math.openDelimiter.length);
  const snippet = matchSnippet(view.state.sliceDoc(start, from) + text, math.display, true);
  if (snippet) return expand(view, from + 1 - snippet.length, to, snippet.template, math);
  return closeSizedBracket(view, from, text, math);
}

export const mathInputAssistance = [
  tabStops,
  mirrorTabStop,
  Prec.highest(keymap.of([
    { key: "Tab", run: view => mathTab(view, false) },
    { key: "Shift-Tab", run: view => mathTab(view, true) },
    { key: "Enter", run: view => matrixKey(view, "row") },
    { key: "Shift-Enter", run: view => matrixKey(view, "exit") },
    { key: "Backspace", run: deleteEmptyMath },
  ])),
  Prec.high(EditorView.inputHandler.of(mathInput)),
];
