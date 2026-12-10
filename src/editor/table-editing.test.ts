// @vitest-environment jsdom
import { defaultKeymap, history, undo, redo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownDecorations } from "./decorations";
import { markdownInputAssistance } from "./input-assistance";
import { tableEditing, runTableAction, selectTableCells, selectedTableText, pasteTable } from "./table-editing";
import { findTable } from "./tables";

const views: EditorView[] = [];
if (!window.Range.prototype.getClientRects) {
  Object.defineProperty(window.Range.prototype, "getClientRects", { configurable: true, value: () => [] });
}
const source = "| 項目 | 値 |\n| --- | --- |\n| 名前 | 2 |\n| 別名 | 10 |";
function create(sourceText = source, position = sourceText.indexOf("項目"), readOnly = false): EditorView {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc: sourceText, selection: { anchor: position }, extensions: [
    markdown({ base: markdownLanguage, extensions: [GFM] }), history(),
    tableEditing({ onInsertTable: vi.fn() }), markdownInputAssistance(), markdownDecorations, keymap.of(defaultKeymap),
    EditorState.readOnly.of(readOnly),
  ] }) });
  views.push(view);
  return view;
}
function press(view: EditorView, key: string, shiftKey = false): boolean {
  return runScopeHandlers(view, new KeyboardEvent("keydown", { key, shiftKey }), "editor");
}
afterEach(() => { views.splice(0).forEach(view => view.destroy()); vi.useRealTimers(); document.body.replaceChildren(); });

describe("表の編集", () => {
  it("表の直下でリストを入力してもセル装飾と原文を維持する", () => {
    const view = create(source + "\n", source.length + 1);
    for (const text of ["-", " ", "項目"]) {
      const position = view.state.selection.main.head;
      view.dispatch({ changes: { from: position, insert: text }, selection: { anchor: position + text.length }, userEvent: "input.type" });
      expect(view.dom.querySelectorAll(".mqm-table-cell")).toHaveLength(6);
      expect(view.dom.querySelector(".mqm-table-row .mqm-heading-content")).toBeNull();
      expect(view.dom.querySelectorAll(".mqm-table-row")).toHaveLength(3);
    }
    expect(view.state.doc.toString()).toBe(source + "\n- 項目");
    expect(view.dom.querySelectorAll(".mqm-list-line")).toHaveLength(1);
  });

  it("最下行の下矢印は空行のない末尾から抜け、Undoで戻せる", () => {
    const view = create(source, source.indexOf("別名"));
    expect(press(view, "ArrowDown")).toBe(true);
    expect(view.state.doc.toString()).toBe(source + "\n\n");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(findTable(view.state, view.state.selection.main.head)).toBeNull();
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("最下行のEnterは同じ列に入れる新しい行を挿入し、Undoで戻せる", () => {
    const view = create(source + "\n\n後文", source.indexOf("10") + 1);
    expect(press(view, "Enter")).toBe(true);
    const table = findTable(view.state, 0)!;
    expect(view.state.doc.toString()).toBe(source + "\n|  |  |\n\n後文");
    expect(view.state.selection.main.head).toBe(table.rows[3]!.cells[1]!.from);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source + "\n\n後文");
  });

  it("表直前の空行を選んで入力しても表との間に空行が残る", () => {
    const view = create("前文\n\n" + source, "前文\n".length);
    const position = view.state.selection.main.head;
    view.dispatch({ changes: { from: position, insert: "追記" }, selection: { anchor: position + 2 }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("前文\n追記\n\n" + source);
    expect(view.state.selection.main.head).toBe(position + 2);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("前文\n\n" + source);
  });

  it.each(["\n\n本文", "\n本文", "\n\n| 次 |\n| --- |"])("最下行から抜けても後続の本文を保持する: %s", suffix => {
    const view = create(source + suffix, source.indexOf("10"));
    press(view, "ArrowDown");
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("");
    expect(view.state.doc.toString()).toBe(source + (suffix.startsWith("\n\n") ? suffix : "\n" + suffix));
  });

  it("下矢印は区切り線を飛ばして同じ列へ移動する", () => {
    const view = create(source, source.indexOf("値"));
    press(view, "ArrowDown");
    expect(view.state.selection.main.head).toBe(source.indexOf("2"));
    expect(view.state.doc.toString()).toBe(source);
  });

  it.each([
    ["ArrowRight", "値", 1, "名前", 0],
    ["ArrowLeft", "別名", 0, "2", 1],
    ["ArrowUp", "2", 0, "値", 0],
    ["ArrowRight", "項目", 2, "値", 0],
    ["ArrowLeft", "値", 0, "項目", 2],
  ] as const)("%sで%sからセル境界を1回で越える", (key, start, offset, target, targetOffset) => {
    const view = create(source, source.indexOf(start) + offset);
    expect(press(view, key)).toBe(true);
    expect(view.state.selection.main.head).toBe(source.indexOf(target) + targetOffset);
    expect(view.state.selection.main.assoc).toBe(targetOffset === 0 ? 1 : -1);
    expect(view.state.doc.toString()).toBe(source);
  });

  it.each([["ArrowLeft", "項目", 0], ["ArrowUp", "値", 0], ["ArrowRight", "10", 2]] as const)(
    "%sで表の端から表外へ1回で移動する", (key, start, offset) => {
      const text = "\n" + source + "\n";
      const view = create(text, text.indexOf(start) + offset);
      expect(press(view, key)).toBe(true);
      expect(view.state.selection.main.head).toBe(key === "ArrowRight" ? text.length : 0);
      expect(view.state.doc.toString()).toBe(text);
    },
  );

  it.each([
    ["ArrowRight", "前文".length, "項目", 0, "| X項目 |"],
    ["ArrowLeft", ("前文\n" + source + "\n").length, "10", 2, "| 10X |"],
  ] as const)("表の外から%sで最寄りの端のセルに入り、そのまま入力できる", (key, position, word, offset, expected) => {
    const text = "前文\n" + source + "\n後文";
    const view = create(text, position);
    expect(press(view, key)).toBe(true);
    const head = view.state.selection.main.head;
    expect(head).toBe(text.indexOf(word) + offset);
    view.dispatch({ changes: { from: head, insert: "X" }, selection: { anchor: head + 1 }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toContain(expected);
    expect(findTable(view.state, "前文\n".length)?.columns).toBe(2);
  });

  it("セル末尾に入力するとキャレットは入力した文字の側に留まる", () => {
    const position = source.indexOf("項目") + "項目".length;
    const view = create(source, position);
    view.dispatch({ changes: { from: position, insert: "X" }, selection: { anchor: position + 1 }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe(source.replace("項目", "項目X"));
    expect(view.state.selection.main.head).toBe(position + 1);
    expect(view.state.selection.main.assoc).toBe(-1);
  });

  it.each(["項目", "名前", "別名"])("%sの先頭でBackspaceしても構造を削除しない", text => {
    const view = create(source, source.indexOf(text));
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe(source);
  });

  it("通常のBackspaceはセル本文を削除し、空になっても表を保持する", () => {
    const view = create(source, source.indexOf("名前") + 2);
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe(source.replace("名前", "名"));
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe(source.replace("名前", ""));
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe(source.replace("名前", ""));
    expect(findTable(view.state, 0)?.rows).toHaveLength(3);
  });

  it.each(["Backspace", "Delete"])("セルをまたぐ文字選択の%sは本文だけ消去する", key => {
    const view = create();
    view.dispatch({ selection: { anchor: source.indexOf("項目"), head: source.indexOf("別名") + 2 } });
    press(view, key);
    expect(findTable(view.state, 0)?.rows.map(row => row.cells.map(cell => cell.text))).toEqual([["", ""], ["", ""], ["", "10"]]);
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("前文から表全体を含む文字選択のBackspaceは表ごと削除する", () => {
    const prefix = "前文\n\n選択\n\n";
    const text = prefix + source + "\n\n後文";
    const view = create(text, text.indexOf("項目"));
    view.dispatch({ selection: { anchor: prefix.indexOf("選択"), head: prefix.length + source.length } });
    expect(press(view, "Backspace")).toBe(true);
    expect(view.state.doc.toString()).toBe("前文\n\n\n\n後文");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(text);
  });

  it("表の最初の文字から後文まで選択したときも不可視のパイプを残さない", () => {
    const text = "前文\n\n" + source + "\n\n後文";
    const view = create(text, text.indexOf("項目"));
    view.dispatch({ selection: { anchor: text.indexOf("項目"), head: text.length } });
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("前文\n\n");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(text);
  });

  it("セル末尾のDeleteと空セルのBackspaceは区切りを保持する", () => {
    const view = create(source, source.indexOf("項目") + 2);
    press(view, "Delete");
    expect(view.state.doc.toString()).toBe(source);
    const empty = create("|  |  |\n| --- | --- |\n|  |  |", 2);
    press(empty, "Backspace");
    expect(empty.state.doc.toString()).toBe("|  |  |\n| --- | --- |\n|  |  |");
  });

  it.each(["Backspace", "Delete"])("%sでエスケープを消してもパイプを列区切りにしない", key => {
    const text = "| a\\|b | c |\n| --- | --- |";
    const view = create(text, text.indexOf("\\") + (key === "Backspace" ? 1 : 0));
    press(view, key);
    expect(view.state.doc.toString()).toBe("| ab | c |\n| --- | --- |");
    expect(findTable(view.state, 0)?.columns).toBe(2);
  });

  it("閲覧モードで最下行のEnterと下矢印を押しても原文を変更しない", () => {
    for (const key of ["Enter", "ArrowDown", "Backspace"]) {
      const view = create(source, source.indexOf("別名"), true);
      press(view, key);
      expect(view.state.doc.toString()).toBe(source);
    }
  });

  it("数式内の削除位置を維持し、数式の区切りを消しても列数を維持する", () => {
    const text = "| $a|b$ | c |\n| --- | --- |";
    const view = create(text, text.indexOf("b") + 1);
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe(text.replace("b", ""));
    expect(view.state.selection.main.head).toBe(text.indexOf("b"));
    view.dispatch({ selection: { anchor: 2 } });
    press(view, "Delete");
    expect(findTable(view.state, 0)?.columns).toBe(2);
  });

  it("Tabで区切り線を飛ばし、末尾では行を追加する。1回のUndoで戻せる", () => {
    const view = create();
    press(view, "Tab");
    expect(view.state.selection.main.head).toBe(source.indexOf("値"));
    press(view, "Tab");
    expect(view.state.selection.main.head).toBe(source.indexOf("名前"));
    expect(view.state.doc.toString()).toBe(source);
    view.dispatch({ selection: { anchor: source.indexOf("10") } });
    press(view, "Tab");
    expect(findTable(view.state, 0)?.rows).toHaveLength(4);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source);
    expect(redo(view)).toBe(true);
    expect(findTable(view.state, 0)?.rows).toHaveLength(4);
  });

  it("先頭のShift+Tabは留まり、Enterは下の同じ列へ移動する", () => {
    const view = create();
    press(view, "Tab", true);
    expect(view.state.selection.main.head).toBe(source.indexOf("項目"));
    view.dispatch({ selection: { anchor: source.indexOf("値") } });
    press(view, "Enter");
    expect(view.state.selection.main.head).toBe(source.indexOf("2"));
    press(view, "Enter");
    expect(view.state.selection.main.head).toBe(source.indexOf("10"));
  });

  it("Shift+Enterはbrを保存し、Escで本文へ抜ける", () => {
    const view = create();
    press(view, "Enter", true);
    expect(view.state.doc.toString()).toContain("| <br>項目 | 値 |");
    expect(view.dom.querySelectorAll(".mqm-table-cell br")).toHaveLength(1);
    press(view, "Escape");
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it.each([["Backspace", "b", 0], ["Delete", "a", 1]] as const)(
    "%sでセル内改行を1つ消し、Undoで改行に戻す", (key, cursor, offset) => {
      const text = "| a<br />b | c |\n| --- | --- |";
      const view = create(text, text.indexOf(cursor, cursor === "b" ? text.indexOf(">") : 0) + offset);
      expect(press(view, key)).toBe(true);
      expect(view.state.doc.toString()).toBe("| ab | c |\n| --- | --- |");
      expect(undo(view)).toBe(true);
      expect(view.dom.querySelectorAll(".mqm-table-cell br")).toHaveLength(1);
      expect(view.contentDOM.textContent).not.toContain("<br");
    },
  );

  it("左右キーでセル内改行を一度で越える", () => {
    const text = "| a<br>b | c |\n| --- | --- |";
    const view = create(text, text.indexOf("<"));
    press(view, "ArrowRight");
    expect(view.state.selection.main.head).toBe(text.indexOf(">") + 1);
    press(view, "ArrowLeft");
    expect(view.state.selection.main.head).toBe(text.indexOf("<"));
  });

  it("列移動は整列も移動し、行並べ替えは見出しを固定した自然順にする", () => {
    const view = create();
    runTableAction(view, "align-right", { row: 0, column: 1 });
    runTableAction(view, "column-left", { row: 0, column: 1 });
    expect(findTable(view.state, 0)?.alignments).toEqual(["right", "left"]);
    runTableAction(view, "sort-desc", { row: 1, column: 0 });
    expect(findTable(view.state, 0)?.rows.map(row => row.cells[0]?.text)).toEqual(["値", "10", "2"]);
  });

  it("見出しの移動・削除を禁止し、不足セルを補って追加する", () => {
    const view = create("| a | b |\n| -- | -- |\n| x | y | z |\n| q |", 2);
    expect(runTableAction(view, "row-delete", { row: 0, column: 0 })).toBe(false);
    expect(runTableAction(view, "row-before", { row: 0, column: 0 })).toBe(false);
    expect(runTableAction(view, "row-down", { row: 0, column: 0 })).toBe(false);
    runTableAction(view, "column-after", { row: 0, column: 1 });
    const table = findTable(view.state, 0)!;
    expect(table.columns).toBe(4);
    expect(table.rows.map(row => row.cells.length)).toEqual([4, 4, 4]);
    expect(table.rows[1]?.cells[3]?.text).toBe("z");
  });

  it("表全体の矩形選択をTSVコピーし、Backspaceで表ごと削除してUndoで復元する", () => {
    const view = create("| a | b |\n| --- | --- |\n| x<br>y | **z** |", 2);
    selectTableCells(view, { row: 0, column: 0 }, { row: 1, column: 1 });
    expect(selectedTableText(view.state)).toBe('a\tb\n"x\ny"\t**z**');
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("");
    undo(view);
    expect(view.state.doc.toString()).toContain("**z**");
  });

  it("貼り付けで不足行・列を追加し、パイプを安全に保存する", () => {
    const view = create();
    view.dispatch({ selection: { anchor: source.indexOf("10") } });
    expect(pasteTable(view, [["p|q", "次"], ["a\nb", "最後"]])).toBe(true);
    const table = findTable(view.state, 0)!;
    expect(table.columns).toBe(3);
    expect(table.rows[2]?.cells[1]?.text).toBe("p\\|q");
    expect(table.rows[3]?.cells[1]?.text).toBe("a<br>b");
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("表外に貼り付けると独立した表を作る", () => {
    const view = create("前後", 1);
    pasteTable(view, [["a", "b"], ["c", "d"]]);
    expect(view.state.doc.toString()).toBe("前\n\n| a | b |\n| --- | --- |\n| c | d |\n\n後");
  });

  it("閲覧モードではコピーでき、変更・行追加・貼り付けを禁止する", () => {
    const view = create(source, 2, true);
    selectTableCells(view, { row: 0, column: 0 }, { row: 0, column: 1 });
    expect(selectedTableText(view.state)).toBe("項目\t値");
    expect(runTableAction(view, "column-delete", { row: 0, column: 0 })).toBe(false);
    expect(pasteTable(view, [["x", "y"]])).toBe(false);
    press(view, "Delete");
    expect(view.state.doc.toString()).toBe(source);
  });

  it("最後の列の削除は表全体を削除する", () => {
    const view = create("| a |\n| -- |\n| b |", 2);
    runTableAction(view, "column-delete", { row: 0, column: 0 });
    expect(view.state.doc.toString()).toBe("");
    undo(view);
    expect(view.state.doc.toString()).toBe("| a |\n| -- |\n| b |");
  });

  it("Shift+クリックとShift+矢印で矩形選択し、Escは選択だけ解除する", () => {
    const view = create();
    const cell = view.dom.querySelector<HTMLElement>('[data-table-cell="1:1"]')!;
    cell.dispatchEvent(new MouseEvent("mousedown", { button: 0, shiftKey: true, bubbles: true, cancelable: true }));
    expect(selectedTableText(view.state)).toBe("項目\t値\n名前\t2");
    expect(view.dom.querySelectorAll(".mqm-table-cell-selected")).toHaveLength(4);
    press(view, "ArrowDown", true);
    expect(selectedTableText(view.state)).toContain("別名\t10");
    press(view, "Escape");
    expect(selectedTableText(view.state)).toBeNull();
    expect(view.state.doc.toString()).toBe(source);
  });

  it("右クリックしたセルを操作対象にし、境界操作を無効にする", () => {
    const view = create();
    view.dom.querySelector<HTMLElement>('[data-table-cell="0:0"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.querySelectorAll(':scope > button')).toHaveLength(4);
    expect(menu.textContent).not.toContain("行を削除");
    menu.querySelector<HTMLButtonElement>('[data-table-menu-group="row"]')!.click();
    const rowMenu = menu.querySelector<HTMLElement>('[aria-label="行の操作"]')!;
    expect([...rowMenu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "行を削除")?.disabled).toBe(true);
    menu.querySelector<HTMLButtonElement>('[data-table-menu-group="column"]')!.click();
    expect(menu.querySelector('[aria-label="行の操作"]')).toBeNull();
    [...menu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "列を右に挿入")!.click();
    expect(findTable(view.state, 0)?.columns).toBe(3);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it.each(["row", "column"])("%sメニューのアライメントは同じ列へ適用する", group => {
    const view = create();
    view.dom.querySelector<HTMLElement>('[data-table-cell="1:1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    menu.querySelector<HTMLButtonElement>(`[data-table-menu-group="${group}"]`)!.click();
    expect(menu.textContent).toContain("アライメント");
    [...menu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "中央寄せ")!.click();
    expect(findTable(view.state, 0)?.alignments).toEqual(["left", "center"]);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });

  it.each(["要素の削除", "表の削除", "中央寄せ"])("全選択メニューの%sを表全体へ適用しUndoで戻せる", label => {
    const text = "前文\n\n" + source + "\n\n後文";
    const view = create(text, text.indexOf("名前"));
    view.dom.querySelector<HTMLElement>('[data-table-cell="1:1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const menu = document.querySelector<HTMLElement>('[aria-label="表の操作"]')!;
    const button = menu.querySelector<HTMLButtonElement>('[data-table-menu-group="table"]')!;
    expect(button.textContent).toContain("全選択");
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    const submenu = menu.querySelector<HTMLElement>('[aria-label="全選択の操作"]')!;
    expect(submenu.textContent).toContain("アライメント");
    [...submenu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!.click();
    const table = findTable(view.state, text.indexOf("|"));
    if (label === "要素の削除") expect(table?.rows.map(row => row.cells.map(cell => cell.text))).toEqual([["", ""], ["", ""], ["", ""]]);
    else if (label === "表の削除") expect(view.state.doc.toString()).toBe("前文\n\n\n\n後文");
    else expect(table?.alignments).toEqual(["center", "center"]);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    undo(view);
    expect(view.state.doc.toString()).toBe(text);
  });

  it("閲覧モードの全選択メニューは選択だけ許可する", () => {
    const view = create(source, 2, true);
    view.dom.querySelector<HTMLElement>('[data-table-cell="1:1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    document.querySelector<HTMLButtonElement>('[data-table-menu-group="table"]')!.click();
    const submenu = document.querySelector<HTMLElement>('[aria-label="全選択の操作"]')!;
    const buttons = [...submenu.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.filter(button => !button.disabled).map(button => button.textContent)).toEqual(["表全体を選択"]);
    buttons.find(button => button.textContent === "表全体を選択")!.click();
    expect(selectedTableText(view.state)).toBe("項目\t値\n名前\t2\n別名\t10");
    expect(view.state.doc.toString()).toBe(source);
  });

  it("サブメニューのキーボード移動と親への復帰に対応する", () => {
    const view = create();
    view.dom.querySelector<HTMLElement>('[data-table-cell="1:1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const menu = document.querySelector<HTMLElement>('[aria-label="表の操作"]')!;
    const rowButton = menu.querySelector<HTMLButtonElement>('[data-table-menu-group="row"]')!;
    rowButton.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(rowButton.getAttribute("aria-expanded")).toBe("true");
    const child = menu.querySelector<HTMLElement>('[aria-label="行の操作"]')!;
    const first = child.querySelector<HTMLButtonElement>("button:not(:disabled)")!;
    expect(document.activeElement).toBe(first);
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(document.activeElement).not.toBe(first);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(menu.querySelector('[aria-label="行の操作"]')).toBeNull();
    expect(document.activeElement).toBe(rowButton);
    rowButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("閲覧モードではフォーカスがメニューへ移っても選択操作を維持する", async () => {
    vi.useFakeTimers();
    const view = create(source, 2, true);
    view.focus();
    view.dom.querySelector<HTMLElement>('[data-table-cell="1:1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const menu = document.querySelector<HTMLElement>('[aria-label="表の操作"]')!;
    const columnButton = menu.querySelector<HTMLButtonElement>('[data-table-menu-group="column"]')!;
    columnButton.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    columnButton.focus();
    await vi.runOnlyPendingTimersAsync();
    expect(menu.isConnected).toBe(true);
    columnButton.click();
    const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.find(button => button.textContent === "中央寄せ")?.disabled).toBe(true);
    expect(buttons.find(button => button.textContent === "列を選択")?.disabled).toBe(false);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("HTML表の貼り付けでは文字と改行だけを保存する", () => {
    const view = create();
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => type === "text/html" ? '<table><tr><td>a<br>b<script>alert(1)</script></td><td><img src=x onerror=alert(1)>安全</td></tr></table>' : "a\tb" } });
    view.contentDOM.dispatchEvent(event);
    expect(findTable(view.state, 0)?.rows[0]?.cells.map(cell => cell.text)).toEqual(["a<br>b", "安全"]);
    expect(view.dom.querySelector("script, img[src]")).toBeNull();
  });

  it("行の挿入・移動・削除、列の挿入・移動・削除をUndoで戻せる", () => {
    const view = create();
    for (const action of ["row-before", "row-after", "row-up", "row-down", "row-delete", "column-before", "column-after", "column-left", "column-right", "column-delete", "align-center", "align-left"] as const) {
      expect(runTableAction(view, action, { row: action === "row-down" ? 1 : 2, column: action === "column-right" ? 0 : 1 }), action).toBe(true);
      undo(view);
      expect(view.state.doc.toString()).toBe(source);
    }
  });

  it("並べ替えで同値の行の順序を保持する", () => {
    const view = create("| 名前 | 値 |\n| --- | --- |\n| A | 2 |\n| B | 10 |\n| C | 2 |", 2);
    runTableAction(view, "sort-asc", { row: 0, column: 1 });
    expect(findTable(view.state, 0)?.rows.slice(1).map(row => row.cells[0]?.text)).toEqual(["A", "C", "B"]);
  });

  it("矩形選択は他のエディターへ混ざらず、通常の文字選択で解除される", () => {
    const first = create();
    const second = create();
    selectTableCells(first, { row: 0, column: 0 }, { row: 1, column: 1 });
    expect(selectedTableText(second.state)).toBeNull();
    first.dispatch({ selection: { anchor: 2, head: 4 } });
    expect(selectedTableText(first.state)).toBeNull();
  });

  it("手入力のパイプは補助するが、既にエスケープしたパイプは重ねない", () => {
    for (const prefix of ["名前", "名前\\"]) {
      const text = `| ${prefix} |\n| --- |`;
      const view = create(text, 2 + prefix.length);
      const selection = view.state.selection.main;
      const handled = view.state.facet(EditorView.inputHandler).some(handler => handler(view, selection.from, selection.to, "|", () => view.state.update({ changes: { from: selection.from, insert: "|" } })));
      if (!handled) view.dispatch({ changes: { from: selection.from, insert: "|" } });
      expect(findTable(view.state, 0)?.columns).toBe(1);
      expect(findTable(view.state, 0)?.rows[0]?.cells[0]?.text).toBe("名前\\|");
    }
  });
});
