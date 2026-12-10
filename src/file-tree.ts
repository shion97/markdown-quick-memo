import { ask, open } from "@tauri-apps/plugin-dialog";
import { backend, type TreeEntry, type FileTreeSession } from "./bridge/tauri";

const FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5h7l2 2h9v13H3V7Z"/></svg>';
const FILE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20V4h9l5 5v11H5Zm9-16v5h5M8 13h8m-8 3h8"/></svg>';
const DISCLOSURE_ICON = '<svg class="file-tree-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';

interface WorkspaceFolder {
  path: string;
  entries: TreeEntry[];
  pending?: Promise<TreeEntry[]>;
  error?: string;
}

function pathKey(path: string): string {
  return path.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
}

function containsPath(parent: string, path: string): boolean {
  return path === parent || path.startsWith(parent + "\\");
}

export class FileTree {
  private readonly tree: HTMLUListElement;
  private readonly form: HTMLFormElement;
  private readonly input: HTMLInputElement;
  private readonly fields: HTMLFieldSetElement;
  private readonly notice: HTMLElement;
  private readonly place: HTMLElement;
  private readonly chooseButton: HTMLButtonElement;
  private readonly fileButton: HTMLButtonElement;
  private readonly folderButton: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private readonly roots = new Map<string, WorkspaceFolder>();
  private readonly expanded = new Set<string>();
  private readonly excluded = new Set<string>();
  private readonly createdDirectories = new Set<string>();
  private activeFile: string | null = null;
  private selection: string | null = null;
  private createButton: HTMLButtonElement | null = null;
  private menuTarget: { button: HTMLButtonElement; entry: TreeEntry } | null = null;
  private busy = false;

  constructor(
    panel: HTMLElement,
    private readonly openFile: (path: string) => Promise<void>,
    private readonly onRemoval: () => Promise<void>,
  ) {
    this.tree = panel.querySelector("#file-tree")!;
    this.form = panel.querySelector("form")!;
    this.input = this.form.querySelector("input")!;
    this.fields = this.form.querySelector("fieldset")!;
    this.notice = panel.querySelector("#file-tree-notice")!;
    this.place = panel.querySelector("#file-tree-place")!;
    this.chooseButton = panel.querySelector("#choose-folder")!;
    this.fileButton = panel.querySelector("#create-tree-file")!;
    this.folderButton = panel.querySelector("#create-tree-folder")!;
    this.menu = panel.querySelector("#file-tree-menu")!;

    this.chooseButton.addEventListener("click", () => { void this.chooseFolders(); });
    this.fileButton.addEventListener("click", () => this.startCreation(this.fileButton));
    this.folderButton.addEventListener("click", () => this.startCreation(this.folderButton));
    this.form.querySelector<HTMLButtonElement>("[type='button']")!.addEventListener("click", () => this.cancelCreation(true));
    this.form.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      this.cancelCreation(true);
    });
    this.form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.createEntry();
    });
    panel.querySelector(".file-tree-scroll")!.addEventListener("click", (event) => {
      if (!(event.target as HTMLElement).closest(".file-tree-row")) this.selectFolder(null);
    });
    this.menu.querySelector("[data-tree-command='delete']")!.addEventListener("click", () => { void this.removeEntry(true); });
    this.menu.querySelector("[data-tree-command='exclude']")!.addEventListener("click", () => { void this.removeEntry(false); });
    this.menu.addEventListener("keydown", (event) => {
      const items = Array.from(this.menu.querySelectorAll<HTMLButtonElement>("button"));
      if (event.key === "Escape") {
        event.preventDefault();
        this.closeMenu(true);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        items.find((item) => item !== document.activeElement)?.focus();
      } else if (event.key === "Tab") this.closeMenu(false);
    });
    document.addEventListener("pointerdown", (event) => {
      if (!this.menu.hidden && !this.menu.contains(event.target as Node)) this.closeMenu(false);
    });
  }

  snapshot(): FileTreeSession | undefined {
    if (!this.roots.size) return undefined;
    return {
      roots: Array.from(this.roots.values(), (root) => root.path),
      excluded: Array.from(this.excluded),
      ...(this.createdDirectories.size ? { createdDirectories: Array.from(this.createdDirectories) } : {}),
    };
  }

  containsFile(path: string): boolean {
    const key = pathKey(path);
    const excluded = Array.from(this.excluded);
    return key.endsWith(".md") && Array.from(this.roots.keys()).some((root) =>
      containsPath(root, key) && !excluded.some((entry) => containsPath(root, entry) && containsPath(entry, key)),
    );
  }

  setActiveFile(path: string | null): void {
    const key = path ? pathKey(path) : null;
    if (key === this.activeFile) return;
    this.activeFile = key;
    if (key) this.expandAncestors(key.slice(0, key.lastIndexOf("\\")));
    this.render();
  }

  restore(snapshot: FileTreeSession | undefined): void {
    if (!snapshot) return;
    for (const path of snapshot.excluded) this.excluded.add(pathKey(path));
    for (const path of snapshot.createdDirectories ?? []) this.createdDirectories.add(pathKey(path));
    for (const path of snapshot.roots) this.addRoot(path);
    this.render();
  }

  private addRoot(path: string): void {
    const key = pathKey(path);
    const root = this.roots.get(key) ?? { path, entries: [] };
    this.roots.set(key, root);
    this.expanded.add(key);
    void this.refresh(root);
  }

  private async chooseFolders(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const selected = await open({ directory: true, multiple: true });
      const paths = typeof selected === "string" ? [selected] : selected ?? [];
      for (const path of paths) {
        for (const hidden of this.excluded) if (containsPath(pathKey(path), hidden)) this.excluded.delete(hidden);
        this.addRoot(path);
      }
      if (paths.length) {
        this.busy = false;
        this.selectFolder(paths.at(-1)!);
      }
    } catch (error) {
      this.showNotice("フォルダを開けませんでした。\n" + String(error), true);
    } finally {
      this.busy = false;
    }
  }

  private selectFolder(path: string | null, redraw = true): void {
    if (this.selection !== path) {
      this.cancelCreation(false);
      this.selection = path;
    }
    if (redraw) this.render();
  }

  private async refresh(root: WorkspaceFolder): Promise<void> {
    const request = backend.listTreeDirectory(root.path, Array.from(this.createdDirectories));
    root.pending = request;
    root.error = undefined;
    try {
      const items = await request;
      if (root.pending === request) root.entries = items;
    } catch (error) {
      if (root.pending === request) root.error = String(error);
    } finally {
      if (root.pending === request && this.roots.get(pathKey(root.path)) === root) {
        root.pending = undefined;
        this.render();
      }
    }
  }

  private render(): void {
    const focusedPath = this.tree.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.treePath : undefined;
    const rows = Array.from(this.roots.values(), (root) => {
      const name = root.path.split(/[\\/]/).filter(Boolean).at(-1) ?? root.path;
      const children = this.visibleEntries(root.entries);
      const row = this.createRow({ name, path: root.path, directory: true, children }, root);
      if (root.error) row.title = root.error;
      return row;
    });
    this.tree.replaceChildren(...rows);
    const buttons = Array.from(this.tree.querySelectorAll<HTMLButtonElement>("button"));
    if (this.selection && !buttons.some((button) => button.getAttribute("aria-current") === "true") &&
        !Array.from(this.roots.values()).some((root) => root.pending)) this.selectFolder(null, false);
    if (focusedPath) {
      buttons.find(
        (button) => button.dataset.treePath === focusedPath && !button.closest("[hidden]"),
      )?.focus({ preventScroll: true });
    }
  }

  private visibleEntries(entries: TreeEntry[]): TreeEntry[] {
    return entries.flatMap((entry) => {
      const key = pathKey(entry.path);
      if (this.excluded.has(key)) return [];
      if (!entry.directory) return [entry];
      const children = this.visibleEntries(entry.children ?? []);
      return children.length || this.createdDirectories.has(key) ? [{ ...entry, children }] : [];
    });
  }

  private createRow(entry: TreeEntry, root?: WorkspaceFolder): HTMLLIElement {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("span");
    const key = pathKey(entry.path);
    button.type = "button";
    button.className = entry.directory ? "file-tree-row" : "file-tree-row file-tree-file";
    button.title = entry.path;
    button.dataset.treePath = key;
    button.innerHTML = entry.directory ? DISCLOSURE_ICON + FOLDER_ICON : FILE_ICON;
    name.textContent = entry.name;
    button.append(name);
    item.append(button);
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (!this.busy) this.openMenu(button, entry, event.clientX, event.clientY);
    });
    button.addEventListener("keydown", (event) => {
      if (this.busy || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
      event.preventDefault();
      const rect = button.getBoundingClientRect();
      this.openMenu(button, entry, rect.left, rect.bottom);
    });

    if (entry.directory) {
      const children = document.createElement("ul");
      const isExpanded = this.expanded.has(key);
      children.hidden = !isExpanded;
      children.append(...(entry.children ?? []).map((child) => this.createRow(child)));
      item.append(children);
      button.setAttribute("aria-expanded", String(isExpanded));
      if (this.selection && pathKey(this.selection) === key) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => {
        if (this.busy) return;
        if (isExpanded) this.expanded.delete(key);
        else this.expanded.add(key);
        this.selectFolder(entry.path);
        if (!isExpanded && root) void this.refresh(root);
      });
    } else {
      if (key === this.activeFile) button.setAttribute("aria-current", "page");
      button.addEventListener("click", () => {
        if (this.busy) return;
        const parent = entry.path.replace(/[\\/][^\\/]+$/, "");
        this.selectFolder(parent.endsWith(":") ? parent + "\\" : parent);
        void this.openFile(entry.path);
      });
    }
    return item;
  }

  private openMenu(button: HTMLButtonElement, entry: TreeEntry, x: number, y: number): void {
    this.menuTarget?.button.classList.remove("tree-context-active");
    this.menuTarget = { button, entry };
    button.classList.add("tree-context-active");
    this.menu.hidden = false;
    this.menu.style.left = Math.max(0, Math.min(x, window.innerWidth - this.menu.offsetWidth)) + "px";
    this.menu.style.top = Math.max(0, Math.min(y, window.innerHeight - this.menu.offsetHeight)) + "px";
    this.menu.querySelector("button")!.focus();
  }

  private closeMenu(restoreFocus: boolean): void {
    if (restoreFocus) this.menuTarget?.button.focus();
    this.menuTarget?.button.classList.remove("tree-context-active");
    this.menu.hidden = true;
    this.menuTarget = null;
  }

  private async removeEntry(disk: boolean): Promise<void> {
    const entry = this.menuTarget?.entry;
    this.closeMenu(true);
    if (!entry || this.busy) return;
    const key = pathKey(entry.path);
    if (disk) {
      this.busy = true;
      try {
        const target = entry.directory ? "フォルダ「" + entry.name + "」とその内容" : "「" + entry.name + "」";
        const accepted = await ask(target + "をごみ箱に移しますか？", {
          title: "削除", kind: "warning", okLabel: "削除", cancelLabel: "キャンセル",
        });
        if (!accepted || !await backend.deleteTreeEntry(entry.path)) return;
      } catch (error) {
        this.showNotice("削除できませんでした。\n" + String(error), true);
        return;
      } finally {
        this.busy = false;
      }
    }
    if (this.selection && containsPath(key, pathKey(this.selection))) this.selectFolder(null, false);
    if (disk) {
      for (const root of this.roots.keys()) if (containsPath(key, root)) this.roots.delete(root);
      for (const created of this.createdDirectories) if (containsPath(key, created)) this.createdDirectories.delete(created);
      this.refreshForFile(entry.path);
    } else {
      this.roots.delete(key);
      this.excluded.add(key);
    }
    this.render();
    await this.onRemoval();
  }

  refreshForFile(path: string): void {
    const key = pathKey(path);
    for (const [rootKey, root] of this.roots) if (containsPath(rootKey, key)) void this.refresh(root);
  }

  private startCreation(button: HTMLButtonElement): void {
    if (this.busy) return;
    this.createButton = button;
    this.form.hidden = false;
    this.notice.textContent = "";
    this.place.textContent = this.selection
      ? this.selection.split(/[\\/]/).filter(Boolean).at(-1) ?? this.selection
      : "作成時に場所を選択";
    this.place.title = this.selection ?? this.place.textContent;
    const label = button === this.folderButton ? "フォルダ名" : "ファイル名";
    this.input.setAttribute("aria-label", label);
    this.input.placeholder = label;
    this.input.value = "";
    this.input.focus();
  }

  private cancelCreation(focusButton: boolean): void {
    if (this.busy) return;
    this.form.hidden = true;
    this.notice.textContent = "";
    if (focusButton) this.createButton?.focus();
    this.createButton = null;
  }

  private async createEntry(): Promise<void> {
    if (this.busy || !this.createButton) return;
    const directory = this.createButton === this.folderButton;
    const name = this.input.value;
    this.busy = true;
    this.fields.disabled = true;
    let path: string;
    try {
      const parent = this.selection ?? await open({ directory: true, multiple: false, title: "作成先フォルダを選択" });
      if (typeof parent !== "string") return;
      path = await backend.createTreeEntry(parent, name, directory);
      const key = pathKey(path);
      const parentKey = pathKey(parent);
      this.excluded.delete(key);
      if (directory) this.createdDirectories.add(key);
      const insideWorkspace = Array.from(this.roots.keys()).some((root) => containsPath(root, parentKey));
      const parentExcluded = directory && Array.from(this.excluded).some((entry) => containsPath(entry, parentKey));
      if (insideWorkspace && !parentExcluded) {
        if (directory) this.expandAncestors(parentKey);
        this.refreshForFile(path);
      } else this.addRoot(directory ? path : parent);
    } catch (error) {
      this.showNotice((directory ? "フォルダ" : "ファイル") + "を作成できませんでした。\n" + String(error), true);
      return;
    } finally {
      this.busy = false;
      this.fields.disabled = false;
      this.input.focus();
    }
    this.cancelCreation(directory);
    if (directory) this.showNotice("フォルダを作成しました。");
    else await this.openFile(path);
  }

  private expandAncestors(path: string): void {
    let ancestor = path;
    while (ancestor) {
      this.expanded.add(ancestor);
      if (this.roots.has(ancestor)) break;
      const separator = ancestor.lastIndexOf("\\");
      ancestor = separator < 0 ? "" : ancestor.slice(0, separator);
    }
  }

  private showNotice(message: string, error = false): void {
    this.notice.classList.toggle("is-error", error);
    this.notice.textContent = message;
  }
}
