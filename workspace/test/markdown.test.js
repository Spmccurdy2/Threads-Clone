import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, toggleCheckbox } from "../public/markdown.js";

test("escapes HTML", () => {
  const html = renderMarkdown('<script>alert(1)</script> [x](javascript:alert(1))');
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes('href="javascript'));
});

test("renders common markdown", () => {
  const html = renderMarkdown("# Title\n\n**bold** and `code`\n\n- [ ] a\n- [x] b\n\n```\n<b>\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |");
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /data-check="1" checked/);
  assert.match(html, /<pre><code>&lt;b&gt;<\/code><\/pre>/);
  assert.match(html, /<td>2<\/td>/);
});

test("wikilinks mark missing pages", () => {
  const html = renderMarkdown("[[Here]] [[Gone]]", { hasTitle: (t) => t === "Here" });
  assert.match(html, /class="wikilink" data-wikilink="Here"/);
  assert.match(html, /class="wikilink missing" data-wikilink="Gone"/);
});

test("toggleCheckbox flips only the n-th box", () => {
  assert.equal(toggleCheckbox("- [ ] a\n- [ ] b", 1), "- [ ] a\n- [x] b");
  assert.equal(toggleCheckbox("1. [x] a", 0), "1. [ ] a");
});
