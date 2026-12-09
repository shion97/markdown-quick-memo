import { open } from "@tauri-apps/plugin-dialog";
import { backend, type TreeEntry } from "./bridge/tauri";

const FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5h7l2 2h9v13H3V7Z"/></svg>';
const FILE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20V4h9l5 5v11H5Zm9-16v5h5M8 13h8m-8 3h8"/></svg>';
const DISCLOSURE_ICON = '<svg class="file-tree-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';

export class FileTree {
  private readonly tree: HTMLUListElement;
  private readonly form: HTMLFormElement;
  private readonly input: HTMLInputElement;
  private readonly fields: HTMLFieldSetElement;
  private readonly notice: HTMLElement;
  private readonly chooseButton: HTMLButtonElement;
  private readonly fileButton: HTMLButtonElement;
  private readonly folderButton: HTMLButtonElement;
  private readonly requests = new WeakMap<HTMLUListElement, Promise<TreeEntry[]>>();
  private selected: HTMLUListElement | null = null;
  private createButton: HTMLButtonElement | null = null;
  private busy = false;

  constructor(panel: HTMLElement, private readonly openFile: (path: string) => Promise<void>) {
    this.tree = panel.querySelector("#file-tree")!;
    this.form = panel.querySelector("form")!;
    this.input = this.form.querySelector("input")!;
    this.fields = this.form.querySelector("fieldset")!;
    this.notice = panel.querySelector("#file-tree-notice")!;
    this.chooseButton = panel.querySelector("#choose-folder")!;
    this.fileButton = panel.querySelector("#create-tree-file")!;
    this.folderButton = panel.querySelector("#create-tree-folder")!;

    this.chooseButton.addEventListener("click", () => { void this.chooseFolder(); });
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
  }

  private async chooseFolder(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const path = await open({ directory: true, multiple: false });
      if (typeof path !== "string") return;
      const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
      const root = this.createRow({ name, path, directory: true });
      const children = root.querySelector("ul")!;
      this.tree.replaceChildren(root);
      this.notice.textContent = "";
      this.busy = false;
      this.selectFolder(children);
      this.setExpanded(children, true);
    } catch (error) {
      this.notice.textContent = "フォルダを開けませんでした。\n" + String(error);
    } finally {
      this.busy = false;
    }
  }

  private selectFolder(children: HTMLUListElement): void {
    if (this.selected === children) return;
    this.cancelCreation(false);
    this.selected?.previousElementSibling?.removeAttribute("aria-current");
    this.selected = children;
    children.previousElementSibling?.setAttribute("aria-current", "true");
    this.fileButton.disabled = false;
    this.folderButton.disabled = false;
  }

  private setExpanded(children: HTMLUListElement, expanded: boolean): void {
    children.hidden = !expanded;
    children.previousElementSibling?.setAttribute("aria-expanded", String(expanded));
    if (expanded) void this.refresh(children);
  }

  private createRow(entry: TreeEntry): HTMLLIElement {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("span");
    item.dataset.key = Number(entry.directory) + entry.path;
    button.type = "button";
    button.className = "file-tree-row";
    button.title = entry.path;
    button.innerHTML = entry.directory ? DISCLOSURE_ICON + FOLDER_ICON : FILE_ICON;
    name.textContent = entry.name;
    button.append(name);
    item.append(button);

    if (entry.directory) {
      const children = document.createElement("ul");
      children.dataset.directory = entry.path;
      children.hidden = true;
      item.append(children);
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("click", () => {
        if (this.busy) return;
        const expanding = children.hasAttribute("hidden");
        this.setExpanded(children, expanding);
        if (expanding) this.selectFolder(children);
        else if (children.contains(this.selected) || children === this.selected) {
          this.selectFolder(item.parentElement?.closest<HTMLUListElement>("ul[data-directory]") ?? children);
        }
      });
    } else {
      button.classList.add("file-tree-file");
      button.addEventListener("click", () => {
        if (this.busy) return;
        const parent = item.closest<HTMLUListElement>("ul[data-directory]");
        if (parent) this.selectFolder(parent);
        void this.openFile(entry.path);
      });
    }
    return item;
  }

  private async refresh(children: HTMLUListElement): Promise<void> {
    const path = children.dataset.directory!;
    const request = backend.listTreeDirectory(path);
    this.requests.set(children, request);
    if (!children.childNodes.length) this.showTreeStatus(children, "読み込み中…");
    try {
      const entries = await request;
      if (!children.isConnected || this.requests.get(children) !== request) return;
      const existing = new Map(Array.from(children.children).map((item) => [(item as HTMLElement).dataset.key, item]));
      const rows = entries.map((entry) => existing.get(Number(entry.directory) + entry.path) ?? this.createRow(entry));
      children.replaceChildren(...rows);
      if (!rows.length) this.showTreeStatus(children, "このフォルダは空です。");
    } catch (error) {
      if (children.isConnected && this.requests.get(children) === request) {
        this.showTreeStatus(children, "フォルダを読み込めませんでした。");
        (children.firstElementChild as HTMLElement).title = String(error);
      }
    }
    if (this.selected && !this.selected.isConnected && children.isConnected) this.selectFolder(children);
  }

  private showTreeStatus(children: HTMLUListElement, message: string): void {
    const item = document.createElement("li");
    item.className = "file-tree-status";
    item.textContent = message;
    children.replaceChildren(item);
  }

  refreshForFile(path: string): void {
    const parent = path.replaceAll("/", "\\").replace(/\\[^\\]+$/, "").toLowerCase();
    const list = Array.from(this.tree.querySelectorAll<HTMLUListElement>("ul[data-directory]")).find(
      (children) => children.dataset.directory?.replaceAll("/", "\\").replace(/\\$/, "").toLowerCase() === parent,
    );
    if (list && !list.closest("[hidden]")) void this.refresh(list);
  }

  private startCreation(button: HTMLButtonElement): void {
    if (this.busy || !this.selected) return;
    this.createButton = button;
    this.form.hidden = false;
    this.notice.textContent = "";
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
    if (this.busy || !this.selected || !this.createButton) return;
    const directory = this.createButton === this.folderButton;
    const children = this.selected;
    this.busy = true;
    this.fields.disabled = true;
    let path: string;
    try {
      path = await backend.createTreeEntry(children.dataset.directory!, this.input.value, directory);
    } catch (error) {
      this.notice.textContent = (directory ? "フォルダ" : "ファイル") + "を作成できませんでした。\n" + String(error);
      return;
    } finally {
      this.busy = false;
      this.fields.disabled = false;
      this.input.focus();
    }
    this.cancelCreation(directory);
    this.setExpanded(children, true);
    if (!directory) await this.openFile(path);
  }
}
