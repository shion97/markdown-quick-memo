import type { EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { insertMarkdownTable } from "./editor/table-editing";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message, open, save } from "@tauri-apps/plugin-dialog";
import {
  backend,
  configureBackendEvents,
  invokeWithBackendPayload,
  onBackendEvent,
  onBackendPayload,
  type DocumentPayload,
  type HotkeyStatus,
  type PdfExportCompleted,
  type TabTransfer,
  type WindowSession,
} from "./bridge/tauri";
import {
  createEditor,
  documentCounts,
  replaceDocument,
  setPreviewOnly,
  serializeEditor,
  restoreEditor,
  toggleSearchPanel,
} from "./editor/editor";
import {
  buildOutlineTree,
  navigateToHeading,
  requestCompleteOutline,
  renderOutlineLabel,
  type OutlineHeading,
  type OutlineNode,
} from "./editor/outline";
import { RevisionTracker } from "./editor/revision";
import { markdownTargetAt } from "./editor/links";
import { FileTree } from "./file-tree";
import { CommandPalette, type PaletteCommand } from "./command-palette";

const DEFAULT_TITLE = "Markdown Quick Memo";
const THEME_STORAGE_KEY = "markdown-quick-memo:theme";
const OUTLINE_MIN_WIDTH = 240;
const OUTLINE_MAX_WIDTH = 480;
const OUTLINE_WIDTH_STEP = 40;
const AUTO_SAVE_DELAY_MS = 1_000;
const MIN_EDITOR_WIDTH = 560;
const MIN_TABS_SECTION_HEIGHT = 44;
const MIN_FILE_TREE_HEIGHT = 115;
const SIDEBAR_RESIZE_STEP = 16;
const EDIT_ACTIONS = new Set(["undo", "redo", "insert-table", "bold", "italic", "strike"]);
const DOCUMENT_ACTIONS = new Set([
  "retry-save", "preview", "toggle-outline", "close-tab", "save", "save-as",
  "rename", "reveal", "export-pdf", "search", ...EDIT_ACTIONS,
]);
const DOCUMENT_SHORTCUTS = new Set(["l", "m", "s", "r", "e", "p", "x", "b", "i", "t"]);
const NEW_FILE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20V4h9l5 5v11H5Zm9-16v5h5m-7 3v5m-2.5-2.5h5"/></svg>';
const OPEN_FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 19V5h7l2 2h8v3M3 19l4-9h15l-4 9H3Z"/></svg>';
const NEW_FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5h7l2 2h9v13H3V7Zm9 4v6m-3-3h6"/></svg>';

function fileName(path: string | null): string {
  if (!path) {
    return "無題.md";
  }
  return path.split(/[\\/]/).pop() || path;
}

function normalizedPath(path: string): string {
  return path.replaceAll("/", "\\").toLocaleLowerCase();
}

function modeIcon(previewEnabled: boolean) {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  icon.classList.add("mode-icon", previewEnabled ? "mode-icon-preview" : "mode-icon-edit");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute(
    "d",
    previewEnabled
      ? "M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Zm9.5 3.25A3.25 3.25 0 1 0 12 8.75a3.25 3.25 0 0 0 0 6.5Z"
      : "M4 20h4l11-11-4-4L4 16v4Zm9.5-13.5 4 4M4 20l4-4",
  );
  icon.append(path);
  return icon;
}

interface DocumentTab {
  id: string;
  workspaceFile: boolean;
  host: HTMLElement;
  editor: EditorView;
  path: string | null;
  revision: RevisionTracker;
  timer: number | undefined;
  saving: Promise<boolean> | null;
  savePending: boolean;
  saveError: string | null;
  collapsed: Set<string>;
  scrollTop: number;
  scrollLeft: number;
}
interface TabSnapshot {
  editor: unknown;
  path: string | null;
  revision: [number, number];
  collapsed: string[];
  preview: boolean;
  scrollTop: number;
  scrollLeft: number;
  dropY?: number;
}

export class MarkdownQuickMemoApplication {
  private tabs: DocumentTab[] = [];
  private activeTab: DocumentTab | null = null;
  private initialized = false;
  private windowLabel = "main";
  private tabsNavigationActive = false;
  private tabsVisible: boolean | null = null;
  private outlineVisible: boolean | null = null;
  private operationPending = false;
  private exitLocked = false;
  private transferring: DocumentTab | null = null;
  private receiving = new Set<string>();
  private transferSubmitted = false;
  private transferPoll: number | undefined;
  private get documentTab(): DocumentTab {
    if (!this.activeTab) throw new Error("文書を開いていません。");
    return this.activeTab;
  }
  private get revision(): RevisionTracker { return this.documentTab.revision; }
  private get editor(): EditorView { return this.documentTab.editor; }
  private get currentPath(): string | null { return this.activeTab?.path ?? null; }
  private get collapsedOutlineKeys(): Set<string> { return this.documentTab.collapsed; }
  private readonly editorHost: HTMLElement;
  private readonly workspace: HTMLElement;
  private readonly fileTree: FileTree;
  private readonly title: HTMLElement;
  private readonly status: HTMLElement;
  private readonly cursorPosition: HTMLElement;
  private readonly outline: HTMLElement;
  private readonly outlineList: HTMLElement;
  private readonly imageDialog: HTMLDialogElement;
  private readonly imageElement: HTMLImageElement;
  private readonly settingsDialog: HTMLDialogElement;
  private readonly commandPalette: CommandPalette;
  private readonly hotkeyInput: HTMLInputElement;
  private readonly hotkeyStatus: HTMLElement;
  private suppressChanges = false;
  private translucent = false;
  private outlineWidth = OUTLINE_MIN_WIDTH;
  private tabsWidth = OUTLINE_MIN_WIDTH;
  private outlineNavigationActive = false;
  private selectedOutlineKey: string | null = null;
  private outlineNavigationHold: { key: string; startedAt: number } | null = null;

  constructor(private readonly root: HTMLElement) {
    this.root.innerHTML = this.layout();
    this.editorHost = this.required("#editor");
    this.workspace = this.required("#workspace");
    this.fileTree = new FileTree(
      this.required("#files"),
      (path) => this.performOperation(() => this.openRequestedPath(path, false, true)),
      () => this.reconcileWorkspaceDocument(),
    );
    this.title = this.required("#document-title");
    this.status = this.required("#status");
    this.cursorPosition = this.required("#cursor-position");
    this.outline = this.required("#outline");
    this.outlineList = this.required("#outline-list");
    this.imageDialog = this.requiredDialog("#image-dialog");
    this.imageElement = this.requiredImage("#preview-image");
    this.settingsDialog = this.requiredDialog("#settings-dialog");
    this.commandPalette = new CommandPalette(this.requiredDialog("#command-palette"), (action) => { void this.runAction(action); });
    this.hotkeyInput = this.requiredInput("#hotkey-input");
    this.hotkeyStatus = this.required("#hotkey-status");
    this.createTab();
    this.bindActions();
    this.updateTabsWidth(0);
    this.updateOutlineWidth(0);
  }

  private createTab(id: string = window.crypto.randomUUID(), workspaceFile = false, activate = true): DocumentTab {
    const host = document.createElement("div");
    host.className = "tab-editor";
    host.hidden = !activate;
    this.editorHost.append(host);
    const tab: DocumentTab = {
      id, host, workspaceFile, editor: undefined as unknown as EditorView, path: null,
      revision: new RevisionTracker(), timer: undefined, saving: null, savePending: false, saveError: null,
      collapsed: new Set(), scrollTop: 0, scrollLeft: 0,
    };
    tab.editor = createEditor(host, {
      onDocumentChanged: () => {
        if (!this.suppressChanges && this.tabs.includes(tab)) {
          tab.revision.changed();
          this.updateTitle();
          if (tab === this.activeTab) this.updateEmptyHint();
          this.scheduleAutoSave(tab);
        }
      },
      onCountsChanged: (characters, words) => {
        if (tab === this.activeTab) this.status.textContent = `${characters.toLocaleString()} 文字 / ${words.toLocaleString()} 語`;
      },
      onOutlineChanged: (headings) => { if (tab === this.activeTab) this.renderOutline(headings); },
      onCursorChanged: (line, column) => {
        if (tab === this.activeTab) this.cursorPosition.textContent = `${line}行 ${column}列`;
      },
      onControlClick: (position) => { if (tab === this.activeTab) void this.handleControlClick(position); },
      onCopyText: (text) => { void this.copyText(text); },
      onInsertTable: () => this.insertTable(),
    });
    this.tabs.push(tab);
    if (activate) this.selectTab(tab);
    return tab;
  }

  private selectTab(tab: DocumentTab | null, focusEditor = true): void {
    const previous = this.activeTab;
    if (previous && previous !== tab) {
      previous.scrollTop = previous.editor.scrollDOM.scrollTop;
      previous.scrollLeft = previous.editor.scrollDOM.scrollLeft;
    }
    this.activeTab = tab;
    for (const candidate of this.tabs) candidate.host.hidden = candidate !== tab;
    this.selectedOutlineKey = null;
    this.required("#no-document").hidden = Boolean(tab);
    this.updateTitle();
    this.updatePreviewButton();
    this.updateEmptyHint();
    if (tab) {
      this.updateDocumentSummary(tab.editor.state.doc.toString());
      if (previous !== tab) tab.editor.requestMeasure({ read: () => null, write: () => {
        if (this.activeTab !== tab) return;
        tab.editor.scrollDOM.scrollTop = tab.scrollTop;
        tab.editor.scrollDOM.scrollLeft = tab.scrollLeft;
      } });
      else tab.editor.requestMeasure();
    } else {
      this.status.textContent = "";
      this.cursorPosition.textContent = "";
      this.outline.hidden = true;
      this.outlineList.replaceChildren();
      this.workspace.classList.remove("has-outline");
      this.stopOutlineNavigation();
      this.updateTabPanel();
    }
    if (focusEditor) {
      this.stopTabNavigation();
      this.focusEditor();
    } else this.focusTabButton();
  }

  private renderTabs(): void {
    const list = this.required("#tab-list");
    const focused = list.contains(document.activeElement);
    const visible = this.tabs.filter((tab) => !tab.workspaceFile);
    const focusableTab = !this.activeTab || this.activeTab.workspaceFile ? visible[0] : this.activeTab;
    list.replaceChildren(...visible.map((tab) => {
      const row = document.createElement("div");
      row.className = "tab-row";
      row.dataset.tabId = tab.id;
      const button = document.createElement("button");
      button.className = "tab-select";
      button.type = "button";
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", String(tab === this.activeTab));
      button.tabIndex = tab === focusableTab ? 0 : -1;
      button.title = tab.path ?? "無題.md";
      button.textContent = `${tab.revision.dirty ? "● " : ""}${fileName(tab.path)}`;
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-close";
      close.textContent = "×";
      close.setAttribute("aria-label", `${fileName(tab.path)}のタブを閉じる`);
      row.append(button, close);
      return row;
    }));
    if (focused && this.tabsNavigationActive) this.focusTabButton();
  }

  private focusEditor(): void {
    if (this.activeTab) this.activeTab.editor.focus();
    else this.required<HTMLButtonElement>("#no-document [data-action='new']").focus();
  }

  private focusTabButton(): void {
    const button = this.root.querySelector<HTMLButtonElement>(".tab-select[tabindex='0']");
    if (button) {
      button.focus();
      button.scrollIntoView?.({ block: "nearest" });
    } else this.required<HTMLButtonElement>("#tabs [data-action='new-tab']").focus();
  }

  private stopTabNavigation(): void {
    if (this.tabsNavigationActive && this.tabsVisible !== false) this.tabsVisible = null;
    this.tabsNavigationActive = false;
    this.required("#tabs").classList.remove("tabs-navigation-active");
    this.updatePanelControls();
  }

  private handleTabShortcut(event: KeyboardEvent): boolean {
    if (event.isComposing || event.altKey || event.metaKey || this.operationPending || this.exitLocked ||
        (event.target instanceof HTMLElement && event.target.closest("dialog, input, textarea, select"))) return false;
    const key = event.key.toLowerCase();
    let action: (() => void) | undefined;
    if (event.ctrlKey && !event.shiftKey && key === "k") {
      action = () => {
        if (event.repeat) return;
        if (this.tabsNavigationActive) { this.stopTabNavigation(); this.focusEditor(); }
        else {
          if (this.outlineNavigationActive) this.stopOutlineNavigation();
          this.tabsVisible = true;
          this.updatePanelControls();
          this.tabsNavigationActive = true;
          this.required("#tabs").classList.add("tabs-navigation-active");
          this.updatePanelControls();
          this.focusTabButton();
        }
      };
    } else if (event.ctrlKey && !event.shiftKey && key === "d") {
      action = () => { if (!event.repeat && this.activeTab) void this.performOperation(() => this.closeTab()); };
    } else if (event.ctrlKey && event.shiftKey && (key === "n" || key === "o")) {
      action = () => { if (!event.repeat) void this.performOperation(() => key === "n" ? this.newTab() : this.openDocument(true)); };
    } else if (this.tabsNavigationActive && event.ctrlKey && !event.shiftKey && (key === "arrowup" || key === "arrowdown")) {
      action = () => {
        const visible = this.tabs.filter((tab) => !tab.workspaceFile);
        const index = this.activeTab ? visible.indexOf(this.activeTab) : -1;
        const next = Math.max(0, Math.min(visible.length - 1, index + (key === "arrowdown" ? 1 : -1)));
        if (visible[next]) this.selectTab(visible[next], false);
      };
    } else if (this.tabsNavigationActive && !event.ctrlKey && (key === "enter" || key === "escape")) {
      action = () => { this.stopTabNavigation(); this.focusEditor(); };
    }
    if (!action) return false;
    event.preventDefault();
    event.stopPropagation();
    action();
    return true;
  }

  private async performOperation(action: () => Promise<unknown>): Promise<void> {
    if (this.operationPending || this.exitLocked) return;
    this.operationPending = true;
    this.root.inert = true;
    try { await action(); }
    catch (error) { await this.showError("操作を完了できませんでした", error); }
    finally {
      this.operationPending = false;
      this.root.inert = this.exitLocked;
      for (const tab of this.tabs) this.scheduleAutoSave(tab);
      if (!this.exitLocked) this.focusEditor();
    }
  }

  private async newTab(): Promise<void> {
    const tab = this.createTab();
    try { if (this.initialized) await backend.registerDocument(tab.id); }
    catch (error) { this.removeTab(tab); throw error; }
    this.editor.focus();
  }

  private async closeTab(tab = this.activeTab): Promise<void> {
    if (!tab) return;
    const previous = this.activeTab;
    this.selectTab(tab);
    if (!(await this.confirmDiscardOrSave())) { this.selectTab(previous); return; }
    if (this.initialized) await backend.releaseDocument(tab.id);
    this.removeTab(tab);
    if (previous !== tab) this.selectTab(previous);
  }

  private removeTab(tab: DocumentTab): void {
    this.cancelAutoSave(tab);
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (this.activeTab === tab) {
      const next = this.tabs.find((candidate, offset) => offset >= index && !candidate.workspaceFile) ??
        this.tabs.filter((candidate) => !candidate.workspaceFile).at(-1) ?? null;
      this.selectTab(next);
    } else this.renderTabs();
    tab.editor.destroy();
    tab.host.remove();
  }

  private async reconcileWorkspaceDocument(): Promise<void> {
    const tab = this.tabs.find((candidate) => candidate.workspaceFile);
    if (!tab?.path || this.fileTree.containsFile(tab.path)) return;
    await this.performOperation(async () => {
      if (tab.saving) await tab.saving;
      if (tab.path && this.fileTree.containsFile(tab.path)) return;
      if (tab.revision.dirty) {
        tab.workspaceFile = false;
        this.updateTitle();
        return;
      }
      if (this.initialized) await backend.releaseDocument(tab.id);
      this.removeTab(tab);
    });
  }

  private tabIndexAt(clientY: number): number {
    const rows = Array.from(this.required("#tab-list").querySelectorAll<HTMLElement>(".tab-row"));
    const target = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return clientY < rect.top + rect.height / 2;
    });
    return target ? this.tabs.findIndex((tab) => tab.id === target.dataset.tabId) : this.tabs.length;
  }

  private async dragTab(tab: DocumentTab): Promise<void> {
    this.selectTab(tab);
    this.operationPending = true;
    this.root.inert = true;
    this.transferring = tab;
    this.cancelAutoSave(tab);
    let submitted = false;
    try {
      // Start tracking before waiting for a pending save, so a release is never missed.
      const drag = backend.dragTab();
      const result = await drag;
      if (tab.saving) await tab.saving;
      if (result.cancelled) return;
      if (result.target === this.windowLabel) {
        const panel = this.required("#tabs").getBoundingClientRect();
        if (result.clientY < panel.top || result.clientY > panel.bottom) return;
        const from = this.tabs.indexOf(tab);
        let to = this.tabIndexAt(result.clientY);
        this.tabs.splice(from, 1);
        if (to > from) to -= 1;
        this.tabs.splice(to, 0, tab);
        this.renderTabs();
        return;
      }
      if (!result.target && (!result.outside || this.tabs.length === 1)) return;
      const snapshot: TabSnapshot = {
        editor: serializeEditor(tab.editor), path: tab.path, revision: tab.revision.snapshot(),
        collapsed: [...tab.collapsed], preview: tab.editor.state.readOnly,
        scrollTop: tab.editor.scrollDOM.scrollTop, scrollLeft: tab.editor.scrollDOM.scrollLeft,
        dropY: result.target ? result.clientY : undefined,
      };
      await backend.transferTab(tab.id, snapshot, result.target, result.x, result.y, 0);
      submitted = true;
      this.transferSubmitted = true;
      if (this.transferring === tab) {
        this.status.textContent = "タブを移動しています（Escで取り消し）";
        this.pollTransfer(tab);
      }

    } catch (error) { await this.showError("タブを移動できませんでした", error); }
    finally {
      if (!submitted) {
        this.transferring = null;
        this.operationPending = false;
        this.root.inert = this.exitLocked;
        this.scheduleAutoSave(tab);
      }
    }
  }

  private async receiveTab(transfer: TabTransfer, initial = false): Promise<void> {
    if (this.receiving.has(transfer.id)) return;
    this.receiving.add(transfer.id);
    if (this.operationPending || this.exitLocked) {
      await backend.acceptTransfer(transfer.id, false);
      return;
    }
    this.operationPending = true;
    this.root.inert = true;
    let restored: DocumentTab | undefined;
    try {
      const snapshot = transfer.snapshot as TabSnapshot;
      if (snapshot.dropY !== undefined) {
        const panel = this.required("#tabs").getBoundingClientRect();
        if (snapshot.dropY < panel.top || snapshot.dropY > panel.bottom) throw new Error("タブ一覧の上にドロップしてください。");
      }
      const insertion = snapshot.dropY === undefined ? this.tabs.length : this.tabIndexAt(snapshot.dropY);
      const placeholder = initial ? this.activeTab : undefined;
      restored = this.createTab(transfer.documentId);
      restoreEditor(restored.editor, snapshot.editor, snapshot.preview);
      restored.path = snapshot.path;
      restored.revision.restore(snapshot.revision);
      restored.collapsed = new Set(snapshot.collapsed);
      restored.scrollTop = snapshot.scrollTop;
      restored.scrollLeft = snapshot.scrollLeft;
      this.tabs.splice(this.tabs.indexOf(restored), 1);
      this.tabs.splice(insertion, 0, restored);
      this.selectTab(restored);
      await backend.acceptTransfer(transfer.id, true);
      if (placeholder) this.removeTab(placeholder);
      const editor = restored.editor;
      editor.requestMeasure({ read: () => null, write: () => {
        editor.scrollDOM.scrollTop = snapshot.scrollTop;
        editor.scrollDOM.scrollLeft = snapshot.scrollLeft;
      } });
      this.scheduleAutoSave(restored);
    } catch (error) {
      if (restored) this.removeTab(restored);
      await backend.acceptTransfer(transfer.id, false);
      await this.showError("タブを受け取れませんでした", error);
    } finally {
      this.operationPending = false;
      this.root.inert = this.exitLocked;
      this.focusEditor();
    }
  }

  private pollTransfer(tab: DocumentTab): void {
    // IPC events are the normal completion path; polling also recovers a missed event.
    this.transferPoll = window.setTimeout(() => {
      void backend.transferStatus(tab.id).then((status) => {
        if (this.transferring !== tab) return;
        if (status === "pending") this.pollTransfer(tab);
        else void this.finishTransfer(tab.id, status === "accepted");
      }).catch((error: unknown) => { void this.showError("タブの移動状態を確認できませんでした。Escで取り消せます", error); });
    }, AUTO_SAVE_DELAY_MS);
  }

  private async finishTransfer(documentId: string, accepted: boolean): Promise<void> {
    const tab = this.tabs.find((candidate) => candidate.id === documentId);
    if (!tab || tab !== this.transferring) return;
    this.transferring = null;
    this.transferSubmitted = false;
    window.clearTimeout(this.transferPoll);
    this.operationPending = false;
    this.root.inert = this.exitLocked;
    if (accepted) {
      this.removeTab(tab);
      if (this.tabs.length === 0) await backend.closeEmptyWindow();
    } else { this.updateDocumentSummary(this.editor.state.doc.toString()); this.scheduleAutoSave(tab); }
  }

  async initialize(): Promise<void> {
    const bootstrap = await backend.bootstrap();
    this.windowLabel = bootstrap.windowLabel;
    configureBackendEvents(this.windowLabel);
    const incoming = await backend.pendingTransfer();
    const restoreFailures: string[] = [];
    if (!incoming) {
      await backend.registerDocument(this.documentTab.id);
      if (bootstrap.session) {
        restoreFailures.push(...await this.restoreWindowSession(bootstrap.session));
      } else {
        this.setDocument("", null);
      }
      this.initialized = true;
      if (bootstrap.document) {
        await this.openRequestedPath(bootstrap.document.path);
      }
    }
    this.renderHotkeyStatus(bootstrap.hotkey);
    await Promise.all([
      onBackendPayload<string>("select-document", (id) => {
        const tab = this.tabs.find((candidate) => candidate.id === id);
        if (tab && !this.operationPending && !this.exitLocked) this.selectTab(tab);
      }),
      onBackendPayload<boolean>("exit-lock", (locked) => {
        this.exitLocked = locked;
        this.root.inert = locked;
        for (const tab of this.tabs) {
          if (locked) this.cancelAutoSave(tab); else this.scheduleAutoSave(tab);
        }
        if (!locked) this.focusEditor();
      }),
      onBackendEvent("check-exit", () => this.checkExit()),
      onBackendPayload<TabTransfer>("receive-tab", (transfer) => { void this.receiveTab(transfer); }),
      onBackendPayload<{documentId: string; accepted: boolean}>("transfer-completed", (result) => {
        void this.finishTransfer(result.documentId, result.accepted);
      }),
      onBackendPayload<number | null>("tab-drag-hover", (position) => {
        this.required("#tabs").classList.toggle("tabs-drag-over", position !== null);
      }),
      onBackendEvent("focus-editor", () => this.focusEditor()),
      onBackendEvent("close-requested", () => this.exitWithConfirmation()),
      onBackendEvent("hotkey-triggered", async () => {
        if (this.settingsDialog.open) {
          this.renderHotkeyStatus(await backend.hotkeyStatus());
          this.hotkeyStatus.textContent += " / 押下確認済み";
        }
      }),
      onBackendPayload<string>("open-file-requested", (path) => {
        void this.performOperation(() => this.openRequestedPath(path, true));
      }),
    ]);
    this.initialized = true;
    await backend.frontendReady();
    if (incoming) await this.receiveTab(incoming, true);
    if (restoreFailures.length > 0) {
      await message(
        `次のファイルを復元できませんでした:\n${restoreFailures.map((path) => `・${path}`).join("\n")}`,
        { title: DEFAULT_TITLE, kind: "warning" },
      );
    }
    this.focusEditor();
  }

  private async restoreWindowSession(session: WindowSession): Promise<string[]> {
    this.fileTree.restore(session.fileTree);
    const failures: string[] = [];
    const restored = new Map<number, DocumentTab>();
    const placeholder = this.activeTab;
    const keepDraft = session.tabs.length === 0 && session.activeTab !== null;
    if (!keepDraft) this.selectTab(null, false);
    for (const [index, snapshot] of session.tabs.entries()) {
      if (snapshot.workspace && !this.fileTree.containsFile(snapshot.path)) continue;
      const reuse = !snapshot.workspace && this.isReusableEmptyTab(placeholder);
      const tab = reuse ? placeholder : this.createTab(undefined, snapshot.workspace, false);
      try {
        if (!reuse) await backend.registerDocument(tab.id);
        const payload = await backend.openDocument(snapshot.path, tab.id);
        this.setDocument(payload.content, payload.path, tab);
        setPreviewOnly(tab.editor, snapshot.preview);
        restored.set(index, tab);
      } catch {
        failures.push(snapshot.path);
        if (!reuse) {
          await backend.releaseDocument(tab.id).catch(() => undefined);
          this.removeTab(tab);
        }
      }
    }
    if (this.isReusableEmptyTab(placeholder) && !keepDraft) {
      await backend.releaseDocument(placeholder.id);
      this.removeTab(placeholder);
    }
    const selected = session.activeTab === null ? null :
      restored.get(session.activeTab) ?? [...restored.values()].find((tab) => !tab.workspaceFile) ?? (keepDraft ? placeholder : null);
    this.selectTab(selected);
    return failures;
  }

  private layout(): string {
    return `
      <main class="application-shell">
        <header class="toolbar" data-tauri-drag-region>
          <div class="brand" data-tauri-drag-region>
            <button data-action="toggle-tabs" class="panel-toggle" aria-controls="tabs" aria-expanded="false" title="タブを開く（Ctrl+Kで操作）"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg></button>
            <svg class="document-file-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-tauri-drag-region>
              <path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" />
              <path d="M14 3v5h5M4 6H3a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h12" />
            </svg>
            <strong id="document-title" data-tauri-drag-region>無題.md</strong>
          </div>
          <div class="toolbar-actions">
            <span id="save-status" class="save-status" role="status" aria-live="polite" title="初回保存が必要です"><svg class="mode-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path/></svg><span class="visually-hidden">未保存 · 初回保存</span></span>
            <button data-action="preview" class="mode-toggle" aria-pressed="false" aria-label="閲覧モードに切り替える" title="閲覧モードに切り替える"></button>
            <button data-action="toggle-outline" class="panel-toggle" aria-controls="outline" aria-expanded="false" title="目次を開く（Ctrl+Lで操作）"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg></button>
            <button data-action="more" class="icon-button" aria-label="メニュー" aria-controls="more-menu" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg></button>
            <div class="window-controls" aria-label="ウィンドウ操作">
              <button data-action="window-minimize" class="window-control" aria-label="最小化"><svg class="window-control-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M3 10h14" /></svg></button>
              <button data-action="window-maximize" class="window-control" aria-label="最大化または元のサイズに戻す"><svg class="window-control-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M7 3.5h8.5a1 1 0 0 1 1 1V13"/><rect x="3.5" y="6.5" width="10" height="10" rx="1"/></svg></button>
              <button data-action="window-close" class="window-control window-close" aria-label="閉じる"><svg class="window-control-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="m4 4 12 12M16 4 4 16" /></svg></button>
            </div>
          </div>
          <div id="more-menu" class="popover" aria-label="アプリの操作" hidden>
            <div id="command-menu" data-menu-page="commands">
              <button data-action="shortcuts"><span>ショートカット</span></button>
              <button data-action="math-help"><span>数式入力補助</span></button>
              <button data-action="settings"><span>設定</span></button>
              <button data-action="exit"><span>完全に終了</span><kbd aria-hidden="true">Alt+F4</kbd></button>
            </div>
            <section id="shortcut-list" class="menu-reference" data-menu-page="shortcuts" aria-labelledby="shortcuts-heading" hidden>
              <button data-action="commands"><span>メニューに戻る</span></button>
              <h2 id="shortcuts-heading">ショートカット</h2>
              <div class="shortcut-row"><span>アプリを表示</span><kbd id="app-hotkey-shortcut">Ctrl+Alt+M</kbd></div>
              ${[
                ["新規 / 開く", "Ctrl+N / Ctrl+O"],
                ["新しいタブで新規 / 開く", "Ctrl+Shift+N / Ctrl+Shift+O"],
                ["保存 / 名前を付けて保存", "Ctrl+S / Ctrl+Shift+S"],
                ["ファイル名を変更 / 保存先を開く", "Ctrl+R / Ctrl+E"],
                ["PDFへ書き出す", "Ctrl+P"],
                ["コマンドパレットを開く", "Ctrl+Shift+P"],
                ["元に戻す / やり直す", "Ctrl+Z / Ctrl+Y"],
                ["検索 / 表を挿入", "Ctrl+F / Ctrl+T"],
                ["太字 / 斜体", "Ctrl+B / Ctrl+I"], ["取り消し線", "Ctrl+X"],
                ["字下げ / 字上げ", "Tab / Shift+Tab"], ["単純改行", "Shift+Enter"],
                ["リンク・画像を開く", "Ctrl+クリック"],
                ["タブを操作 / 編集へ戻る", "Ctrl+K"], ["タブを閉じる", "Ctrl+D"],
                ["タブ・目次の項目移動", "Ctrl+↑ / Ctrl+↓"],
                ["タブ・目次の幅を変更", "Ctrl+← / Ctrl+→"],
                ["タブから編集へ戻る", "Enter / Esc"],
                ["目次を操作 / 編集へ戻る", "Ctrl+L"],
                ["閲覧 / 編集モード", "Ctrl+M"], ["半透明表示", "Ctrl+H"],
                ["待機状態へ戻す", "Ctrl+Q"], ["完全に終了", "Alt+F4"],
              ].map(([label, shortcut]) => `<div class="shortcut-row"><span>${label}</span><kbd>${shortcut}</kbd></div>`).join("")}
            </section>
            <section id="math-guide" class="menu-reference" data-menu-page="math-help" aria-labelledby="math-guide-heading" hidden>
              <button data-action="commands"><span>メニューに戻る</span></button>
              <h2 id="math-guide-heading">数式入力補助</h2>
              <ul class="math-guide-keys">
                <li>略語を展開 <kbd>Tab</kbd></li>
                <li>入力欄を移動 <kbd>Tab</kbd> / <kbd>Shift+Tab</kbd></li>
                <li>行列に列・行を追加 <kbd>Tab</kbd> / <kbd>Enter</kbd></li>
                <li>行列を抜ける <kbd>Shift+Enter</kbd></li>
                <li>入力欄がなければ閉じ括弧や式の外へ <kbd>Shift+Tab</kbd></li>
                <li>空の数式を削除 <kbd>Backspace</kbd></li>
              </ul>
              <table class="math-guide-table">
                <caption>よく使う略語</caption>
                <thead><tr><th scope="col">略語</th><th scope="col">展開結果</th></tr></thead>
                <tbody>
                  ${[
                    ["mk", "インライン数式"], ["dm（行末）", "独立数式"],
                    ["@a / @b / @g / @t", "α / β / γ / θ"],
                    ["sq / //", "平方根 / 分数"], ["x34 / sr / cb", "x の添字 34 / 2 乗 / 3 乗"],
                    ["dint / lim", "定積分 / 極限"], ["rm / bf / cal", "立体 / 太字 / カリグラフィー"],
                    ["pmat / bmat", "丸括弧 / 角括弧付きの行列"], ["cases", "場合分け"],
                  ].map(([trigger, expansion]) => `<tr><th scope="row"><code>${trigger}</code></th><td>${expansion}</td></tr>`).join("")}
                </tbody>
              </table>
              <h3>数式内で範囲を選んで押す</h3>
              <ul class="math-guide-keys">
                <li><kbd>S</kbd> 平方根、<kbd>U</kbd> / <kbd>O</kbd> 下・上ブレース</li>
                <li><kbd>B</kbd> 下付き注記、<kbd>C</kbd> 取り消し線、<kbd>K</kbd> 値付き取り消し線</li>
              </ul>
            </section>
          </div>
        </header>
        <div id="save-error" class="save-error" role="alert" hidden><span id="save-error-message"></span><button data-action="retry-save">再試行</button></div>
        <section id="workspace" class="workspace">
          <aside id="tabs" class="tabs-panel" aria-label="タブとフォルダ">
            <div class="panel-resize-handle" data-resize-panel="tabs" title="ドラッグでタブの幅を変更" aria-hidden="true"></div>
            <section class="tabs-section" aria-labelledby="tabs-heading">
              <header class="tabs-header">
                <h2 id="tabs-heading">タブ</h2>
                <button type="button" data-action="new-tab" class="icon-button sidebar-icon" aria-label="新しいタブで新規" title="新しいタブで新規（Ctrl+Shift+N）">${NEW_FILE_ICON}</button>
              </header>
              <div id="tab-list" role="tablist" aria-labelledby="tabs-heading" aria-orientation="vertical"></div>
            </section>
            <div class="sidebar-divider" role="separator" aria-label="タブとワークスペースの境界" aria-orientation="horizontal" tabindex="0"></div>
            <section id="files" class="files-section" aria-labelledby="files-heading">
              <header class="tabs-header">
                <h2 id="files-heading">ワークスペース</h2>
                <div class="file-tree-actions">
                  <button type="button" id="choose-folder" class="icon-button sidebar-icon" aria-label="フォルダを開く" title="フォルダを開く">${OPEN_FOLDER_ICON}</button>
                  <button type="button" id="create-tree-file" class="icon-button sidebar-icon" aria-label="新しいファイルを作成" title="新しいファイルを作成">${NEW_FILE_ICON}</button>
                  <button type="button" id="create-tree-folder" class="icon-button sidebar-icon" aria-label="新しいフォルダを作成" title="新しいフォルダを作成">${NEW_FOLDER_ICON}</button>
                </div>
              </header>
              <form class="file-tree-form" hidden>
                <fieldset>
                  <span id="file-tree-place"></span>
                  <input autocomplete="off" required />
                  <button type="submit">作成</button>
                  <button type="button">キャンセル</button>
                </fieldset>
              </form>
              <p id="file-tree-notice" class="file-tree-notice" role="status"></p>
              <div class="file-tree-scroll">
                <ul id="file-tree"></ul>
              </div>
              <div id="file-tree-menu" class="popover file-tree-menu" role="menu" aria-label="ファイルとフォルダの操作" hidden>
                <button type="button" role="menuitem" data-tree-command="delete">削除</button>
                <button type="button" role="menuitem" data-tree-command="exclude">ワークスペースから削除</button>
              </div>
            </section>
          </aside>
          <section id="editor" class="editor-host" aria-label="Markdown編集欄">
            <div id="empty-hint" class="empty-hint"><p>ここから書き始める</p></div>
            <section id="no-document" class="no-document" hidden>
              <div class="no-document-actions">
                <button type="button" class="primary" data-action="new">新規作成</button>
                <button type="button" data-action="open">ファイルを開く</button>
              </div>
            </section>
          </section>
          <aside id="outline" class="outline-panel" aria-label="目次" hidden>
            <div class="panel-resize-handle" data-resize-panel="outline" title="ドラッグで目次の幅を変更" aria-hidden="true"></div>
            <header class="outline-header">
              <h2>目次</h2>
              <div class="outline-width-actions">
                <button type="button" data-action="outline-expand" aria-label="目次を広げる">&lt;</button>
                <button type="button" data-action="outline-shrink" aria-label="目次を狭める">&gt;</button>
              </div>
            </header>
            <nav id="outline-list" class="outline-list" aria-label="文書の見出し"></nav>
          </aside>
        </section>
        <footer class="statusbar" aria-label="文書情報"><span id="cursor-position">1行 1列</span><span id="status">0 文字 / 0 語</span><span id="navigation-status" role="status"></span></footer>
      </main>
      <article id="print-root" class="print-root" aria-hidden="true"></article>
      <dialog id="image-dialog" class="image-dialog">
        <button class="dialog-close" data-action="close-image" aria-label="閉じる">×</button>
        <img id="preview-image" alt="Markdown画像プレビュー" />
      </dialog>
      <dialog id="settings-dialog" class="settings-dialog" aria-labelledby="settings-heading">
        <h2 id="settings-heading">設定</h2>
        <div class="settings-fields">
          <div class="settings-field">
            <label for="hotkey-input">ホットキー</label>
            <form id="hotkey-form" class="hotkey-controls">
              <input id="hotkey-input" autocomplete="off" placeholder="Ctrl+Alt+M" />
              <button type="submit" class="primary">適用</button>
            </form>
            <p id="hotkey-status" class="diagnostic" role="status"></p>
          </div>
          <div class="settings-field">
            <label for="theme-select">テーマ</label>
            <select id="theme-select">
              <option value="light">ホワイト</option>
              <option value="dark">ダーク</option>
            </select>
          </div>
        </div>
        <div class="dialog-actions">
          <form method="dialog"><button>閉じる</button></form>
        </div>
      </dialog>
      <dialog id="command-palette" class="command-palette" aria-labelledby="command-palette-heading">
        <header>
          <h2 id="command-palette-heading">コマンドパレット</h2>
          <form method="dialog"><button>閉じる</button></form>
        </header>
        <input id="command-query" type="text" autocomplete="off" aria-label="操作を検索"
          role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="command-results"
          placeholder="操作名やショートカットを入力" />
        <ul id="command-results" role="listbox" aria-label="検索結果"></ul>
        <p id="command-empty" role="status" hidden>該当する操作はありません。</p>
      </dialog>
    `;
  }

  private bindActions(): void {
    this.bindPanelResize("tabs");
    this.bindPanelResize("outline");
    this.bindSidebarDivider();
    this.bindTheme();
    this.required<HTMLFormElement>("#hotkey-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.runAction("apply-hotkey");
    });
    this.root.addEventListener(
      "keydown",
      (event) => {
        if (event.target instanceof HTMLElement && event.target.closest("dialog")) {
          if (!this.operationPending && !this.exitLocked) void this.handleShortcut(event);
          return;
        }
        if (this.handleMenuKey(event)) return;
        if (this.handleTabShortcut(event)) return;
        this.handleOutlineNavigationShortcut(event);
        this.handlePanelWidthShortcut(event);
        if (!event.defaultPrevented && !this.operationPending && !this.exitLocked) {
          void this.handleShortcut(event);
          if (event.defaultPrevented) event.stopPropagation();
        }
      },
      { capture: true },
    );
    this.required("#tab-list").addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest(".tab-close")) return;
      const row = (event.target as HTMLElement).closest<HTMLElement>("[data-tab-id]");
      const tab = this.tabs.find((candidate) => candidate.id === row?.dataset.tabId);
      if (tab && this.initialized && !this.operationPending && !this.exitLocked) void this.dragTab(tab);
    });
    this.root.addEventListener("keyup", (event) => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        this.resetOutlineNavigationHold();
      }
    });
    window.addEventListener("blur", () => this.resetOutlineNavigationHold());
    window.addEventListener("resize", () => { if (this.root.isConnected) this.updateTabPanel(); });
    this.root.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const tabRow = target.closest<HTMLElement>("[data-tab-id]");
      if (tabRow) {
        const tab = this.tabs.find((candidate) => candidate.id === tabRow.dataset.tabId);
        if (tab && !this.operationPending && !this.exitLocked) {
          if (target.closest(".tab-close")) void this.performOperation(() => this.closeTab(tab));
          else this.selectTab(tab);
        }
        return;
      }
      const outlineToggle = (
        event.target as HTMLElement
      ).closest<HTMLButtonElement>("button[data-outline-toggle-key]");
      if (outlineToggle) {
        this.toggleOutlineBranch(outlineToggle);
        return;
      }
      const heading = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "button[data-heading-position]",
      );
      if (heading) {
        if (this.outlineNavigationActive) {
          this.selectOutlineButton(heading, false);
        }
        navigateToHeading(
          this.editor,
          Number(heading.dataset.headingPosition),
        );
        return;
      }
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "button[data-action]",
      );
      if (!button) {
        return;
      }
      void this.runAction(button.dataset.action ?? "");
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.transferring && this.transferSubmitted) {
        event.preventDefault();
        void backend.cancelTransfer(this.transferring.id);
        return;
      }
      if (this.root.isConnected && !event.defaultPrevented && !this.operationPending && !this.exitLocked) void this.handleShortcut(event);
    });
    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      const menu = this.required("#more-menu");
      const trigger = this.required<HTMLButtonElement>(
        "button[data-action='more']",
      );
      if (
        menu.hidden ||
        menu.contains(target) ||
        trigger.contains(target)
      ) {
        return;
      }
      this.hideMoreMenu();
    });
  }

  private async runAction(action: string): Promise<void> {
    if (this.operationPending || this.exitLocked) return;
    if (!this.activeTab && DOCUMENT_ACTIONS.has(action)) return;
    if (this.activeTab?.editor.state.readOnly && EDIT_ACTIONS.has(action)) return;
    if (action === "shortcuts" || action === "math-help" || action === "commands") {
      this.showMenuPage(action);
      this.menuButtons()[0]?.focus();
      return;
    }
    if (action !== "more" && !this.required("#more-menu").hidden) {
      this.hideMoreMenu(action === "settings");
      if (action !== "settings") this.focusEditor();
    }
    const actions: Record<string, () => void | Promise<void>> = {
      new: () => this.performOperation(() => this.newDocument()),
      open: () => this.performOperation(() => this.openDocument()),
      "new-tab": () => this.performOperation(() => this.newTab()),
      "open-tab": () => this.performOperation(() => this.openDocument(true)),
      "close-tab": () => this.performOperation(() => this.closeTab()),
      save: async () => { await this.saveDocument(false); },
      "save-as": async () => { await this.saveDocument(true); },
      "retry-save": async () => { await this.saveDocument(false); },
      rename: () => this.performOperation(() => this.renameDocument()),
      reveal: () => this.revealDocument(),
      "export-pdf": () => this.performOperation(() => this.exportPdf()),
      undo: () => { undo(this.editor); this.focusEditor(); },
      redo: () => { redo(this.editor); this.focusEditor(); },
      search: () => { toggleSearchPanel(this.editor); },
      "insert-table": () => this.insertTable(),
      bold: () => this.wrapSelection("**"),
      italic: () => this.wrapSelection("*"),
      strike: () => this.wrapSelection("~~"),
      preview: () => this.togglePreviewOnly(),
      opacity: () => this.toggleOpacity(),
      hide: () => backend.hideWindow(),
      settings: () => this.showSettings(),
      "apply-hotkey": () => this.applyHotkey(),
      "toggle-tabs": () => this.togglePanel("tabs"),
      "toggle-outline": () => this.togglePanel("outline"),
      "window-minimize": () => getCurrentWindow().minimize(),
      "window-maximize": () => getCurrentWindow().toggleMaximize(),
      "window-close": () => getCurrentWindow().close(),
      exit: () => this.exitWithConfirmation(),
      more: () => this.toggleMoreMenu(),
      "outline-expand": () => this.updateOutlineWidth(OUTLINE_WIDTH_STEP),
      "outline-shrink": () => this.updateOutlineWidth(-OUTLINE_WIDTH_STEP),
      "close-image": () => this.imageDialog.close(),
    };
    await actions[action]?.();
  }

  private async handleShortcut(event: KeyboardEvent): Promise<void> {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.isComposing) {
      return;
    }
    const key = event.key.toLowerCase();
    if (event.shiftKey && key === "p") {
      event.preventDefault();
      if (!event.repeat && !this.root.querySelector("dialog[open]")) {
        if (!this.required("#more-menu").hidden) this.hideMoreMenu(true);
        this.commandPalette.show(this.paletteCommands());
      }
      return;
    }
    if (event.target instanceof HTMLElement && event.target.closest("dialog, input, textarea, select")) return;
    if (!this.activeTab && DOCUMENT_SHORTCUTS.has(key)) {
      event.preventDefault();
      return;
    }
    if (key === "l" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) {
        this.toggleOutlineNavigation();
      }
    } else if (key === "m" && !event.shiftKey) {
      event.preventDefault();
      this.togglePreviewOnly();
    } else if (key === "q") {
      event.preventDefault();
      await backend.hideWindow();
    } else if (key === "s" && event.shiftKey) {
      event.preventDefault();
      await this.saveDocument(true);
    } else if (key === "s") {
      event.preventDefault();
      await this.saveDocument(false);
    } else if (key === "o" && !event.shiftKey) {
      event.preventDefault();
      await this.performOperation(() => this.openDocument());
    } else if (key === "h" && !event.shiftKey) {
      event.preventDefault();
      await this.toggleOpacity();
    } else if (key === "n") {
      event.preventDefault();
      await this.performOperation(() => this.newDocument());
    } else if (key === "r" && !event.shiftKey) {
      event.preventDefault();
      await this.performOperation(() => this.renameDocument());
    } else if (key === "e" && !event.shiftKey) {
      event.preventDefault();
      await this.revealDocument();
    } else if (key === "p" && !event.shiftKey) {
      event.preventDefault();
      await this.performOperation(() => this.exportPdf());
    } else if (key === "x" && !event.shiftKey) {
      event.preventDefault();
      this.wrapSelection("~~");
    } else if (key === "b") {
      event.preventDefault();
      this.wrapSelection("**");
    } else if (key === "i") {
      event.preventDefault();
      this.wrapSelection("*");
    } else if (key === "t") {
      event.preventDefault();
      this.insertTable();
    }
  }

  private paletteCommands(): PaletteCommand[] {
    const editable = this.activeTab && !this.activeTab.editor.state.readOnly;
    const commands: PaletteCommand[] = [
      { action: "new", label: "新規作成", shortcut: "Ctrl+N" },
      { action: "open", label: "ファイルを開く", shortcut: "Ctrl+O" },
      { action: "new-tab", label: "新しいタブで新規", shortcut: "Ctrl+Shift+N" },
      { action: "open-tab", label: "新しいタブで開く", shortcut: "Ctrl+Shift+O" },
      { action: "close-tab", label: "タブを閉じる", shortcut: "Ctrl+D" },
      { action: "save", label: "保存", shortcut: "Ctrl+S" },
      { action: "save-as", label: "名前を付けて保存", shortcut: "Ctrl+Shift+S" },
      { action: "rename", label: "ファイル名を変更", shortcut: "Ctrl+R" },
      { action: "reveal", label: "保存先を開く", shortcut: "Ctrl+E" },
      { action: "export-pdf", label: "PDFへ書き出す", shortcut: "Ctrl+P" },
      { action: "search", label: "文書内を検索", shortcut: "Ctrl+F" },
      { action: "undo", label: "元に戻す", shortcut: "Ctrl+Z" },
      { action: "redo", label: "やり直す", shortcut: "Ctrl+Y" },
      { action: "insert-table", label: "表を挿入", shortcut: "Ctrl+T" },
      { action: "bold", label: "太字", shortcut: "Ctrl+B" },
      { action: "italic", label: "斜体", shortcut: "Ctrl+I" },
      { action: "strike", label: "取り消し線", shortcut: "Ctrl+X" },
      { action: "preview", label: editable ? "閲覧モードに切り替える" : "編集モードに切り替える", shortcut: "Ctrl+M" },
      { action: "toggle-tabs", label: "タブとワークスペースを開く / 閉じる" },
      { action: "toggle-outline", label: "目次を開く / 閉じる" },
      { action: "opacity", label: "半透明表示を切り替える", shortcut: "Ctrl+H" },
      { action: "settings", label: "設定" },
      { action: "hide", label: "待機状態へ戻す", shortcut: "Ctrl+Q" },
      { action: "exit", label: "完全に終了", shortcut: "Alt+F4" },
    ];
    return commands.filter(({ action }) =>
      (this.activeTab || !DOCUMENT_ACTIONS.has(action)) &&
      (editable || !EDIT_ACTIONS.has(action)) &&
      (this.currentPath || action !== "reveal"),
    );
  }

  private handlePanelWidthShortcut(event: KeyboardEvent): void {
    if (
      (!this.tabsNavigationActive && !this.outlineNavigationActive) ||
      !event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.metaKey ||
      (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
    ) {
      return;
    }
    if (
      event.target instanceof HTMLElement &&
      event.target.matches("input, textarea, select")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (this.tabsNavigationActive) {
      this.updateTabsWidth(
        event.key === "ArrowRight" ? OUTLINE_WIDTH_STEP : -OUTLINE_WIDTH_STEP,
      );
      return;
    }
    this.updateOutlineWidth(
      event.key === "ArrowLeft" ? OUTLINE_WIDTH_STEP : -OUTLINE_WIDTH_STEP,
    );
  }

  private handleOutlineNavigationShortcut(event: KeyboardEvent): void {
    if (
      !this.outlineNavigationActive ||
      !event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.metaKey ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const now = Date.now();
    if (
      !event.repeat ||
      !this.outlineNavigationHold ||
      this.outlineNavigationHold.key !== event.key
    ) {
      this.outlineNavigationHold = { key: event.key, startedAt: now };
    }
    const elapsed = now - this.outlineNavigationHold.startedAt;
    const distance = elapsed >= 1_200 ? 4 : elapsed >= 600 ? 2 : 1;
    this.moveOutlineSelection(event.key === "ArrowDown" ? distance : -distance);
  }

  private async newDocument(): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return this.newTab();
    if (!(await this.confirmDiscardOrSave())) {
      return;
    }
    if (this.initialized) await backend.clearDocument(tab.id);
    tab.workspaceFile = false;
    this.setDocument("", null);
  }

  private async openDocument(newTab = false): Promise<void> {
    const selected = await open({
      multiple: true,
      directory: false,
      filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }],
    });
    const paths = typeof selected === "string" ? [selected] : selected ?? [];
    for (const path of paths) {
      await this.openRequestedPath(path, newTab || !this.isReusableEmptyTab(this.activeTab));
    }
  }

  private isReusableEmptyTab(tab: DocumentTab | null): tab is DocumentTab {
    return Boolean(tab && tab.path === null && !tab.revision.dirty && tab.editor.state.doc.length === 0);
  }

  private localTabForPath(path: string): DocumentTab | undefined {
    const requested = normalizedPath(path);
    return this.tabs.find((tab) => tab.path && normalizedPath(tab.path) === requested);
  }

  private async openRequestedPath(path: string, newTab = false, fromWorkspace = false): Promise<DocumentTab | null> {
    try {
      let local = this.localTabForPath(path);
      if (!local && this.initialized) {
        const existing = await backend.focusExisting(path);
        if (existing && existing.windowLabel !== this.windowLabel) return null;
        if (existing) local = this.tabs.find((tab) => tab.id === existing.documentId);
      }
      if (local) {
        if (!fromWorkspace) local.workspaceFile = false;
        this.selectTab(local);
        return local;
      }
      const workspaceTab = fromWorkspace ? this.tabs.find((candidate) => candidate.workspaceFile) : undefined;
      if (workspaceTab) {
        if (workspaceTab.saving) await workspaceTab.saving;
        if (workspaceTab.revision.dirty && !await this.saveDocument(false, workspaceTab)) return null;
      }
      const available = workspaceTab ?? (!fromWorkspace && !newTab && this.isReusableEmptyTab(this.activeTab)
        ? this.activeTab : undefined);
      const tab = available ?? this.createTab(undefined, fromWorkspace);
      try {
        if (!available && this.initialized) await backend.registerDocument(tab.id);
        const payload = await backend.openDocument(path, tab.id);
        this.selectTab(tab);
        this.loadPayload(payload);
        return tab;
      } catch (error) {
        if (!available) {
          if (this.initialized) {
            await backend.releaseDocument(tab.id).catch(() => undefined);
          }
          this.removeTab(tab);
        }
        throw error;
      }
    } catch (error) {
      await this.showError("ファイルを開けませんでした", error);
      return null;
    }
  }

  private saveDocument(saveAs: boolean, tab = this.activeTab): Promise<boolean> {
    if (!tab) return Promise.resolve(false);
    if (tab.saving) return tab.saving;
    const pending = this.saveTab(tab, saveAs);
    tab.saving = pending;
    void pending.finally(() => { tab.saving = null; });
    return pending;
  }

  private async saveTab(tab: DocumentTab, saveAs: boolean): Promise<boolean> {
    this.cancelAutoSave(tab);
    let requestedPath = tab.path ?? undefined;
    try {
      if (saveAs || !tab.path) {
        const selected = await save({
          defaultPath: tab.path ?? "無題.md",
          filters: [{ name: "Markdown", extensions: ["md"] }],
        });
        if (typeof selected !== "string") {
          this.scheduleAutoSave(tab);
          return false;
        }
        requestedPath = selected;
      }
      tab.savePending = true;
      this.updateSaveStatus();
      const result = await backend.saveDocument(tab.editor.state.doc.toString(), tab.revision.current, requestedPath, tab.id);
      if (result.path !== tab.path) this.fileTree.refreshForFile(result.path);
      tab.path = result.path;
      if (tab.workspaceFile && !this.fileTree.containsFile(tab.path)) tab.workspaceFile = false;
      tab.saveError = null;
      const accepted = tab.revision.acceptSavedRevision(result.revision);
      this.updateTitle();
      if (!accepted) this.scheduleAutoSave(tab);
      return accepted;
    } catch (error) {
      tab.savePending = false;
      tab.saveError = error instanceof Error ? error.message : String(error);
      this.updateSaveStatus();
      await this.showError("保存できませんでした", error);
      return false;
    } finally {
      tab.savePending = false;
      this.updateSaveStatus();
    }
  }

  private scheduleAutoSave(tab = this.activeTab): void {
    this.cancelAutoSave(tab);
    if (!tab?.path || !tab.revision.dirty || this.exitLocked || this.transferring === tab) return;
    tab.timer = window.setTimeout(() => {
      tab.timer = undefined;
      if (tab.saving) this.scheduleAutoSave(tab);
      else void this.saveDocument(false, tab);
    }, AUTO_SAVE_DELAY_MS);
  }

  private cancelAutoSave(tab = this.activeTab): void {
    if (!tab) return;
    if (tab.timer !== undefined) window.clearTimeout(tab.timer);
    tab.timer = undefined;
  }

  private async renameDocument(): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return;
    this.cancelAutoSave(tab);
    if (tab.saving) await tab.saving;
    if (!tab.path && !(await this.saveDocument(true, tab))) {
      return;
    }
    const name = window.prompt(
      "新しいファイル名を入力してください。",
      fileName(this.currentPath),
    );
    if (!name) {
      return;
    }
    try {
      const payload = await backend.renameDocument(name, tab.id);
      if (tab.path) this.fileTree.refreshForFile(tab.path);
      tab.path = payload.path;
      if (tab.workspaceFile && !this.fileTree.containsFile(tab.path)) tab.workspaceFile = false;
      this.updateTitle();
    } catch (error) {
      await this.showError("名前を変更できませんでした", error);
    }
  }

  private async revealDocument(): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return;
    if (!this.currentPath) {
      await message("先にMarkdownファイルを保存してください。", {
        title: DEFAULT_TITLE,
        kind: "info",
      });
      return;
    }
    try {
      await backend.revealDocument(tab.id);
    } catch (error) {
      await this.showError("保存先を開けませんでした", error);
    }
  }

  private async exportPdf(): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return;
    if (this.revision.dirty || !this.currentPath) {
      if (!(await this.saveDocument(false))) {
        return;
      }
    }
    try {
      const target = await backend.pdfTarget(tab.id);
      if (
        target.exists &&
        !(await ask("同名のPDFを上書きしますか？", {
          title: DEFAULT_TITLE,
          kind: "warning",
          okLabel: "上書き",
          cancelLabel: "キャンセル",
        }))
      ) {
        return;
      }
      const printRoot = this.required<HTMLElement>("#print-root");
      const { preparePrintDocument } = await import("./print");
      await preparePrintDocument(
        tab.editor.state.doc.toString(),
        printRoot,
        (path) => backend.localImageData(path, tab.id),
      );
      const result = await invokeWithBackendPayload<PdfExportCompleted>(
        "pdf-export-completed",
        60_000,
        () => backend.exportPdf(target.path, tab.id),
      );
      if (!result.success) {
        throw new Error(result.error ?? "PDF出力に失敗しました。");
      }
      await backend.openPdf(result.outputPath, tab.id);
    } catch (error) {
      await this.showError("PDFへ書き出せませんでした", error);
    }
  }

  private async confirmDiscardOrSave(): Promise<boolean> {
    if (this.activeTab?.saving) await this.activeTab.saving;
    this.cancelAutoSave();
    if (!this.revision.dirty) {
      return true;
    }
    const shouldSave = await ask("変更内容を保存しますか？", {
      title: DEFAULT_TITLE,
      kind: "warning",
      okLabel: "保存",
      cancelLabel: "保存しない",
    });
    if (!shouldSave) {
      return ask("変更内容を保存せずに続けますか？", {
        title: DEFAULT_TITLE,
        kind: "warning",
        okLabel: "保存せずに続行",
        cancelLabel: "キャンセル",
      });
    }
    return this.saveDocument(false);
  }

  private async exitWithConfirmation(): Promise<void> {
    try { await backend.confirmExit(); }
    catch (error) { await this.showError("終了できませんでした", error); }
  }

  private async checkExit(): Promise<void> {
    let accepted = false;
    const activeBeforeExit = this.activeTab;
    try {
      if (this.operationPending || this.transferring) return;
      for (const tab of this.tabs) {
        this.selectTab(tab);
        if (!(await this.confirmDiscardOrSave())) return;
      }
      accepted = true;
    } finally {
      this.selectTab(activeBeforeExit);
      try {
        await backend.exitResponse(
          accepted,
          accepted ? this.sessionSnapshot(activeBeforeExit?.id ?? null) : null,
        );
      } catch (error) {
        await this.showError("終了できませんでした", error);
      }
    }
  }

  private sessionSnapshot(activeTabId = this.activeTab?.id ?? null): WindowSession {
    const savedTabs = this.tabs.filter(
      (tab): tab is DocumentTab & { path: string } =>
        tab.path !== null && (!tab.workspaceFile || this.fileTree.containsFile(tab.path)),
    );
    const selected = savedTabs.findIndex((tab) => tab.id === activeTabId);
    const firstVisible = savedTabs.findIndex((tab) => !tab.workspaceFile);
    const activeTab = selected >= 0 ? selected :
      activeTabId === null ? null : savedTabs.length === 0 ? 0 : firstVisible >= 0 ? firstVisible : null;
    const fileTree = this.fileTree.snapshot();
    return {
      tabs: savedTabs.map((tab) => ({
        path: tab.path,
        preview: tab.editor.state.readOnly,
        ...(tab.workspaceFile ? { workspace: true } : {}),
      })),
      activeTab,
      ...(fileTree ? { fileTree } : {}),
    };
  }

  private setDocument(content: string, path: string | null, tab = this.documentTab): void {
    this.cancelAutoSave(tab);
    this.suppressChanges = true;
    try { replaceDocument(tab.editor, content); }
    finally { this.suppressChanges = false; }
    tab.path = path;
    tab.revision.reset();
    tab.saveError = null;
    tab.collapsed.clear();
    if (this.activeTab === tab) {
      this.updateTitle();
      this.updateDocumentSummary(content);
      this.updateEmptyHint();
    }
  }

  private loadPayload(payload: DocumentPayload): void {
    this.setDocument(payload.content, payload.path);
  }

  private updateTitle(): void {
    const tab = this.activeTab;
    const dirtyMarker = tab?.revision.dirty ? "● " : "";
    const name = tab ? fileName(tab.path) : DEFAULT_TITLE;
    this.title.textContent = `${dirtyMarker}${name}`;
    this.title.title = this.currentPath ?? name;
    document.title = tab ? `${dirtyMarker}${name} — ${DEFAULT_TITLE}` : DEFAULT_TITLE;
    this.fileTree.setActiveFile(tab?.workspaceFile ? tab.path : null);
    this.renderTabs();
    this.updateSaveStatus();
  }

  private updateSaveStatus(): void {
    const tab = this.activeTab;
    const status = this.required("#save-status");
    const error = this.required("#save-error");
    status.hidden = !tab;
    if (!tab) {
      error.hidden = true;
      this.required("#save-error-message").textContent = "";
      return;
    }
    const state = tab.savePending ? "saving" : tab.saveError ? "error" : !tab.path || tab.revision.dirty ? "unsaved" : "saved";
    const label = state === "saving" ? "保存中" : state === "error" ? "保存失敗" : state === "saved" ? "保存済み" : tab.path ? "未保存" : "未保存 · 初回保存";
    const statusLabel = status.querySelector(".visually-hidden")!;
    if (statusLabel.textContent !== label) statusLabel.textContent = label;
    const paths = {
      saved: "M4 12l5 5L20 6",
      unsaved: "M6 3h12v18H6zM9 7h6M9 11h6M9 15h3",
      saving: "M20 8a8 8 0 1 0 0 8M20 3v5h-5M12 7v5l3 2",
      error: "M12 3 2 21h20L12 3ZM12 9v5M12 17v1",
    };
    status.querySelector("path")!.setAttribute("d", paths[state]);
    status.dataset.state = state;
    status.title = `${label}：${!tab.path ? "Ctrl+Sで保存先を選んでください" : tab.saveError ?? tab.path}`;
    error.hidden = !tab.saveError;
    const errorMessage = this.required("#save-error-message");
    const errorText = tab.saveError ? `保存できませんでした：${tab.saveError}` : "";
    if (errorMessage.textContent !== errorText) errorMessage.textContent = errorText;
    const retry = this.required<HTMLButtonElement>("button[data-action='retry-save']");
    retry.disabled = tab.savePending;
    retry.textContent = tab.savePending ? "保存中…" : "再試行";
  }

  private updateEmptyHint(): void {
    this.required("#empty-hint").hidden = this.activeTab?.editor.state.doc.length !== 0;
  }

  private updateDocumentSummary(content: string): void {
    const counts = documentCounts(content);
    this.status.textContent = `${counts.characters.toLocaleString()} 文字 / ${counts.words.toLocaleString()} 語`;
    const head = this.editor.state.selection.main.head;
    const line = this.editor.state.doc.lineAt(head);
    this.cursorPosition.textContent = `${line.number}行 ${head - line.from + 1}列`;
    const tab = this.activeTab;
    requestCompleteOutline(this.editor, (headings) => {
      if (this.activeTab === tab) this.renderOutline(headings);
    });
  }

  private renderOutline(headings: OutlineHeading[]): void {
    const tree = buildOutlineTree(headings);
    const validKeys = new Set<string>();
    const collectKeys = (nodes: readonly OutlineNode[]): void => {
      for (const node of nodes) {
        validKeys.add(node.key);
        collectKeys(node.children);
      }
    };
    collectKeys(tree);
    for (const key of this.collapsedOutlineKeys) {
      if (!validKeys.has(key)) {
        this.collapsedOutlineKeys.delete(key);
      }
    }
    this.outlineList.replaceChildren(...this.renderOutlineNodes(tree));
    const hasOutline = headings.length > 0;
    this.outline.hidden = this.outlineVisible === false || (!hasOutline && this.outlineVisible !== true);
    this.workspace.classList.toggle("has-outline", !this.outline.hidden);
    this.updateTabPanel();
    if (!hasOutline && this.outlineNavigationActive) {
      this.stopOutlineNavigation();
    } else if (hasOutline && this.outlineNavigationActive) {
      this.refreshOutlineNavigationSelection();
    }
  }

  private renderOutlineNodes(nodes: readonly OutlineNode[]): HTMLElement[] {
    return nodes.map((node) => {
      const container = document.createElement("div");
      container.className = "outline-node";

      const row = document.createElement("div");
      row.className = "outline-row";

      const canCollapse = node.level <= 3 && node.children.length > 0;
      if (canCollapse) {
        const toggle = document.createElement("button");
        const collapsed = this.collapsedOutlineKeys.has(node.key);
        toggle.type = "button";
        toggle.className = "outline-toggle";
        toggle.dataset.outlineToggleKey = node.key;
        toggle.dataset.outlineLabel = node.label;
        toggle.setAttribute("aria-expanded", String(!collapsed));
        toggle.setAttribute(
          "aria-label",
          `${node.label}の配下を${collapsed ? "開く" : "閉じる"}`,
        );
        toggle.textContent = collapsed ? ">" : "⌄";
        row.append(toggle);
      } else {
        const spacer = document.createElement("span");
        spacer.className = "outline-toggle-spacer";
        spacer.setAttribute("aria-hidden", "true");
        row.append(spacer);
      }

      const button = document.createElement("button");
      button.type = "button";
      button.className = "outline-item";
      button.append(renderOutlineLabel(node.label));
      button.dataset.headingPosition = String(node.position);
      button.dataset.outlineKey = node.key;
      button.title = node.label;
      row.append(button);
      container.append(row);

      if (node.children.length > 0) {
        const children = document.createElement("div");
        children.className = "outline-children";
        children.hidden = this.collapsedOutlineKeys.has(node.key);
        children.append(...this.renderOutlineNodes(node.children));
        container.append(children);
      }
      return container;
    });
  }

  private toggleOutlineBranch(toggle: HTMLButtonElement): void {
    const key = toggle.dataset.outlineToggleKey;
    const children = toggle
      .closest<HTMLElement>(".outline-node")
      ?.querySelector<HTMLElement>(":scope > .outline-children");
    if (!key || !children) {
      return;
    }
    const collapsed = !children.hidden;
    children.hidden = collapsed;
    toggle.textContent = collapsed ? ">" : "⌄";
    toggle.setAttribute("aria-expanded", String(!collapsed));
    const label = toggle.dataset.outlineLabel ?? "目次項目";
    toggle.setAttribute(
      "aria-label",
      `${label}の配下を${collapsed ? "開く" : "閉じる"}`,
    );
    if (collapsed) {
      this.collapsedOutlineKeys.add(key);
    } else {
      this.collapsedOutlineKeys.delete(key);
    }
    if (this.outlineNavigationActive) {
      this.refreshOutlineNavigationSelection();
    }
  }

  private toggleOutlineNavigation(): void {
    this.stopTabNavigation();
    if (this.outlineNavigationActive) {
      this.stopOutlineNavigation();
      return;
    }
    const [first] = this.visibleOutlineButtons();
    if (!first) {
      return;
    }
    this.outlineNavigationActive = true;
    this.outlineVisible = true;
    if (window.innerWidth < 1200) this.tabsVisible = false;
    this.outline.hidden = false;
    this.workspace.classList.add("has-outline");
    this.outline.classList.add("outline-navigation-active");
    this.updateTabPanel();
    this.selectOutlineButton(first, true);
  }

  private stopOutlineNavigation(): void {
    if (this.outlineNavigationActive && this.outlineVisible !== false) this.outlineVisible = null;
    this.outlineNavigationActive = false;
    this.selectedOutlineKey = null;
    this.outline.classList.remove("outline-navigation-active");
    this.resetOutlineNavigationHold();
    this.applyOutlineSelectionState();
    this.updatePanelControls();
    this.focusEditor();
  }

  private moveOutlineSelection(offset: number): void {
    const buttons = this.visibleOutlineButtons();
    if (buttons.length === 0) {
      this.stopOutlineNavigation();
      return;
    }
    const selectedIndex = buttons.findIndex(
      (button) => button.dataset.outlineKey === this.selectedOutlineKey,
    );
    const currentIndex = selectedIndex >= 0 ? selectedIndex : 0;
    const nextIndex = Math.min(
      buttons.length - 1,
      Math.max(0, currentIndex + offset),
    );
    this.selectOutlineButton(buttons[nextIndex]!, true);
  }

  private refreshOutlineNavigationSelection(): void {
    const buttons = this.visibleOutlineButtons();
    const selected = buttons.find(
      (button) => button.dataset.outlineKey === this.selectedOutlineKey,
    );
    this.selectedOutlineKey = (selected ?? buttons[0])?.dataset.outlineKey ?? null;
    this.applyOutlineSelectionState();
  }

  private selectOutlineButton(
    button: HTMLButtonElement,
    navigate: boolean,
  ): void {
    this.selectedOutlineKey = button.dataset.outlineKey ?? null;
    this.applyOutlineSelectionState();
    this.scrollOutlineButtonIntoView(button);
    if (navigate) {
      navigateToHeading(
        this.editor,
        Number(button.dataset.headingPosition),
      );
    }
  }

  private scrollOutlineButtonIntoView(button: HTMLButtonElement): void {
    const listBounds = this.outlineList.getBoundingClientRect();
    const buttonBounds = button.getBoundingClientRect();
    if (buttonBounds.top < listBounds.top) {
      this.outlineList.scrollTop -= listBounds.top - buttonBounds.top;
    } else if (buttonBounds.bottom > listBounds.bottom) {
      this.outlineList.scrollTop += buttonBounds.bottom - listBounds.bottom;
    }
  }

  private applyOutlineSelectionState(): void {
    for (const button of this.outlineList.querySelectorAll<HTMLButtonElement>(
      ".outline-item",
    )) {
      const selected =
        this.outlineNavigationActive &&
        button.dataset.outlineKey === this.selectedOutlineKey;
      button.classList.toggle("outline-item-selected", selected);
      if (selected) {
        button.setAttribute("aria-current", "location");
      } else {
        button.removeAttribute("aria-current");
      }
    }
  }

  private visibleOutlineButtons(): HTMLButtonElement[] {
    return Array.from(
      this.outlineList.querySelectorAll<HTMLButtonElement>(".outline-item"),
    ).filter((button) => {
      let ancestor = button.parentElement;
      while (ancestor && ancestor !== this.outlineList) {
        if (ancestor.hidden) {
          return false;
        }
        ancestor = ancestor.parentElement;
      }
      return true;
    });
  }

  private resetOutlineNavigationHold(): void {
    this.outlineNavigationHold = null;
  }

  private updateTabPanel(): void {
    const fixedOutline = !this.outline.hidden && window.getComputedStyle(this.outline).position !== "absolute"
      ? this.outlineWidth : 0;
    this.workspace.classList.toggle(
      "tabs-auto-collapsed",
      this.workspace.clientWidth - fixedOutline - this.tabsWidth < MIN_EDITOR_WIDTH,
    );
    this.updatePanelControls();
  }

  private updatePanelControls(): void {
    const tabsOpen = this.tabsVisible ?? !this.workspace.classList.contains("tabs-auto-collapsed");
    const outlinePreference = this.activeTab ? this.outlineVisible : false;
    const outlineOpen = outlinePreference ?? (!this.outline.hidden && window.innerWidth >= 1200);
    for (const [panel, open, explicit, shortcut] of [
      ["tabs", tabsOpen, this.tabsVisible, "Ctrl+K"],
      ["outline", outlineOpen, outlinePreference, "Ctrl+L"],
    ] as const) {
      this.workspace.classList.toggle(`${panel}-closed`, explicit === false);
      this.workspace.classList.toggle(`${panel}-open`, explicit === true);
      const element = this.required(`#${panel}`);
      element.toggleAttribute("inert", !open);
      const button = this.required<HTMLButtonElement>(`button[data-action='toggle-${panel}']`);
      button.setAttribute("aria-expanded", String(open));
      const name = panel === "tabs" ? "タブ" : "目次";
      button.title = `${name}を${open ? "閉じる" : "開く"}（${shortcut}で操作）`;
      button.setAttribute("aria-label", button.title);
    }
    this.required("#navigation-status").textContent = this.tabsNavigationActive
      ? "タブを操作中 · Enter / Escで本文へ" : this.outlineNavigationActive ? "目次を操作中 · Ctrl+Lで本文へ" : "";
  }

  private togglePanel(panel: "tabs" | "outline"): void {
    if (panel === "outline" && !this.activeTab) return;
    const button = this.required<HTMLButtonElement>(`button[data-action='toggle-${panel}']`);
    const open = button.getAttribute("aria-expanded") !== "true";
    if (panel === "tabs") {
      this.tabsVisible = open;
      if (!open) this.stopTabNavigation();
      else if (window.innerWidth < 1200) this.outlineVisible = false;
    } else {
      this.outlineVisible = open;
      if (!open) this.stopOutlineNavigation();
      else if (window.innerWidth < 1200) this.tabsVisible = false;
      this.outline.hidden = !open;
      this.workspace.classList.toggle("has-outline", open);
    }
    this.updateTabPanel();
    this.focusEditor();
  }

  private bindSidebarDivider(): void {
    const panel = this.required("#tabs");
    const tabs = this.required(".tabs-section");
    const handle = this.required(".sidebar-divider");
    let drag: { pointerId: number; startY: number; height: number } | null = null;
    const setHeight = (height: number) => {
      const maximum = Math.max(MIN_TABS_SECTION_HEIGHT, panel.clientHeight - MIN_FILE_TREE_HEIGHT);
      panel.style.setProperty("--tabs-section-height", Math.max(MIN_TABS_SECTION_HEIGHT, Math.min(maximum, height)) + "px");
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || drag || this.operationPending || this.exitLocked) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, startY: event.clientY, height: tabs.getBoundingClientRect().height };
      panel.classList.add("sidebar-resizing");
    });
    handle.addEventListener("pointermove", (event) => {
      if (drag?.pointerId === event.pointerId) setHeight(drag.height + event.clientY - drag.startY);
    });
    const finish = () => {
      if (!drag) return;
      const pointerId = drag.pointerId;
      drag = null;
      panel.classList.remove("sidebar-resizing");
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    };
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
      handle.addEventListener(type, (event) => { if (event.pointerId === drag?.pointerId) finish(); });
    }
    window.addEventListener("blur", finish);
    handle.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      setHeight(tabs.getBoundingClientRect().height + (event.key === "ArrowUp" ? -SIDEBAR_RESIZE_STEP : SIDEBAR_RESIZE_STEP));
    });
  }

  private bindPanelResize(panel: "tabs" | "outline"): void {
    const handle = this.required<HTMLElement>(`[data-resize-panel='${panel}']`);
    let drag: { pointerId: number; startX: number; startWidth: number } | null = null;
    const finish = () => {
      if (!drag) return;
      const pointerId = drag.pointerId;
      drag = null;
      this.workspace.classList.remove("panel-resizing");
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || drag || this.operationPending || this.exitLocked) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: panel === "tabs" ? this.tabsWidth : this.outlineWidth };
      this.workspace.classList.add("panel-resizing");
    });
    handle.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const width = drag.startWidth + (event.clientX - drag.startX) * (panel === "tabs" ? 1 : -1);
      if (panel === "tabs") this.updateTabsWidth(width - this.tabsWidth);
      else this.updateOutlineWidth(width - this.outlineWidth);
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
      handle.addEventListener(type, (event) => { if (event.pointerId === drag?.pointerId) finish(); });
    }
    window.addEventListener("blur", finish);
  }

  private updateTabsWidth(delta: number): void {
    this.tabsWidth = Math.min(
      OUTLINE_MAX_WIDTH,
      Math.max(OUTLINE_MIN_WIDTH, this.tabsWidth + delta),
    );
    this.workspace.style.setProperty("--tabs-width", `${this.tabsWidth}px`);
    this.updateTabPanel();
  }

  private updateOutlineWidth(delta: number): void {
    this.outlineWidth = Math.min(
      OUTLINE_MAX_WIDTH,
      Math.max(OUTLINE_MIN_WIDTH, this.outlineWidth + delta),
    );
    this.workspace.style.setProperty(
      "--outline-width",
      `${this.outlineWidth}px`,
    );
    this.required<HTMLButtonElement>(
      "button[data-action='outline-expand']",
    ).disabled = this.outlineWidth >= OUTLINE_MAX_WIDTH;
    this.required<HTMLButtonElement>(
      "button[data-action='outline-shrink']",
    ).disabled = this.outlineWidth <= OUTLINE_MIN_WIDTH;
    this.updateTabPanel();
  }

  private async handleControlClick(position: number): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return;
    const target = markdownTargetAt(tab.editor.state, position);
    if (!target) {
      return;
    }
    if (!target.image) {
      try {
        await backend.openExternalUrl(target.target);
      } catch (error) {
        await this.showError("リンクを開けませんでした", error);
      }
      return;
    }
    if (/^https?:\/\//i.test(target.target)) {
      await message("外部画像URLは取得しません。", {
        title: DEFAULT_TITLE,
        kind: "warning",
      });
      return;
    }
    try {
      this.imageElement.src = await backend.localImageData(target.target, tab.id);
      this.imageDialog.showModal();
    } catch (error) {
      await this.showError("画像を表示できませんでした", error);
    }
  }

  private wrapSelection(marker: string): void {
    const selection = this.editor.state.selection.main;
    const selected = this.editor.state.doc.sliceString(
      selection.from,
      selection.to,
    );
    this.editor.dispatch({
      changes: {
        from: selection.from,
        to: selection.to,
        insert: `${marker}${selected}${marker}`,
      },
      selection: selection.empty
        ? { anchor: selection.from + marker.length }
        : {
            anchor: selection.from + marker.length,
            head: selection.to + marker.length,
          },
      userEvent: "input",
    });
    this.editor.focus();
  }

  private insertTable(): void {
    if (this.editor.state.readOnly) return;
    const rowInput = window.prompt("表の行数を入力してください。", "3");
    if (rowInput === null) {
      return;
    }
    const columnInput = window.prompt("表の列数を入力してください。", "3");
    if (columnInput === null) {
      return;
    }
    const rows = Number.parseInt(rowInput, 10);
    const columns = Number.parseInt(columnInput, 10);
    if (
      !Number.isInteger(rows) ||
      !Number.isInteger(columns) ||
      rows < 1 ||
      columns < 1 ||
      rows > 30 ||
      columns > 20
    ) {
      void message("行数は1～30、列数は1～20で指定してください。", {
        title: DEFAULT_TITLE,
        kind: "warning",
      });
      return;
    }
    insertMarkdownTable(this.editor, Array.from({ length: rows }, () => Array.from({ length: columns }, () => "")));
    this.editor.focus();
  }

  private async toggleOpacity(): Promise<void> {
    const next = !this.translucent;
    try {
      await backend.setWindowOpacity(next ? 0.6 : 1);
      this.translucent = next;
    } catch (error) {
      await this.showError("半透明表示を切り替えられませんでした", error);
    }
  }

  private togglePreviewOnly(): void {
    const enabled = !this.editor.state.readOnly;
    setPreviewOnly(this.editor, enabled);
    this.updatePreviewButton();
    this.editor.focus();
  }

  private updatePreviewButton(): void {
    const enabled = this.activeTab?.editor.state.readOnly ?? false;
    const button = this.required<HTMLButtonElement>(
      "button[data-action='preview']",
    );
    const label = enabled ? "編集モードに切り替える" : "閲覧モードに切り替える";
    button.replaceChildren(modeIcon(enabled));
    button.setAttribute("aria-label", label);
    button.title = label;
    button.setAttribute("aria-pressed", String(enabled));
    button.classList.toggle("mode-toggle-active", enabled);
    this.editorHost.setAttribute(
      "aria-label",
      enabled ? "Markdown閲覧欄" : "Markdown編集欄",
    );
    for (const control of this.root.querySelectorAll<HTMLButtonElement>("button[data-action]")) {
      const action = control.dataset.action ?? "";
      if (DOCUMENT_ACTIONS.has(action) && action !== "retry-save") {
        control.disabled = !this.activeTab;
      }
    }
  }

  private bindTheme(): void {
    const selector = this.required<HTMLSelectElement>("#theme-select");
    const systemTheme = window.matchMedia?.("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      const theme = saved === "light" || saved === "dark" ? saved : systemTheme?.matches ? "dark" : "light";
      document.documentElement.dataset.theme = theme;
      selector.value = theme;
    };
    selector.addEventListener("change", () => {
      window.localStorage.setItem(THEME_STORAGE_KEY, selector.value);
      applyTheme();
    });
    window.addEventListener("storage", (event) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) applyTheme();
    });
    systemTheme?.addEventListener("change", applyTheme);
    applyTheme();
  }

  private async showSettings(): Promise<void> {
    try {
      const status = await backend.hotkeyStatus();
      this.hotkeyInput.value = status.shortcut;
      this.renderHotkeyStatus(status);
    } catch {
      this.hotkeyStatus.textContent = "ホットキーの登録状態を取得できませんでした。";
    }
    this.settingsDialog.showModal();
  }

  private async applyHotkey(): Promise<void> {
    try {
      const status = await backend.updateHotkey(this.hotkeyInput.value);
      this.renderHotkeyStatus(status);
      this.hotkeyStatus.textContent +=
        " 設定したキーを押し、ウィンドウが復帰することを確認してください。";
    } catch (error) {
      await this.showError("ホットキーを設定できませんでした", error);
      this.renderHotkeyStatus(await backend.hotkeyStatus());
    }
  }

  private renderHotkeyStatus(status: HotkeyStatus): void {
    this.required("#app-hotkey-shortcut").textContent = status.shortcut;
    const registration = status.registered ? "登録済み" : "未登録";
    const lastTriggered = status.lastTriggeredAtMs
      ? new Date(status.lastTriggeredAtMs).toLocaleString()
      : "まだ発火していません";
    this.hotkeyStatus.textContent =
      `${status.shortcut}: ${registration} / 最終発火: ${lastTriggered}` +
      (status.error ? ` / ${status.error}` : "");
  }

  private toggleMoreMenu(): void {
    const menu = this.required("#more-menu");
    if (!menu.hidden) { this.hideMoreMenu(true); return; }
    menu.hidden = false;
    this.showMenuPage("commands");
    this.required<HTMLButtonElement>("button[data-action='more']").setAttribute(
      "aria-expanded",
      String(!menu.hidden),
    );
    this.menuButtons()[0]?.focus();
  }

  private hideMoreMenu(restoreFocus = false): void {
    this.required("#more-menu").hidden = true;
    this.required<HTMLButtonElement>("button[data-action='more']").setAttribute(
      "aria-expanded",
      "false",
    );
    if (restoreFocus) this.required<HTMLButtonElement>("button[data-action='more']").focus();
  }

  private menuButtons(): HTMLButtonElement[] {
    return Array.from(this.required("#more-menu > [data-menu-page]:not([hidden])").querySelectorAll<HTMLButtonElement>("button"));
  }

  private showMenuPage(page: "commands" | "shortcuts" | "math-help"): void {
    const menu = this.required("#more-menu");
    for (const panel of menu.querySelectorAll<HTMLElement>("[data-menu-page]")) {
      panel.hidden = panel.dataset.menuPage !== page;
    }
    menu.scrollTop = 0;
  }

  private handleMenuKey(event: KeyboardEvent): boolean {
    if (this.required("#more-menu").hidden || event.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); this.hideMoreMenu(true); return true;
    }
    if (event.key === "Tab") { this.hideMoreMenu(true); return false; }
    if (this.required("#command-menu").hidden || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.ctrlKey || event.altKey || event.metaKey) return false;
    const buttons = this.menuButtons();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
    buttons[next]?.scrollIntoView?.({ block: "nearest" });
    event.preventDefault(); event.stopPropagation(); return true;
  }

  private async showError(title: string, error: unknown): Promise<void> {
    await message(error instanceof Error ? error.message : String(error), {
      title,
      kind: "error",
    });
  }

  private async copyText(text: string): Promise<void> {
    try {
      await backend.copyText(text);
    } catch (error) {
      await this.showError("コピーできませんでした", error);
    }
  }

  private required<T extends HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) {
      throw new Error(`UI要素が見つかりません: ${selector}`);
    }
    return element;
  }

  private requiredDialog(selector: string): HTMLDialogElement {
    return this.required<HTMLDialogElement>(selector);
  }

  private requiredImage(selector: string): HTMLImageElement {
    return this.required<HTMLImageElement>(selector);
  }

  private requiredInput(selector: string): HTMLInputElement {
    return this.required<HTMLInputElement>(selector);
  }
}
