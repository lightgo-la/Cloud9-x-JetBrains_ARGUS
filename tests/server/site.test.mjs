// The public site as it is published: node --test tests/server/site.test.mjs (needs ./build-web.sh)
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BASE, buildSite } from "../../server/build-site.mjs";

const out = path.join(os.tmpdir(), `argus-site-${process.pid}`);
const web = path.join(import.meta.dirname, "../../web");

test("the code of one version lives in its own folder, and the page names only that one", (t) => {
  t.after(() => rmSync(out, { recursive: true, force: true }));
  buildSite(out, "0123456789ab");
  const code = path.join(out, "b/0123456789ab");
  assert.deepEqual(readdirSync(out).sort(), ["404.html", "b", "index.html", "og.png", "samples"]);
  const scripts = readdirSync(web).filter((f) => f.endsWith(".js") || f === "style.css" || f === "pkg");
  assert.deepEqual(readdirSync(code).sort(), scripts.sort());
  const page = readFileSync(path.join(out, "index.html"), "utf8");
  const refs = [...page.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((r) => !/^(https?:|data:)/.test(r));
  assert.ok(refs.length > 20);
  for (const r of refs) {
    assert.match(r, /^b\/0123456789ab\//, r);
    assert.ok(existsSync(path.join(out, r)), r);
  }
  // Modules find each other inside the folder: every relative import exists there.
  for (const f of readdirSync(code).filter((f) => f.endsWith(".js"))) {
    for (const [, spec] of readFileSync(path.join(code, f), "utf8").matchAll(/\bfrom\s+"(\.[^"]+)"/g)) assert.ok(existsSync(path.join(code, spec)), `${f}: ${spec}`);
  }
  assert.equal(page.replace(/b\/0123456789ab\//g, ""), readFileSync(path.join(web, "index.html"), "utf8"), "nothing else changes");
  const lost = readFileSync(path.join(out, "404.html"), "utf8");
  assert.ok(lost.includes(`href="${BASE}"`) && !lost.includes("__BASE__"));
});

test("a version must be a plain name", () => {
  for (const v of ["", "../x", "a b", "ABC/def"]) assert.throws(() => buildSite(out, v), /unusable version/);
  assert.ok(!existsSync(out));
});
