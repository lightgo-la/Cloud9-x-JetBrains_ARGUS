// node --test tests/web/md.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown as md } from "../../web/md.js";

test("structure: headings, lists, tables, code, paragraphs", () => {
  const html = md("### Plan\n- **ward** river at 4:30\n- second\n\n1. one\n2. two\n\n| a | b |\n|---|---:|\n| 1 | `x` |\n\nline one\nline two\n\n```\nlet a = 1 < 2;\n```");
  assert.match(html, /<h5>Plan<\/h5>/);
  assert.match(html, /<ul><li><strong>ward<\/strong> river at 4:30<\/li><li>second<\/li><\/ul>/);
  assert.match(html, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(html, /<table><thead><tr><th>a<\/th><th>b<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td><code>x<\/code><\/td><\/tr><\/tbody><\/table>/);
  assert.match(html, /<p>line one<br>line two<\/p>/);
  assert.match(html, /<pre><code>let a = 1 &lt; 2;<\/code><\/pre>/);
});

test("model output cannot inject HTML or script", () => {
  const evil = [
    "<img src=x onerror=alert(1)>",
    "**<script>alert(1)</script>**",
    "- <a href=\"javascript:alert(1)\">x</a>",
    "| <b>h</b> |\n|---|\n| <svg onload=alert(1)> |",
    "```\n</code></pre><script>alert(1)</script>\n```",
    "[click](javascript:alert(1))",
    "`<i>code</i>`",
  ];
  for (const e of evil) {
    const html = md(e);
    assert.doesNotMatch(html, /<(img|script|a|svg|b|i)\b/i, e);
    assert.doesNotMatch(html, /<[^>]*\s(href|on\w+)=/i, e); // attributes only inside real tags
  }
});

test("emphasis does not mangle times, arithmetic or snake_case", () => {
  assert.equal(md("2*3*4 and file_name_x"), "<p>2*3*4 and file_name_x</p>");
  assert.equal(md("*emphasis* here"), "<p><em>emphasis</em> here</p>");
});

test("an unterminated code fence (mid-stream) still renders safely", () => {
  assert.equal(md("```\npartial <b>"), "<pre><code>partial &lt;b&gt;</code></pre>");
  assert.equal(md(""), "");
  assert.equal(md(null), "");
});

test("every line ends, also with the Unicode line and paragraph separators", () => {
  assert.equal(md("- Azir\u2028(mid)"), "<ul><li>Azir</li></ul><p>(mid)</p>");
  assert.equal(md("# Plan\u2029x"), "<h3>Plan</h3><p>x</p>");
  assert.equal(md("1. a\n2."), "<ol><li>a</li></ol><p>2.</p>");
});
