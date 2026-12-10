export interface PaletteCommand {
  action: string;
  label: string;
  shortcut?: string;
}

function searchable(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s/g, "");
}

export class CommandPalette {
  private readonly query: HTMLInputElement;
  private readonly results: HTMLElement;
  private readonly empty: HTMLElement;
  private commands: PaletteCommand[] = [];
  private matches: PaletteCommand[] = [];
  private selected = 0;

  constructor(private readonly dialog: HTMLDialogElement, private readonly execute: (action: string) => void) {
    this.query = dialog.querySelector<HTMLInputElement>("#command-query")!;
    this.results = dialog.querySelector("#command-results")!;
    this.empty = dialog.querySelector("#command-empty")!;
    this.query.addEventListener("input", () => this.filter());
    this.query.addEventListener("keydown", (event) => this.handleKey(event));
  }

  show(commands: PaletteCommand[]): void {
    this.commands = commands;
    this.query.value = "";
    this.filter();
    this.dialog.showModal();
    this.query.focus();
  }

  private filter(): void {
    const query = searchable(this.query.value);
    this.matches = this.commands.filter(({ label, shortcut }) =>
      searchable(label).includes(query) || (shortcut && searchable(shortcut).includes(query)),
    );
    const options = this.matches.map((command, index) => {
      const option = document.createElement("li");
      option.id = `palette-option-${index}`;
      option.setAttribute("role", "option");
      const label = document.createElement("span");
      label.textContent = command.label;
      option.append(label);
      if (command.shortcut) {
        const shortcut = document.createElement("kbd");
        shortcut.textContent = command.shortcut;
        option.append(shortcut);
      }
      option.addEventListener("click", () => this.run(command));
      return option;
    });
    this.results.replaceChildren(...options);
    this.results.scrollTop = 0;
    this.empty.hidden = options.length > 0;
    this.select(0);
  }

  private select(index: number): void {
    this.results.children[this.selected]?.setAttribute("aria-selected", "false");
    this.selected = index;
    const option = this.results.children[index];
    if (option) {
      option.setAttribute("aria-selected", "true");
      this.query.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView?.({ block: "nearest" });
    } else {
      this.query.removeAttribute("aria-activedescendant");
    }
  }

  private handleKey(event: KeyboardEvent): void {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "Escape") {
      this.dialog.close();
    } else if (event.key === "Enter") {
      const command = this.matches[this.selected];
      if (command && !event.repeat) this.run(command);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const count = this.matches.length;
      const direction = event.key === "ArrowDown" ? 1 : -1;
      if (count) this.select((this.selected + direction + count) % count);
    } else {
      return;
    }
    event.preventDefault();
  }

  private run(command: PaletteCommand): void {
    this.dialog.close();
    this.execute(command.action);
  }
}
