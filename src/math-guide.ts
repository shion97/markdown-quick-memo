import { mathSnippetReference } from "./editor/math-snippets";

export function bindMathGuide(dialog: HTMLDialogElement): () => void {
  const search = dialog.querySelector<HTMLInputElement>("#math-guide-search")!;
  const tableBody = dialog.querySelector("tbody")!;
  const scroller = dialog.querySelector<HTMLElement>(".math-guide-results")!;
  const status = dialog.querySelector("[role='status']")!;
  const rows: { row: HTMLElement; filterText: string }[] = [];

  function filter(): void {
    const query = search.value.trim().normalize("NFKC").toLowerCase();
    let count = 0;
    for (const { row, filterText } of rows) {
      row.hidden = !filterText.includes(query);
      if (!row.hidden) count++;
    }
    scroller.scrollTop = 0;
    status.textContent = count === 0 ? "該当する略語はありません。" : `${count}件`;
  }

  search.addEventListener("input", filter);
  return () => {
    if (rows.length === 0) {
      for (const entry of mathSnippetReference()) {
        const row = document.createElement("tr");
        const trigger = document.createElement("th");
        trigger.scope = "row";
        const code = document.createElement("code");
        code.textContent = entry.trigger;
        trigger.append(code);
        const expansion = document.createElement("td");
        const source = document.createElement("code");
        source.textContent = entry.expansion;
        expansion.append(source);
        if (entry.note) {
          const note = document.createElement("small");
          note.className = "math-guide-note";
          note.textContent = entry.note;
          expansion.append(note);
        }
        const key = document.createElement("td");
        key.textContent = entry.key;
        row.append(trigger, expansion, key);
        const filterText = [entry.trigger, entry.expansion, entry.note, entry.key].join("\n").normalize("NFKC").toLowerCase();
        rows.push({ row, filterText });
      }
      tableBody.replaceChildren(...rows.map(({ row }) => row));
    }
    search.value = "";
    filter();
    dialog.showModal();
    search.focus();
  };
}
