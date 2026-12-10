// @vitest-environment jsdom
import { undo } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownQuickMemoApplication } from "./app";
import { backend, type TabTransfer, type WindowSession } from "./bridge/tauri";
import { serializeEditor, setPreviewOnly } from "./editor/editor";
import type { RevisionTracker } from "./editor/revision";

const styles = readFileSync("src/styles.css", "utf8");

const dialogs = vi.hoisted(() => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialogs);

interface Tab {
  id: string; path: string | null; editor: EditorView; revision: RevisionTracker;
  timer: number | undefined; collapsed: Set<string>;
}
interface Harness {
  tabs: Tab[]; activeTab: Tab; initialized: boolean; transferring: Tab | null;
  createTab(): Tab;
  selectTab(tab: Tab, focus?: boolean): void;
  setDocument(content: string, path: string | null): void;
  saveDocument(saveAs: boolean, tab?: Tab): Promise<boolean>;
  closeTab(tab: Tab): Promise<void>;
  openRequestedPath(path: string, newTab: boolean): Promise<void>;
  openDocument(newTab?: boolean): Promise<void>;
  restoreWindowSession(session: WindowSession): Promise<string[]>;
  sessionSnapshot(activeTabId?: string): WindowSession;
  receiveTab(transfer: TabTransfer): Promise<void>;
  finishTransfer(id: string, accepted: boolean): Promise<void>;
  checkExit(): Promise<void>;
  dragTab(tab: Tab): Promise<void>;
}
const applications: Harness[] = [];
function application() {
  const root = document.createElement("div");
  document.body.append(root);
  const app = new MarkdownQuickMemoApplication(root) as unknown as Harness;
  applications.push(app);
  return { app, root };
}
function key(target: HTMLElement, key: string, shiftKey = false, ctrlKey = true) {
  const event = new KeyboardEvent("keydown", { key, ctrlKey, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}
function edit(tab: Tab, text: string) {
  tab.editor.dispatch({ changes: { from: tab.editor.state.doc.length, insert: text }, userEvent: "input" });
}
if (!window.Range.prototype.getClientRects) Object.defineProperty(window.Range.prototype, "getClientRects", { configurable: true, value: () => [] });

afterEach(() => {
  for (const app of applications.splice(0)) for (const tab of app.tabs) {
    window.clearTimeout(tab.timer);
    tab.editor.destroy();
  }
  document.body.replaceChildren();
  window.localStorage.removeItem("markdown-quick-memo:tabs-pinned");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("複数文書のタブ", () => {
  it("Ctrl+Oで同じWindowsファイルを別表記で選ぶと既存の編集欄を表示する", async () => {
    const { app, root } = application();
    const path = "C:\\メモ\\README.md";
    const alias = "C:\\メモ\\.\\README.md";
    app.setDocument("# 既存の文書", path);
    const original = app.activeTab;
    const other = app.createTab();
    app.initialized = true;
    dialogs.open.mockResolvedValue(alias);
    const focus = vi.spyOn(backend, "focusExisting").mockResolvedValue({
      documentId: original.id, windowLabel: "main",
    });
    const load = vi.spyOn(backend, "openDocument");

    key(other.editor.contentDOM, "o");

    await vi.waitFor(() => expect(root.querySelector("#document-title")?.textContent).toBe("README.md"));
    expect(focus).toHaveBeenCalledWith(alias);
    expect(load).not.toHaveBeenCalled();
    expect(root.querySelectorAll("[role='tab']")).toHaveLength(2);
  });

  it("タブ見出しのファイルアイコンから無題タブを開く", async () => {
    const { root } = application();
    const action = root.querySelector<HTMLButtonElement>(".tabs-header [aria-label='新しいタブで新規']");

    expect(action?.querySelector("svg")).toBeInstanceOf(window.SVGElement);
    action?.click();
    await vi.waitFor(() => expect(root.querySelectorAll("[role='tab']")).toHaveLength(2));
    expect(root.querySelector("[role='tab'][aria-selected='true']")?.textContent).toContain("無題.md");
  });

  it("空のルートを表示し、作成した空フォルダを配下へ追加する", async () => {
    const { app, root } = application();
    const folder = "C:\\空のルート";
    const created = folder + "\\新規フォルダ";
    dialogs.open.mockResolvedValueOnce(folder);
    vi.spyOn(backend, "listTreeDirectory").mockImplementation(async (_path, createdDirectories) =>
      createdDirectories?.includes(created.toLowerCase())
        ? [{ name: "新規フォルダ", path: created, directory: true }]
        : [],
    );
    const create = vi.spyOn(backend, "createTreeEntry").mockResolvedValue(created);
    const row = (name: string) => Array.from(root.querySelectorAll<HTMLButtonElement>(".file-tree-row"))
      .find((button) => button.textContent === name);

    root.querySelector<HTMLButtonElement>("#choose-folder")!.click();
    await vi.waitFor(() => expect(row("空のルート")?.getAttribute("aria-current")).toBe("true"));
    row("空のルート")!.click();
    expect(row("空のルート")!.getAttribute("aria-expanded")).toBe("false");
    root.querySelector<HTMLButtonElement>("#create-tree-folder")!.click();
    const form = root.querySelector<HTMLFormElement>("#files form")!;
    form.querySelector("input")!.value = "新規フォルダ";
    form.requestSubmit();

    await vi.waitFor(() => expect(row("新規フォルダ")).toBeDefined());
    expect(create).toHaveBeenCalledWith(folder, "新規フォルダ", true);
    expect(row("新規フォルダ")!.closest("[hidden]")).toBeNull();
    expect(app.sessionSnapshot().fileTree).toEqual({
      roots: [folder], excluded: [], createdDirectories: [created.toLowerCase()],
    });
  });

  it("下部ツリーでフォルダを開閉し、選択先で作成したメモをタブに開く", async () => {
    const { root } = application();
    const folder = "C:\\ノート";
    const subfolder = folder + "\\下書き";
    const newPath = subfolder + "\\計画.md";
    const choose = root.querySelector<HTMLButtonElement>("#files [aria-label='フォルダを開く']")!;
    expect(choose).not.toBeNull();
    dialogs.open.mockResolvedValue(folder);
    const second = "C:\\資料";
    const secondPath = second + "\\原本.md";
    const list = vi.spyOn(backend, "listTreeDirectory").mockImplementation(async (path) => path === folder
      ? [{ name: "下書き", path: subfolder, directory: true, children: [
        { name: "既存.md", path: subfolder + "\\既存.md", directory: false },
        ...(creates.mock.calls.some(([, , directory]) => !directory)
          ? [{ name: "計画.md", path: newPath, directory: false }] : []),
      ] }]
      : [{ name: "原本.md", path: secondPath, directory: false }],
    );
    const creates = vi.spyOn(backend, "createTreeEntry").mockImplementation(async (_parent, _name, directory) =>
      directory ? subfolder + "\\資料" : newPath,
    );
    const load = vi.spyOn(backend, "openDocument").mockResolvedValue({ path: newPath, content: "" });
    const row = (name: string) => Array.from(root.querySelectorAll<HTMLButtonElement>("#files button"))
      .find((button) => button.textContent === name);
    const add = async (action: string, name: string) => {
      root.querySelector<HTMLButtonElement>("#files [aria-label='" + action + "']")!.click();
      const form = root.querySelector<HTMLFormElement>("#files form")!;
      form.querySelector("input")!.value = name;
      form.requestSubmit();
      await vi.waitFor(() => expect(form.hidden).toBe(true));
    };

    choose.click();
    await vi.waitFor(() => expect(row("下書き")).toBeDefined());
    row("下書き")!.click();
    expect(row("下書き")!.getAttribute("aria-expanded")).toBe("true");
    await add("新しいフォルダを作成", "資料");
    await add("新しいファイルを作成", "計画");
    expect(creates.mock.calls).toEqual([[subfolder, "資料", true], [subfolder, "計画", false]]);
    await vi.waitFor(() => expect(root.querySelector("#document-title")?.textContent).toContain("計画.md"));
    expect(root.querySelectorAll("[role='tab']")).toHaveLength(1);
    expect(root.querySelector("[role='tab']")?.textContent).toBe("無題.md");
    expect(load).toHaveBeenCalledWith(newPath, expect.any(String));
    await vi.waitFor(() => expect(row("計画.md")).toBeDefined());
    row("下書き")!.click();
    expect(row("下書き")!.getAttribute("aria-expanded")).toBe("false");
    expect(row("計画.md")!.closest("[hidden]")).not.toBeNull();
    dialogs.open.mockResolvedValue(second);
    choose.click();
    await vi.waitFor(() => expect(row("原本.md")).toBeDefined());
    expect(list).toHaveBeenCalledWith(second, expect.any(Array));
    expect(row("ノート")).toBeDefined();
    row("原本.md")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    row("ワークスペースから削除")!.click();
    expect(row("原本.md")).toBeUndefined();
    expect(row("ノート")).toBeDefined();

    root.querySelector<HTMLElement>(".file-tree-scroll")!.click();
    dialogs.open.mockResolvedValueOnce("C:\\別の場所");
    await add("新しいフォルダを作成", "新規");
    expect(creates).toHaveBeenLastCalledWith("C:\\別の場所", "新規", true);
    expect(dialogs.open).toHaveBeenLastCalledWith(expect.objectContaining({ directory: true, multiple: false }));
  });

  it("削除は確認後に選択した項目だけをごみ箱へ移す", async () => {
    const { root } = application();
    const folder = "C:\\資料";
    const path = folder + "\\対象.md";
    const recycle = vi.spyOn(backend, "deleteTreeEntry").mockResolvedValue(true);
    const listing = vi.spyOn(backend, "listTreeDirectory").mockResolvedValue([{ name: "対象.md", path, directory: false }]);
    dialogs.open.mockResolvedValueOnce(folder);
    dialogs.ask.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    root.querySelector<HTMLButtonElement>("#choose-folder")!.click();
    const row = () => root.querySelector<HTMLButtonElement>(".file-tree-file");
    await vi.waitFor(() => expect(row()).not.toBeNull());
    const remove = () => {
      row()!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      root.querySelector<HTMLButtonElement>("[data-tree-command='delete']")!.click();
    };
    remove();
    await vi.waitFor(() => expect(dialogs.ask).toHaveBeenCalledTimes(1));
    expect(recycle).not.toHaveBeenCalled();
    listing.mockResolvedValue([]);
    remove();
    await vi.waitFor(() => expect(recycle).toHaveBeenCalledExactlyOnceWith(path));
    await vi.waitFor(() => expect(row()).toBeNull());
  });

  it("削除したフォルダの配下をワークスペースに個別登録していても表示から外す", async () => {
    const { root } = application();
    const parent = "C:\\資料";
    const child = parent + "\\下書き";
    const memo = { name: "記録.md", path: child + "\\記録.md", directory: false };
    dialogs.open.mockResolvedValueOnce([parent, child]);
    dialogs.ask.mockResolvedValueOnce(true);
    vi.spyOn(backend, "listTreeDirectory").mockImplementation(async (path) => path === parent
      ? [{ name: "下書き", path: child, directory: true, children: [memo] }]
      : [memo]);
    vi.spyOn(backend, "deleteTreeEntry").mockResolvedValue(true);
    root.querySelector<HTMLButtonElement>("#choose-folder")!.click();
    const rows = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".file-tree-row"));
    await vi.waitFor(() => expect(rows().filter((row) => row.textContent === "下書き")).toHaveLength(2));

    rows().find((row) => row.textContent === "資料")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("[data-tree-command='delete']")!.click();

    await vi.waitFor(() => expect(rows()).toHaveLength(0));
  });

  it("境界をドラッグしてタブ欄の高さを変更できる", () => {
    const { root } = application();
    const parent = root.querySelector<HTMLElement>("#tabs")!;
    const handle = root.querySelector<HTMLElement>("[role='separator'][aria-orientation='horizontal']")!;
    expect(handle).not.toBeNull();
    Object.defineProperty(parent, "clientHeight", { value: 500 });
    vi.spyOn(root.querySelector(".tabs-section")!, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 0, 240, 120));
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => false);
    handle.dispatchEvent(new window.PointerEvent("pointerdown", { button: 0, pointerId: 1, clientY: 120 }));
    handle.dispatchEvent(new window.PointerEvent("pointermove", { pointerId: 1, clientY: 195 }));
    expect(parent.style.getPropertyValue("--tabs-section-height")).toBe("195px");
    handle.dispatchEvent(new window.PointerEvent("pointerup", { pointerId: 1 }));
  });

  it("ピン付きの独立幅サイドバーを使い、格納時は改行せず右端を開いてフェードする", () => {
    const { app, root } = application();
    const first = app.activeTab;
    app.createTab();

    const firstRow = root.querySelector<HTMLElement>(
      `[data-tab-id="${first.id}"]`,
    )!;
    expect(firstRow.querySelector(":scope > .tab-select")).not.toBeNull();
    expect(firstRow.querySelector(":scope > .tab-close")).not.toBeNull();
    expect(firstRow.querySelector(".document-file-icon")).toBeNull();
    expect(styles).toContain(
      "padding-left: var(--tabs-width, 240px);",
    );
    expect(styles).toContain(
      "width: var(--tabs-width, 240px);",
    );
    expect(styles).toContain("background: var(--tabs-background);");
    expect(styles).toContain(
      "border-color: transparent; background: transparent; opacity: 0; pointer-events: none;",
    );
    expect(styles).toContain(
      ".tab-row:hover .tab-close,\n.tab-row:focus-within .tab-close { opacity: 1; pointer-events: auto; }",
    );
    expect(styles).toContain(
      ".tab-row:hover .tab-select,\n.tab-row:focus-within .tab-select { background: var(--surface-raised); }",
    );
    expect(root.querySelector("button[data-action='toggle-tabs-pin']")).toBeNull();
    expect(styles).not.toContain("tabs-unpinned");
    expect(styles).toContain("margin: 0 2px 8px; white-space: nowrap;");
    expect(styles).toContain("margin-bottom: 4px; white-space: nowrap;");
    expect(styles).toContain("-webkit-mask-image: linear-gradient(to right, #000 calc(100% - 12px), transparent);");
    expect(styles).toContain(
      ".tab-select[aria-selected=\"true\"] {\n  border-right-color: transparent; border-top-right-radius: 0; border-bottom-right-radius: 0;",
    );
    expect(styles).not.toContain(".tabs-pin");
  });

  it("以前のピンOFF設定があっても常時ピン止めし、切り替え操作を表示しない", () => {
    window.localStorage.setItem("markdown-quick-memo:tabs-pinned", "false");
    const { root } = application();
    const workspace = root.querySelector<HTMLElement>("#workspace")!;
    Object.defineProperty(workspace, "clientWidth", { configurable: true, value: 1400 });
    window.dispatchEvent(new Event("resize"));

    expect(root.querySelector("button[data-action='toggle-tabs-pin']")).toBeNull();
    expect(workspace.classList.contains("tabs-unpinned")).toBe(false);
    expect(workspace.classList.contains("tabs-auto-collapsed")).toBe(false);
    expect(root.querySelector("#tabs")?.hasAttribute("inert")).toBe(false);
    expect(window.localStorage.getItem("markdown-quick-memo:tabs-pinned")).toBe("false");
  });

  it("狭幅では自動退避し、幅を戻すと常時ピン止めへ戻る", () => {
    window.localStorage.setItem("markdown-quick-memo:tabs-pinned", "false");
    const { root } = application();
    const workspace = root.querySelector<HTMLElement>("#workspace")!;
    let workspaceWidth = 780;
    Object.defineProperty(workspace, "clientWidth", { configurable: true, get: () => workspaceWidth });

    window.dispatchEvent(new Event("resize"));
    expect(workspace.classList.contains("tabs-unpinned")).toBe(false);
    expect(workspace.classList.contains("tabs-auto-collapsed")).toBe(true);
    workspaceWidth = 900;
    window.dispatchEvent(new Event("resize"));
    expect(workspace.classList.contains("tabs-auto-collapsed")).toBe(false);
    expect(workspace.classList.contains("tabs-unpinned")).toBe(false);
  });

  it("Ctrl+Shift+Nで下に追加し、Ctrl+Kと上下キーで本文を切り替え、Enterで編集へ戻る", async () => {
    const { app, root } = application();
    edit(app.activeTab, "一つ目");
    const first = app.activeTab;
    key(first.editor.contentDOM, "N", true);
    await vi.waitFor(() => expect(app.tabs).toHaveLength(2));
    const second = app.activeTab;
    edit(second, "二つ目");
    key(second.editor.contentDOM, "k");
    expect(root.querySelector("#tabs")?.classList.contains("tabs-navigation-active")).toBe(true);
    key(document.activeElement as HTMLElement, "ArrowUp");
    expect(app.activeTab).toBe(first);
    expect(app.activeTab.editor.state.doc.toString()).toBe("一つ目");
    expect(document.activeElement?.getAttribute("role")).toBe("tab");
    key(document.activeElement as HTMLElement, "ArrowUp");
    expect(app.activeTab).toBe(first);
    key(document.activeElement as HTMLElement, "ArrowDown");
    expect(app.activeTab).toBe(second);
    key(document.activeElement as HTMLElement, "Enter", false, false);
    expect(app.activeTab.editor.hasFocus).toBe(true);
  });

  it("Ctrl+K中は右でタブ幅を拡大し左で縮小して目次幅を変更しない", () => {
    const { app, root } = application();
    const workspace = root.querySelector<HTMLElement>("#workspace")!;

    expect(workspace.style.getPropertyValue("--tabs-width")).toBe("240px");
    expect(workspace.style.getPropertyValue("--outline-width")).toBe("240px");
    key(app.activeTab.editor.contentDOM, "k");

    const expand = key(document.activeElement as HTMLElement, "ArrowRight");
    expect(expand.defaultPrevented).toBe(true);
    expect(workspace.style.getPropertyValue("--tabs-width")).toBe("280px");
    expect(workspace.style.getPropertyValue("--outline-width")).toBe("240px");

    key(document.activeElement as HTMLElement, "ArrowLeft");
    expect(workspace.style.getPropertyValue("--tabs-width")).toBe("240px");
    for (let count = 0; count < 10; count += 1) {
      key(document.activeElement as HTMLElement, "ArrowRight");
    }
    expect(workspace.style.getPropertyValue("--tabs-width")).toBe("480px");
    for (let count = 0; count < 10; count += 1) {
      key(document.activeElement as HTMLElement, "ArrowLeft");
    }
    expect(workspace.style.getPropertyValue("--tabs-width")).toBe("240px");
  });

  it("Ctrl+Kでタブ操作を開始しEscapeで本文へ戻る", () => {
    const { app, root } = application();
    const tabs = root.querySelector("#tabs")!;
    key(app.activeTab.editor.contentDOM, "k");
    expect(tabs.classList.contains("tabs-navigation-active")).toBe(true);
    key(document.activeElement as HTMLElement, "Escape", false, false);
    expect(tabs.classList.contains("tabs-navigation-active")).toBe(false);
    expect(app.activeTab.editor.hasFocus).toBe(true);
  });

  it("長いファイル名を省略せずタブ本文とツールチップに保持する", () => {
    const { app, root } = application();
    const longName = "右端が徐々に薄くなるとても長いファイル名.md";
    app.setDocument("内容", `C:\\memo\\${longName}`);
    const button = root.querySelector<HTMLButtonElement>(".tab-select")!;
    expect(button.textContent).toBe(longName);
    expect(button.title).toBe(`C:\\memo\\${longName}`);
  });

  it("各タブの選択・取り消し履歴・閲覧モード・目次の折りたたみを保持する", () => {
    const { app, root } = application();
    const first = app.activeTab;
    edit(first, "# 最初\n## 子");
    app.selectTab(first);
    first.editor.dispatch({ selection: { anchor: 1, head: 2 } });
    const toggle = root.querySelector<HTMLButtonElement>("[data-outline-toggle-key]")!;
    const headingKey = toggle.dataset.outlineToggleKey!;
    toggle.click();
    setPreviewOnly(first.editor, true);
    const second = app.createTab();
    edit(second, "別文書");
    app.selectTab(first);
    expect(first.editor.state.selection.main.from).toBe(1);
    expect(first.editor.state.selection.main.to).toBe(2);
    expect(first.editor.state.readOnly).toBe(true);
    expect(first.collapsed.has(headingKey)).toBe(true);
    setPreviewOnly(first.editor, false);
    undo(first.editor);
    expect(first.editor.state.doc.toString()).toBe("");
    expect(second.editor.state.doc.toString()).toBe("別文書");
  });

  it("保存中に別タブへ移っても元の文書のパスと未保存状態だけを更新する", async () => {
    const { app } = application();
    app.setDocument("元", "C:\\first.md");
    const first = app.activeTab;
    edit(first, "更新");
    let finish!: (value: { path: string; revision: number }) => void;
    const save = vi.spyOn(backend, "saveDocument").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const saving = app.saveDocument(false);
    const second = app.createTab();
    edit(second, "保存しない");
    finish({ path: "C:\\first.md", revision: 1 });
    expect(await saving).toBe(true);
    expect(save).toHaveBeenCalledWith("元更新", 1, "C:\\first.md", first.id);
    expect(first.revision.dirty).toBe(false);
    expect(second.path).toBeNull();
    expect(second.revision.dirty).toBe(true);
    expect(app.activeTab).toBe(second);
  });

  it("非表示タブも元の保存先へ自動保存する", async () => {
    vi.useFakeTimers();
    const { app } = application();
    app.setDocument("元", "C:\\first.md");
    const first = app.activeTab;
    edit(first, "更新");
    const second = app.createTab();
    const save = vi.spyOn(backend, "saveDocument").mockResolvedValue({ path: first.path!, revision: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledWith("元更新", 1, first.path, first.id);
    expect(app.activeTab).toBe(second);
  });

  it("Ctrl+Dで最後のタブを閉じると専用画面から新規作成できる", async () => {
    const { app, root } = application();
    app.createTab();
    const event = key(app.activeTab.editor.contentDOM, "d");
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(app.tabs).toHaveLength(1));
    app.setDocument("保存済み", "C:\\memo.md");
    key(app.activeTab.editor.contentDOM, "d");
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>("#no-document")?.hidden).toBe(false));
    expect(root.querySelector("#no-document")?.textContent).not.toContain("文書を開いていません");
    expect(root.querySelectorAll("[role='tab']")).toHaveLength(0);
    expect(root.querySelector(".cm-content")).toBeNull();
    expect(app.sessionSnapshot()).toEqual({ tabs: [], activeTab: null });
    root.querySelector<HTMLButtonElement>("#no-document [data-action='new']")!.click();
    await vi.waitFor(() => expect(root.querySelector("[role='tab']")?.textContent).toBe("無題.md"));
    expect(root.querySelector<HTMLElement>("#no-document")?.hidden).toBe(true);
    await app.closeTab(app.activeTab);
    dialogs.open.mockResolvedValueOnce("C:\\開く.md");
    vi.spyOn(backend, "openDocument").mockResolvedValue({ path: "C:\\開く.md", content: "読み込んだ本文" });
    root.querySelector<HTMLButtonElement>("#no-document [data-action='open']")!.click();
    await vi.waitFor(() => expect(root.querySelector(".cm-content")?.textContent).toBe("読み込んだ本文"));
  });

  it("ルート登録がない旧セッションのワークスペース文書を復元しない", async () => {
    const { app, root } = application();
    vi.spyOn(backend, "registerDocument").mockResolvedValue();
    vi.spyOn(backend, "releaseDocument").mockResolvedValue();
    const open = vi.spyOn(backend, "openDocument")
      .mockResolvedValue({ path: "C:\\メモ\\以前の文書.md", content: "以前の本文" });

    const failures = await app.restoreWindowSession({
      tabs: [{ path: "C:\\メモ\\以前の文書.md", preview: false, workspace: true }],
      activeTab: 0,
    });

    expect(failures).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#no-document")?.hidden).toBe(false);
    expect(root.querySelector(".cm-content")).toBeNull();
  });

  it("未選択として保存したセッションでは復元中も本文を表示しない", async () => {
    const { app, root } = application();
    const path = "C:\\通常の文書.md";
    let complete!: (payload: { path: string; content: string }) => void;
    const open = vi.spyOn(backend, "openDocument").mockImplementation(() => new Promise((resolve) => { complete = resolve; }));

    const restoring = app.restoreWindowSession({ tabs: [{ path, preview: false }], activeTab: null });
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(root.querySelector<HTMLElement>("#no-document")?.hidden).toBe(false);
    expect(root.querySelector(".tab-editor:not([hidden])")).toBeNull();
    complete({ path, content: "復元された本文" });
    await restoring;

    expect(root.querySelector("[role='tab']")?.textContent).toBe("通常の文書.md");
    expect(root.querySelector(".tab-editor:not([hidden])")).toBeNull();
  });

  it("最後の通常タブを閉じてもワークスペース文書を勝手に表示しない", async () => {
    const { app, root } = application();
    const folder = "C:\\メモ";
    const workspacePath = folder + "\\ワークスペース文書.md";
    const normalPath = "C:\\通常の文書.md";
    vi.spyOn(backend, "listTreeDirectory").mockResolvedValue([
      { name: "ワークスペース文書.md", path: workspacePath, directory: false },
    ]);
    vi.spyOn(backend, "registerDocument").mockResolvedValue();
    vi.spyOn(backend, "releaseDocument").mockResolvedValue();
    vi.spyOn(backend, "openDocument").mockImplementation(async (path) => ({ path, content: path }));
    await app.restoreWindowSession({
      tabs: [{ path: workspacePath, preview: false, workspace: true }, { path: normalPath, preview: false }],
      activeTab: 1,
      fileTree: { roots: [folder], excluded: [] },
    });

    await app.closeTab(app.activeTab);

    expect(root.querySelector<HTMLElement>("#no-document")?.hidden).toBe(false);
    expect(root.querySelector(".tab-editor:not([hidden])")).toBeNull();
    expect(app.sessionSnapshot().activeTab).toBeNull();
    root.querySelector<HTMLButtonElement>(".file-tree-file")!.click();
    await vi.waitFor(() => expect(root.querySelector("#document-title")?.textContent).toBe("ワークスペース文書.md"));
    expect(root.querySelector(".file-tree-file")?.getAttribute("aria-current")).toBe("page");
    root.querySelector(".file-tree-file")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("[data-tree-command='exclude']")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>("#no-document")?.hidden).toBe(false));
  });

  it("未保存タブの閉じる確認をキャンセルすると本文を保持する", async () => {
    const { app } = application();
    edit(app.activeTab, "残す");
    dialogs.ask.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    await app.closeTab(app.activeTab);
    expect(app.activeTab.editor.state.doc.toString()).toBe("残す");
    expect(app.activeTab.revision.dirty).toBe(true);
  });

  it("既に開いているファイルは既存タブへ移動し、新しい文書を読み込まない", async () => {
    const { app } = application();
    app.initialized = true;
    edit(app.activeTab, "残す");
    vi.spyOn(backend, "focusExisting").mockResolvedValue({ documentId: "other-file", windowLabel: "another-window" });
    const open = vi.spyOn(backend, "openDocument");
    await app.openRequestedPath("C:\\existing.md", true);
    expect(open).not.toHaveBeenCalled();
    expect(dialogs.ask).not.toHaveBeenCalled();
    expect(app.tabs).toHaveLength(1);
  });

  it("全体終了で途中のタブをキャンセルすると終了を拒否し、全ての本文を残す", async () => {
    const { app } = application();
    edit(app.activeTab, "最初");
    edit(app.createTab(), "次");
    dialogs.ask.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const response = vi.spyOn(backend, "exitResponse").mockResolvedValue();
    await app.checkExit();
    expect(response).toHaveBeenCalledWith(false, null);
    expect(app.tabs.map((tab) => tab.editor.state.doc.toString())).toEqual(["最初", "次"]);
  });

  it("他ウィンドウで履歴を復元し、受領確認までは元タブを残す", async () => {
    const { app: source } = application();
    const original = source.activeTab;
    edit(original, "移動内容");
    original.editor.dispatch({ selection: { anchor: 2 } });
    source.createTab();
    source.transferring = original;
    const { app: target } = application();
    let acknowledge!: () => void;
    vi.spyOn(backend, "acceptTransfer").mockImplementation(() => new Promise((resolve) => { acknowledge = resolve; }));
    const transfer: TabTransfer = {
      id: "test-transfer", documentId: original.id, source: "main", target: "memo-1", index: 0,
      snapshot: { editor: serializeEditor(original.editor), path: null, revision: original.revision.snapshot(), collapsed: [], preview: false, scrollTop: 0, scrollLeft: 0 },
    };
    const receiving = target.receiveTab(transfer);
    expect(source.tabs).toContain(original);
    acknowledge();
    await receiving;
    await source.finishTransfer(original.id, true);
    expect(source.tabs).not.toContain(original);
    const restored = target.activeTab;
    expect(restored.editor.state.doc.toString()).toBe("移動内容");
    expect(restored.editor.state.selection.main.head).toBe(2);
    expect(restored.revision.dirty).toBe(true);
    undo(restored.editor);
    expect(restored.editor.state.doc.toString()).toBe("");
    await target.receiveTab(transfer);
    expect(target.tabs).toHaveLength(2);
  });

  it("移動先の復元失敗では元の文書を削除しない", async () => {
    const { app: source } = application();
    const original = source.activeTab;
    edit(original, "保持");
    source.transferring = original;
    const { app: target } = application();
    const accept = vi.spyOn(backend, "acceptTransfer").mockResolvedValue();
    await target.receiveTab({ id: "bad", documentId: original.id, source: "main", target: "memo-1", index: 0, snapshot: { editor: null } });
    expect(accept).toHaveBeenCalledWith("bad", false);
    await source.finishTransfer(original.id, false);
    expect(original.editor.state.doc.toString()).toBe("保持");
    expect(source.tabs).toContain(original);
  });

  it("最後のタブを枠外へドラッグしても新規ウィンドウを作らない", async () => {
    const { app } = application();
    vi.spyOn(backend, "dragTab").mockResolvedValue({ target: null, x: 10, y: 10, clientY: 0, outside: true, cancelled: false });
    const transfer = vi.spyOn(backend, "transferTab");
    await app.dragTab(app.activeTab);
    expect(transfer).not.toHaveBeenCalled();
    expect(app.tabs).toHaveLength(1);
  });

  it("Ctrl+Shift+Oで新しいタブへ開き、Ctrl+Eは保存先を開く", async () => {
    const { app } = application();
    edit(app.activeTab, "残す本文");
    const first = app.activeTab;
    dialogs.open.mockResolvedValue("C:\\opened.md");
    const open = vi.spyOn(backend, "openDocument").mockResolvedValue({ path: "C:\\opened.md", content: "読み込み" });
    key(first.editor.contentDOM, "O", true);
    await vi.waitFor(() => expect(app.activeTab.path).toBe("C:\\opened.md"));
    expect(app.tabs).toHaveLength(2);
    expect(first.editor.state.doc.toString()).toBe("残す本文");
    expect(open).toHaveBeenCalledWith("C:\\opened.md", app.activeTab.id);
    expect(dialogs.ask).not.toHaveBeenCalled();
    const reveal = vi.spyOn(backend, "revealDocument").mockResolvedValue();
    key(app.activeTab.editor.contentDOM, "e");
    expect(reveal).toHaveBeenCalledWith(app.activeTab.id);
    expect(app.tabs).toHaveLength(2);
  });

  it("複数選択を選択順に開き、空の無題タブだけを先頭ファイルへ再利用する", async () => {
    const { app } = application();
    app.initialized = true;
    dialogs.open.mockResolvedValue(["C:\\one.md", "C:\\two.md"]);
    vi.spyOn(backend, "focusExisting").mockResolvedValue(null);
    vi.spyOn(backend, "registerDocument").mockResolvedValue();
    const open = vi.spyOn(backend, "openDocument").mockImplementation(async (path) => ({
      path,
      content: path.includes("one") ? "一つ目" : "二つ目",
    }));

    await app.openDocument();

    expect(dialogs.open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
    expect(app.tabs.map((tab) => tab.path)).toEqual(["C:\\one.md", "C:\\two.md"]);
    expect(app.tabs.map((tab) => tab.editor.state.doc.toString())).toEqual(["一つ目", "二つ目"]);
    expect(open.mock.calls.map(([path]) => path)).toEqual(["C:\\one.md", "C:\\two.md"]);
  });

  it("本文がある現在タブを保持し、複数選択をすべて新しいタブで開く", async () => {
    const { app } = application();
    edit(app.activeTab, "保持する本文");
    const original = app.activeTab;
    app.initialized = true;
    dialogs.open.mockResolvedValue(["C:\\one.md", "C:\\two.md"]);
    vi.spyOn(backend, "focusExisting").mockResolvedValue(null);
    vi.spyOn(backend, "registerDocument").mockResolvedValue();
    vi.spyOn(backend, "openDocument").mockImplementation(async (path) => ({ path, content: path }));

    await app.openDocument();

    expect(app.tabs).toHaveLength(3);
    expect(app.tabs[0]).toBe(original);
    expect(original.editor.state.doc.toString()).toBe("保持する本文");
    expect(dialogs.ask).not.toHaveBeenCalled();
  });

  it("複数選択の一部を開けなくても残りを開く", async () => {
    const { app } = application();
    app.initialized = true;
    dialogs.open.mockResolvedValue(["C:\\missing.md", "C:\\valid.md"]);
    vi.spyOn(backend, "focusExisting").mockResolvedValue(null);
    vi.spyOn(backend, "openDocument").mockImplementation(async (path) => {
      if (path.includes("missing")) throw new Error("見つかりません");
      return { path, content: "復元済み" };
    });

    await app.openDocument();

    expect(app.tabs).toHaveLength(1);
    expect(app.activeTab.path).toBe("C:\\valid.md");
    expect(dialogs.message).toHaveBeenCalledWith(
      "見つかりません",
      expect.objectContaining({ title: "ファイルを開けませんでした" }),
    );
  });

  it("終了セッションには保存済みタブの順序・選択・閲覧モードだけを含める", () => {
    const { app } = application();
    app.setDocument("一つ目", "C:\\one.md");
    const first = app.activeTab;
    setPreviewOnly(first.editor, true);
    const untitled = app.createTab();
    edit(untitled, "未保存");
    const second = app.createTab();
    app.setDocument("二つ目", "C:\\two.md");

    expect(app.sessionSnapshot(second.id)).toEqual({
      tabs: [
        { path: "C:\\one.md", preview: true },
        { path: "C:\\two.md", preview: false },
      ],
      activeTab: 1,
    });
  });

  it("ウィンドウの保存セッションを復元し、欠損ファイルだけを報告する", async () => {
    const { app } = application();
    vi.spyOn(backend, "registerDocument").mockResolvedValue();
    vi.spyOn(backend, "releaseDocument").mockResolvedValue();
    vi.spyOn(backend, "openDocument").mockImplementation(async (path) => {
      if (path.includes("missing")) throw new Error("missing");
      return { path, content: path };
    });

    const failures = await app.restoreWindowSession({
      tabs: [
        { path: "C:\\one.md", preview: true },
        { path: "C:\\missing.md", preview: false },
        { path: "C:\\two.md", preview: false },
      ],
      activeTab: 2,
    });

    expect(failures).toEqual(["C:\\missing.md"]);
    expect(app.tabs.map((tab) => tab.path)).toEqual(["C:\\one.md", "C:\\two.md"]);
    expect(app.activeTab.path).toBe("C:\\two.md");
    expect(app.tabs[0]?.editor.state.readOnly).toBe(true);
  });

  it("タブ一覧内のドロップ位置へ並べ替え、内容を保持する", async () => {
    const { app, root } = application();
    const first = app.activeTab;
    edit(first, "先頭");
    const second = app.createTab();
    const third = app.createTab();
    root.querySelector("#tabs")!.getBoundingClientRect = () => ({ top: 50, bottom: 600 }) as ReturnType<HTMLElement["getBoundingClientRect"]>;
    vi.spyOn(backend, "dragTab").mockResolvedValue({ target: "main", x: 50, y: 500, clientY: 500, outside: false, cancelled: false });
    await app.dragTab(first);
    expect(app.tabs).toEqual([second, third, first]);
    expect(first.editor.state.doc.toString()).toBe("先頭");
  });

  it("最後のタブを他ウィンドウへ移した後は空の元ウィンドウだけを閉じる", async () => {
    const { app } = application();
    const tab = app.activeTab;
    app.transferring = tab;
    const close = vi.spyOn(backend, "closeEmptyWindow").mockResolvedValue();
    const exit = vi.spyOn(backend, "confirmExit");
    await app.finishTransfer(tab.id, true);
    expect(close).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(app.tabs).toHaveLength(0);
  });
});
