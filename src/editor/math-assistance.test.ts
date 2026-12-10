// @vitest-environment jsdom

import { undo } from "@codemirror/commands";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditor } from "./editor";
import { renderMath } from "./math";

const views: EditorView[] = [];

function open(source: string, anchor = source.length, head = anchor): EditorView {
  const view = createEditor(document.body, {
    onDocumentChanged: vi.fn(), onCountsChanged: vi.fn(), onOutlineChanged: vi.fn(),
    onCursorChanged: vi.fn(), onControlClick: vi.fn(), onCopyText: vi.fn(),
  });
  view.dispatch({ changes: { from: 0, insert: source }, selection: { anchor, head } });
  views.push(view);
  return view;
}

function press(view: EditorView, key: string, shiftKey = false): boolean {
  return runScopeHandlers(view, new KeyboardEvent("keydown", { key, shiftKey }), "editor");
}

function type(view: EditorView, text: string): void {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update({
    changes: { from, to, insert: text },
    selection: { anchor: from + text.length },
    userEvent: "input.type",
  });
  if (!view.state.facet(EditorView.inputHandler).some(handler => handler(view, from, to, text, insert))) {
    view.dispatch(insert());
  }
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe("数式入力支援", () => {
  it("文中のmkをTabで展開し、数式スニペットの入力欄を移動する", () => {
    const view = open("式mを示す", 2);
    type(view, "k");
    expect(view.state.doc.toString()).toBe("式mkを示す");
    expect(press(view, "Tab")).toBe(true);
    expect(view.state.doc.toString()).toBe("式$ $を示す");
    expect(view.state.selection.main.from).toBe(2);
    type(view, "/");
    type(view, "/");
    expect(press(view, "Tab")).toBe(true);
    expect(view.state.doc.toString()).toBe("式$\\frac{}{}$を示す");
    type(view, "a");
    press(view, "Tab");
    type(view, "b");
    press(view, "Tab");
    expect(view.state.doc.toString()).toBe("式$\\frac{a}{b}$を示す");
    expect(view.state.selection.main.head).toBe(13);
    press(view, "Tab", true);
    expect(view.state.selection.main.head).toBe(14);
  });

  it.each(["wordmk", "`mk`", "[例](https://example.test/mk)"])("識別子・コード・URLの%sをインライン数式にしない", source => {
    const view = open(source, source.indexOf("mk") + 2);
    press(view, "Tab");
    expect(view.state.doc.toString()).toContain("mk");
    expect(view.state.doc.toString()).not.toContain("$");
  });

  it.each([["rm", "mathrm"], ["bf", "mathbf"], ["cal", "mathcal"]])(
    "数式内の%sはTabで%sへ展開し、波括弧内に入力できる", (trigger, command) => {
      const prefix = trigger.slice(0, -1);
      const view = open(`$${prefix}$`, prefix.length + 1);
      type(view, trigger.slice(-1));
      expect(view.state.doc.toString()).toBe(`$${trigger}$`);
      expect(press(view, "Tab")).toBe(true);
      expect(view.state.doc.toString()).toBe(`$\\${command}{}$`);
      type(view, "A");
      expect(view.state.doc.toString()).toBe(`$\\${command}{A}$`);
      expect(press(view, "Tab")).toBe(true);
      expect(view.state.selection.main.head).toBe(view.state.doc.length - 1);
    },
  );

  it.each([
    ["$@a$", 3, "$\\alpha$"],
    ["\\(x34\\)", 5, "\\(x_{34}\\)"],
    ["$xhat$", 5, "$\\hat{x}$"],
    ["$sqrt + sq$", 10, "$sqrt + \\sqrt{}$"],
    ["$\\xii$", 5, "$x_{i}$"],
    ["$$\npmat\n$$", 7, "$$\n\\begin{pmatrix}\n\n\\end{pmatrix}\n$$"],
  ] as const)("数式 %s の略語を展開し、一度のUndoで元に戻す", (source, cursor, expanded) => {
    const view = open(source, cursor);
    expect(press(view, "Tab")).toBe(true);
    expect(view.state.doc.toString()).toBe(expanded);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("環境名の入力を開始と終了に反映し、Tabで本体へ進む", () => {
    const view = open("$$\nbeg\n$$", 6);
    press(view, "Tab");
    type(view, "matrix");
    press(view, "Tab");
    type(view, "a=b");
    expect(view.state.doc.toString()).toBe("$$\n\\begin{matrix}\na=b\n\\end{matrix}\n$$");
  });

  it("分子に平方根を展開しても、分母の入力欄へ進める", () => {
    const view = open("$//$", 3);
    press(view, "Tab");
    type(view, "sq");
    press(view, "Tab");
    type(view, "a");
    press(view, "Tab");
    press(view, "Tab");
    type(view, "b");
    expect(view.state.doc.toString()).toBe("$\\frac{\\sqrt{a}}{b}$");
  });

  it("Taylor展開の同じ変数を更新し、Shift+Tabで前の欄に戻る", () => {
    const view = open("$tay$", 4);
    type(view, "l");
    type(view, "g");
    press(view, "Tab");
    type(view, "z");
    press(view, "Tab", true);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("g");
    expect(view.state.doc.toString()).toContain("g(z + h) = g(z) + g'(z)h");
  });

  it("行末のdmを独立数式に展開し、選択式をルートで囲める", () => {
    const view = open("例 dm");
    press(view, "Tab");
    type(view, "x+1");
    const from = view.state.doc.toString().indexOf("x+1");
    view.dispatch({ selection: { anchor: from, head: from + 3 } });
    type(view, "S");
    expect(view.state.doc.toString()).toBe("例 \n$$\n\\sqrt{x+1}\n$$");
  });

  it("選択した数式にKで値付き取り消し線を付け、入力した値を描画できる", () => {
    const view = open("$x$", 1, 2);
    type(view, "K");
    type(view, "0");
    expect(view.state.doc.toString()).toBe("$\\cancelto{0}{x}$");
    const rendered = document.createElement("div");
    rendered.innerHTML = renderMath(view.state.sliceDoc(1, view.state.doc.length - 1), false);
    expect(rendered.querySelector('menclose[notation="updiagonalstrike"] mi')?.textContent).toBe("x");
    expect(rendered.querySelector("mover mn")?.textContent).toBe("0");
  });

  it.each(["`$@a$`", "~~~tex\n$@a$\n~~~", "[link](https://example.test/$@a$)"])(
    "コードやリンク先の略語を展開しない（%s）", source => {
      const view = open(source, source.indexOf("@a") + 2);
      press(view, "Tab");
      expect(view.state.doc.toString()).toContain("@a");
      expect(view.state.doc.toString()).not.toContain("\\alpha");
    },
  );

  it("行列の列と行を入力し、Shift+Enterで閉じコマンドの後へ移動する", () => {
    const view = open("$$\npmat\n$$", 7);
    press(view, "Tab");
    type(view, "a");
    press(view, "Tab");
    type(view, "b");
    press(view, "Enter");
    type(view, "c & d");
    press(view, "Enter", true);
    expect(view.state.doc.toString()).toBe("$$\n\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}\n$$");
    expect(view.state.selection.main.head).toBe(view.state.doc.length - 3);
  });

  it("大きい式を囲む括弧を拡大し、Shift+Tabで次の閉じ括弧の後へ進む", () => {
    const source = "$a + (\\frac{1}{2}) + b$";
    const view = open(source, source.indexOf(")"));
    type(view, ")");
    expect(view.state.doc.toString()).toBe("$a + \\left( \\frac{1}{2} \\right) + b$");

    const start = view.state.doc.toString().indexOf("\\left(") + "\\left(".length;
    view.dispatch({ selection: { anchor: start } });
    press(view, "Tab", true);
    expect(view.state.sliceDoc(view.state.selection.main.head - 1, view.state.selection.main.head)).toBe("}");
    press(view, "Tab", true);
    press(view, "Tab", true);
    expect(view.state.sliceDoc(view.state.selection.main.head - ")".length, view.state.selection.main.head)).toBe(")");
  });

  it("自動展開はLaTeXコマンドと化学式の中身を保持する", () => {
    const view = open("$\\su + ce$", 4);
    type(view, "p");
    expect(view.state.doc.toString()).toBe("$\\sup + ce$");
    view.dispatch({ selection: { anchor: view.state.doc.length - 1 } });
    type(view, "e");
    type(view, "H2O");
    expect(view.state.doc.toString()).toBe("$\\sup + \\ce{H2O}$");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(view.dom.querySelector(".katex")).not.toBeNull();
  });

  it("入力中のKaTeXコマンドを途中で分割しない", () => {
    const view = open("$ $", 1, 2);
    for (const character of "\\pitchfork") type(view, character);
    expect(view.state.doc.toString()).toBe("$\\pitchfork$");
  });

  it.each([["$ $", 1], ["$$", 1], ["$$\n\n$$", 3], ["\\(\\)", 2]] as const)(
    "空の数式 %s を区切りごと削除し、Undoで復元できる", (source, cursor) => {
      const view = open(source, cursor);
      expect(press(view, "Backspace")).toBe(true);
      expect(view.state.doc.toString()).toBe("");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(source);
    },
  );

  it("編集対象の数式だけで区切りと入れ子の括弧を示し、隣接する対を強調する", () => {
    const view = open("先頭 $\\left[ (x) \\right]$ 末尾", 14);
    const highlighted = () => [...view.dom.querySelectorAll(".mqm-math-bracket-active")].map(node => node.textContent);
    expect(highlighted()).toEqual(["(", ")"]);
    expect(view.dom.querySelectorAll(".mqm-math-delimiter")).toHaveLength(2);
    expect(view.dom.querySelectorAll(".mqm-math-bracket-depth-0")).toHaveLength(2);
    expect(view.dom.querySelectorAll(".mqm-math-bracket-depth-1")).toHaveLength(2);
    expect(view.state.doc.toString()).toBe("先頭 $\\left[ (x) \\right]$ 末尾");
    view.dispatch({ selection: { anchor: 0 } });
    expect(highlighted()).toEqual([]);
  });
});
