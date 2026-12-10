// @vitest-environment jsdom
import { undo } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownQuickMemoApplication } from "./app";
import { backend } from "./bridge/tauri";
import { mathSnippetReference } from "./editor/math-snippets";
import { readFileSync } from "node:fs";

const dialogs = vi.hoisted(() => ({ ask: vi.fn(), message: vi.fn(), save: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialogs);
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({}) }));
interface TestTab { id: string; editor: EditorView; timer: number | undefined }
interface Harness {
  activeTab: TestTab; tabs: TestTab[];
  setDocument(content: string, path: string | null): void;
  saveDocument(saveAs: boolean, tab?: TestTab): Promise<boolean>;
  createTab(): TestTab; selectTab(tab: TestTab): void;
}
const applications: Harness[] = [];
function setup(content = "", path: string | null = null) {
  const root = document.createElement("div");
  document.body.append(root);
  const app = new MarkdownQuickMemoApplication(root) as unknown as Harness;
  applications.push(app);
  app.setDocument(content, path);
  const button = (action: string) => root.querySelector<HTMLButtonElement>(`button[data-action='${action}']`)!;
  return { app, root, button, view: app.activeTab.editor };
}
function key(target: HTMLElement, value: string, ctrlKey = false, shiftKey = false) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: value, ctrlKey, shiftKey, bubbles: true, cancelable: true }));
}
if (!window.Range.prototype.getClientRects) Object.defineProperty(window.Range.prototype, "getClientRects", { value: () => [] });
afterEach(() => {
  for (const app of applications.splice(0)) for (const tab of app.tabs) {
    window.clearTimeout(tab.timer);
    tab.editor.destroy();
  }
  document.body.replaceChildren();
  window.localStorage.removeItem("markdown-quick-memo:theme");
  delete document.documentElement.dataset.theme;
  vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks();
});

describe("UI/UX改善", () => {
  it("エディターのキャレットの色はライトテーマで黒、ダークテーマで白になる", () => {
    const styles = readFileSync("src/styles.css", "utf8");
    const cursorRule = styles.match(/\.cm-editor \.cm-cursor\s*\{([^}]*)\}/)?.[1];
    expect(cursorRule).toContain("border-left-color: light-dark(black, white)");
  });

  it("上部操作は説明付きのアイコンのみで、最大化は重なる四角形を使う", () => {
    const { root, button } = setup("本文", "C:\\memo.md");
    for (const action of ["toggle-tabs", "toggle-outline", "preview", "more"]) {
      expect(button(action).textContent).toBe("");
      expect(button(action).querySelector("svg")).not.toBeNull();
      expect(button(action).getAttribute("aria-label")).toBeTruthy();
    }
    expect(root.querySelector("#save-status svg")).not.toBeNull();
    expect(root.querySelector("#save-status .visually-hidden")?.textContent).toBe("保存済み");
    expect(button("window-maximize").querySelector("rect")).not.toBeNull();
    expect(button("window-maximize").querySelector("path")).not.toBeNull();
    const styles = readFileSync("src/styles.css", "utf8");
    expect(styles).toContain(".tabs-panel h2,\n.outline-panel h2");
    expect(styles).toContain("--icon-hover: #e5e5e5;");
  });

  it.each(["tabs", "outline"] as const)("%sの境界ドラッグは独立した幅・上下限・終了を守る", (panel) => {
    const { root } = setup("# 見出し\n本文");
    const workspace = root.querySelector<HTMLElement>("#workspace")!;
    const handle = root.querySelector<HTMLElement>(`#${panel} .panel-resize-handle`)!;
    const capture = vi.fn();
    Object.assign(handle, { setPointerCapture: capture, hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    const pointer = (type: string, clientX: number, pointerId = 1, button = 0) => {
      const event = new MouseEvent(type, { clientX, button, bubbles: true, cancelable: true });
      Object.defineProperty(event, "pointerId", { value: pointerId });
      handle.dispatchEvent(event);
    };
    const direction = panel === "tabs" ? 1 : -1;
    pointer("pointerdown", 500, 1, 2);
    expect(capture).not.toHaveBeenCalled();
    pointer("pointerdown", 500);
    pointer("pointermove", 500 + direction * 73, 2);
    expect(workspace.style.getPropertyValue(`--${panel}-width`)).toBe("240px");
    pointer("pointermove", 500 + direction * 73);
    expect(workspace.style.getPropertyValue(`--${panel}-width`)).toBe("313px");
    expect(workspace.style.getPropertyValue(`--${panel === "tabs" ? "outline" : "tabs"}-width`)).toBe("240px");
    pointer("pointermove", 500 + direction * 1000);
    expect(workspace.style.getPropertyValue(`--${panel}-width`)).toBe("480px");
    pointer("pointermove", 500 - direction * 1000);
    expect(workspace.style.getPropertyValue(`--${panel}-width`)).toBe("240px");
    pointer("pointerup", 500);
    pointer("pointermove", 500 + direction * 100);
    expect(workspace.style.getPropertyValue(`--${panel}-width`)).toBe("240px");
    for (const end of ["pointercancel", "lostpointercapture", "blur"]) {
      pointer("pointerdown", 500);
      if (end === "blur") window.dispatchEvent(new Event("blur"));
      else pointer(end, 500);
      pointer("pointermove", 500 + direction * 100);
      expect(workspace.style.getPropertyValue(`--${panel}-width`)).toBe("240px");
      expect(workspace.classList.contains("panel-resizing")).toBe(false);
    }
  });
  it("ワークスペース・目次・空文書の補足文を省き、空文書の案内は原文に含めない", () => {
    const { root, view, button } = setup();
    button("toggle-outline").click();
    expect(root.querySelector("#outline-list")?.textContent).toBe("");
    expect(root.querySelector("#files")?.textContent).not.toContain("フォルダを開くと Markdown ファイルを表示します。");
    expect(root.querySelector("#empty-hint")?.textContent).toBe("ここから書き始める");
    expect(root.querySelector("#save-status")?.textContent).toContain("初回保存");
    expect(root.querySelector<HTMLElement>("#empty-hint")?.hidden).toBe(false);
    view.dispatch({ changes: { from: 0, insert: "メモ" }, userEvent: "input" });
    expect(root.querySelector<HTMLElement>("#empty-hint")?.hidden).toBe(true);
    expect(view.state.doc.toString()).toBe("メモ");
    undo(view);
    expect(view.state.doc.toString()).toBe("");
    expect(root.querySelector<HTMLElement>("#empty-hint")?.hidden).toBe(false);
  });

  it("古い保存完了で保存済みへ戻さず、最新の保存成功を表示する", async () => {
    const { app, root, view } = setup("初期", "C:\\memo.md");
    let complete!: (result: { path: string; revision: number }) => void;
    vi.spyOn(backend, "saveDocument").mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
      .mockResolvedValueOnce({ path: "C:\\memo.md", revision: 2 });
    view.dispatch({ changes: { from: 2, insert: "1" } });
    expect(root.querySelector("#save-status")?.textContent).toBe("未保存");
    const pending = app.saveDocument(false);
    expect(root.querySelector("#save-status")?.textContent).toBe("保存中");
    view.dispatch({ changes: { from: 3, insert: "2" } });
    complete({ path: "C:\\memo.md", revision: 1 });
    expect(await pending).toBe(false);
    expect(root.querySelector("#save-status")?.textContent).toBe("未保存");
    expect(await app.saveDocument(false)).toBe(true);
    expect(root.querySelector("#save-status")?.textContent).toBe("保存済み");
  });

  it("失敗原因と再試行は入力・文字数更新・タブ切替で失われない", async () => {
    const { app, root, view, button } = setup("初期", "C:\\memo.md");
    const save = vi.spyOn(backend, "saveDocument").mockRejectedValueOnce(new Error("ディスクがいっぱいです"))
      .mockResolvedValueOnce({ path: "C:\\memo.md", revision: 2 });
    view.dispatch({ changes: { from: 2, insert: "1" } });
    await app.saveDocument(false);
    expect(root.querySelector("#save-status")?.textContent).toBe("保存失敗");
    const notifiedError = root.querySelector("#save-error-message")!.firstChild;
    view.dispatch({ changes: { from: 3, insert: "2" } });
    view.dispatch({ selection: { anchor: 0 } });
    expect(root.querySelector("#save-error")?.textContent).toContain("ディスクがいっぱいです");
    expect(root.querySelector("#save-error-message")!.firstChild).toBe(notifiedError);
    const failed = app.activeTab;
    app.createTab();
    expect(root.querySelector<HTMLElement>("#save-error")?.hidden).toBe(true);
    app.selectTab(failed);
    expect(root.querySelector("#save-status")?.textContent).toBe("保存失敗");
    button("retry-save").click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(root.querySelector("#save-status")?.textContent).toBe("保存済み"));
    expect(root.querySelector<HTMLElement>("#save-error")?.hidden).toBe(true);
  });

  it("別タブの保存完了が現在の文書の保存表示を変えない", async () => {
    const { app, root } = setup("本文", "C:\\memo.md");
    let complete!: (result: { path: string; revision: number }) => void;
    vi.spyOn(backend, "saveDocument").mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const saving = app.saveDocument(false);
    app.createTab();
    complete({ path: "C:\\memo.md", revision: 0 });
    await saving;
    expect(root.querySelector("#save-status")?.textContent).toContain("初回保存");
  });

  it.each(["tabs", "outline"])("%sをクリックで開閉でき、閉じると本文へ戻る", (panel) => {
    const { root, button, view } = setup("# 見出し\n本文");
    const toggle = button(`toggle-${panel}`);
    expect(toggle).not.toBeNull();
    if (toggle.getAttribute("aria-expanded") === "true") toggle.click();
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(root.querySelector(`#${panel}`)?.hasAttribute("inert")).toBe(false);
    root.querySelector<HTMLButtonElement>(`#${panel} button`)!.focus();
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector(`#${panel}`)?.hasAttribute("inert")).toBe(true);
    expect(view.hasFocus).toBe(true);
    key(view.contentDOM, panel === "tabs" ? "k" : "l", true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("三点メニューでショートカット・数式入力補助を開ける", () => {
    const { root, button } = setup("本文");
    button("more").click();
    expect(Array.from(root.querySelectorAll("#command-menu button span"), label => label.textContent))
      .toEqual(["ショートカット", "数式入力補助", "設定", "完全に終了"]);
    expect(document.activeElement).toBe(button("shortcuts"));
    key(button("shortcuts"), "ArrowDown");
    expect(document.activeElement).toBe(button("math-help"));
    button("shortcuts").click();
    expect(root.querySelector<HTMLElement>("#command-menu")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("#shortcut-list")?.hidden).toBe(false);
    expect(root.querySelector("#shortcut-list .shortcut-row button")).toBeNull();
    root.querySelector<HTMLButtonElement>("#shortcut-list [data-action='commands']")!.click();
    expect(root.querySelector<HTMLElement>("#command-menu")?.hidden).toBe(false);
    key(document.activeElement as HTMLElement, "Escape");
    expect(root.querySelector<HTMLElement>("#more-menu")?.hidden).toBe(true);
    expect(document.activeElement).toBe(button("more"));
  });

  it("数式入力補助を専用ダイアログで開き、展開の種類を横断して検索できる", () => {
    const { root, button } = setup();
    const guide = root.querySelector<HTMLDialogElement>("dialog#math-guide");
    expect(guide).not.toBeNull();
    Object.assign(guide!, { showModal: () => { guide!.open = true; } });
    button("more").click();
    button("math-help").click();
    expect(guide!.open).toBe(true);
    expect(root.querySelector<HTMLElement>("#more-menu")?.hidden).toBe(true);
    const search = guide!.querySelector<HTMLInputElement>("#math-guide-search")!;
    expect(document.activeElement).toBe(search);
    const visibleRows = () => Array.from(guide!.querySelectorAll("tbody tr:not([hidden])"), row => row.textContent);
    const count = visibleRows().length;
    expect(count).toBe(mathSnippetReference().length);
    for (const [query, expansion] of [
      ["mk", "インライン数式"], ["dm", "独立数式"], ["@z", "\\zeta"],
      ["//", "\\frac{}{}"], ["bmat", "\\begin{bmatrix}"], ["iden9", "9 × 9"],
      ["\\ce", "cee"], ["x34", "x_{34}"], ["\\cancelto", "選択中"],
    ] as const) {
      search.value = query;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      const results = visibleRows();
      expect(results.length).toBeLessThan(count);
      expect(results.some(row => row?.includes(expansion))).toBe(true);
    }
    search.value = "存在しない略語";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(visibleRows()).toHaveLength(0);
    expect(guide!.querySelector("[role='status']")?.textContent).toBe("該当する略語はありません。");
  });

  it("ショートカットの編集操作をUndoでき、閲覧モードを読み上げ用ラベルで伝える", () => {
    const { root, view, button } = setup("本文");
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    key(view.contentDOM, "b", true);
    expect(view.state.doc.toString()).toBe("**本文**");
    undo(view);
    expect(view.state.doc.toString()).toBe("本文");
    button("preview").click();
    expect(button("preview").getAttribute("aria-pressed")).toBe("true");
    expect(button("preview").getAttribute("aria-label")).toBe("編集モードに切り替える");
    key(view.contentDOM, "b", true);
    expect(view.state.doc.toString()).toBe("本文");
    expect(root.querySelector("#navigation-status")?.textContent).toBe("");
  });

  it("Ctrl+Shift+Pから操作名やショートカットで絞り込み、キーとクリックで実行できる", () => {
    const { root, view } = setup("本文");
    const palette = root.querySelector<HTMLDialogElement>("#command-palette")!;
    expect(palette).not.toBeNull();
    Object.assign(palette, {
      showModal: () => { palette.open = true; },
      close: () => { palette.open = false; },
    });
    const query = palette.querySelector<HTMLInputElement>("#command-query")!;
    const options = () => Array.from(palette.querySelectorAll<HTMLElement>("[role='option']"));
    const search = (value: string) => {
      query.value = value;
      query.dispatchEvent(new Event("input", { bubbles: true }));
    };
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    key(view.contentDOM, "P", true, true);
    expect(palette.open).toBe(true);
    const dismiss = palette.querySelector("button[aria-label='閉じる']");
    expect(dismiss?.querySelector("svg")).not.toBeNull();
    expect(dismiss?.textContent?.trim()).toBe("");
    expect(document.activeElement).toBe(query);
    search("保存");
    expect(options().length).toBeGreaterThan(1);
    key(query, "ArrowDown");
    expect(query.getAttribute("aria-activedescendant")).toBe(options()[1]!.id);
    search("Ｃｔｒｌ＋Ｂ");
    expect(options()).toHaveLength(1);
    query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    expect(palette.open).toBe(true);
    key(query, "Enter");
    expect(palette.open).toBe(false);
    expect(view.state.doc.toString()).toBe("**本文**");

    key(view.contentDOM, "P", true, true);
    search("閲覧モード");
    options()[0]!.click();
    expect(view.state.readOnly).toBe(true);
    key(view.contentDOM, "P", true, true);
    search("太字");
    expect(options()).toHaveLength(0);
    expect(palette.querySelector("#command-empty")?.textContent).toBe("該当する操作はありません。");
    key(query, "Escape");
    expect(palette.open).toBe(false);
  });

  it("設定でホットキーを変更でき、選んだテーマをすぐ適用して記憶する", async () => {
    const status = { shortcut: "Ctrl+Alt+M", registered: true, lastTriggeredAtMs: null, error: null };
    vi.spyOn(backend, "hotkeyStatus").mockResolvedValue(status);
    const updateHotkey = vi.spyOn(backend, "updateHotkey").mockResolvedValue({ ...status, shortcut: "Ctrl+Alt+J" });
    const { root, button } = setup();
    const dialog = root.querySelector<HTMLDialogElement>("#settings-dialog")!;
    Object.assign(dialog, { showModal: () => { dialog.open = true; } });
    button("more").click();
    button("settings").click();
    await vi.waitFor(() => expect(dialog.open).toBe(true));
    const hotkey = dialog.querySelector<HTMLInputElement>("#hotkey-input")!;
    expect(hotkey.value).toBe("Ctrl+Alt+M");
    hotkey.value = "Ctrl+Alt+J";
    hotkey.form!.requestSubmit();
    expect(updateHotkey).toHaveBeenCalledWith("Ctrl+Alt+J");
    await vi.waitFor(() => expect(root.querySelector("#app-hotkey-shortcut")?.textContent).toBe("Ctrl+Alt+J"));

    const theme = dialog.querySelector<HTMLSelectElement>("#theme-select")!;
    expect(hotkey.compareDocumentPosition(theme) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(Array.from(theme.options, option => option.text)).toEqual(["ホワイト", "ダーク"]);
    for (const choice of ["dark", "light"]) {
      theme.value = choice;
      theme.dispatchEvent(new Event("change", { bubbles: true }));
      expect(document.documentElement.dataset.theme).toBe(choice);
      delete document.documentElement.dataset.theme;
      const restored = setup();
      expect(document.documentElement.dataset.theme).toBe(choice);
      expect(restored.root.querySelector<HTMLSelectElement>("#theme-select")?.value).toBe(choice);
    }
  });
});
