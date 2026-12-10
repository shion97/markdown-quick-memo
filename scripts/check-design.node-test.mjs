import assert from "node:assert/strict";
import { test } from "node:test";
import { validateDesign } from "./check-design.mjs";

const validMarkdown = '---\nname: Memo\ncolors:\n  text: "#263345"\n---\n# Design\n';
const validJson = JSON.stringify({ schemaVersion: 2, components: [{ name: "Button", kind: "button", refersTo: "button", html: "<button></button>", css: "button {}" }] });

test("閉じたfrontmatterと基本構造を持つJSONを受け入れる", async () => {
  await validateDesign(validMarkdown.replaceAll("\n", "\r\n"), validJson);
});

test("frontmatterの閉じ忘れを拒否する", async () => {
  await assert.rejects(validateDesign("---\nname: Memo\n# Body", validJson), /frontmatter/);
});

test("YAMLの構文エラーを拒否する", async () => {
  await assert.rejects(validateDesign('---\nname: [unfinished\n---\n', validJson), /YAML/);
});

test("JSONの構文エラーと非対応バージョンを拒否する", async () => {
  await assert.rejects(validateDesign(validMarkdown, "{"), /JSON/);
  await assert.rejects(validateDesign(validMarkdown, '{"schemaVersion":1,"components":[]}'), /schemaVersion/);
});

test("コンポーネントの基本構造と必須文字列を検証する", async () => {
  for (const components of [null, [], [null], [{ name: "Button" }]]) {
    await assert.rejects(validateDesign(validMarkdown, JSON.stringify({ schemaVersion: 2, components })), /components/);
  }
});
