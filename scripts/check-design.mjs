import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { log, error } from "node:console";
import { languages } from "@codemirror/language-data";

export async function validateDesign(markdown, json) {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const closingLine = lines.indexOf("---", 1);
  if (lines[0] !== "---" || closingLine < 0) {
    throw new Error("DESIGN.md: frontmatter must start and end with ---.");
  }
  const yaml = await languages.find((language) => language.name === "YAML").load();
  const tree = yaml.language.parser.parse(lines.slice(1, closingLine).join("\n"));
  tree.iterate({ enter(node) {
    if (node.type.isError) throw new Error("DESIGN.md: invalid YAML frontmatter.");
  } });

  const design = JSON.parse(json.replace(/^\uFEFF/, ""));
  if (design?.schemaVersion !== 2) {
    throw new Error("design.json: schemaVersion must be 2.");
  }
  const requiredFields = ["name", "kind", "refersTo", "html", "css"];
  if (!Array.isArray(design.components) || design.components.length === 0 ||
      design.components.some((component) => !component || requiredFields.some((field) =>
        typeof component[field] !== "string" || component[field].trim() === ""))) {
    throw new Error("design.json: components must contain nonempty name, kind, refersTo, html and css strings.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const paths = ["DESIGN.md", ".impeccable/design.json"];
    const staged = process.argv.includes("--staged");
    const changed = staged ? execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { cwd: root, encoding: "utf8" }).split("\0") : paths;
    if (paths.some((path) => changed.includes(path))) {
      const contents = paths.map((path) => staged
        ? execFileSync("git", ["show", `:${path}`], { cwd: root, encoding: "utf8" })
        : readFileSync(resolve(root, path), "utf8"));
      await validateDesign(...contents);
      log("Design document checks passed.");
    }
  } catch (failure) {
    error(failure.message);
    process.exitCode = 1;
  }
}
