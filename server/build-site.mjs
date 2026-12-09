// The public site as GitHub Pages serves it: web/ with the code in a folder of its own version.
//   node server/build-site.mjs [out = target/site] [version = the commit]
//
// GitHub Pages lets browsers keep every file for ten minutes, whatever it is. With fixed names a page could run the new app.js on the old Wasm
// for that long after a deployment. Here the page, the samples and the image stay at the top and everything that runs goes to b/<version>/:
// a page names one complete set, and the deployment keeps the last sets for pages that are still in browsers (.github/workflows/ci.yml).
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "web");
/** Where the site is published: the 404 page links back to it from any depth. */
export const BASE = "/Cloud9-x-JetBrains_ARGUS/";

/** Files that run in the page: they change together. */
export const isCode = (name) => name.endsWith(".js") || name === "style.css" || name === "pkg";

export function buildSite(out, version) {
  if (!/^[0-9a-z]{4,40}$/.test(version)) throw new Error(`unusable version ${JSON.stringify(version)}`);
  if (!existsSync(path.join(WEB, "pkg", "argus_wasm_bg.wasm"))) throw new Error("web/pkg is missing: run ./build-web.sh first");
  rmSync(out, { recursive: true, force: true });
  const code = path.join(out, "b", version);
  mkdirSync(code, { recursive: true });
  for (const name of readdirSync(WEB)) {
    const from = path.join(WEB, name);
    if (isCode(name)) cpSync(from, path.join(code, name), { recursive: true });
    else if (name !== "index.html" && name !== "404.html") cpSync(from, path.join(out, name), { recursive: statSync(from).isDirectory() });
  }
  let page = readFileSync(path.join(WEB, "index.html"), "utf8");
  let moved = 0;
  page = page.replace(/(<(?:link|script)\b[^>]*\b(?:href|src)=")([^":?#]+)"/g, (all, head, file) => {
    if (!isCode(file.split("/")[0])) return all;
    moved++;
    return `${head}b/${version}/${file}"`;
  });
  const left = [...page.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((f) => !/^(https?:|data:|#|b\/)/.test(f) && isCode(f.split("/")[0]));
  if (left.length) throw new Error(`index.html still loads code from the top: ${left.join(", ")}`);
  if (!page.includes(`src="b/${version}/app.js"`) || !page.includes(`href="b/${version}/style.css"`)) throw new Error("index.html does not load app.js and style.css as expected");
  writeFileSync(path.join(out, "index.html"), page);
  writeFileSync(path.join(out, "404.html"), readFileSync(path.join(WEB, "404.html"), "utf8").replaceAll("__BASE__", BASE));
  return { version, moved };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = path.resolve(process.argv[2] ?? path.join(ROOT, "target/site"));
  const version = process.argv[3] ?? execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const r = buildSite(out, version);
  console.log(`${out}: code in b/${r.version}/, ${r.moved} references in index.html`);
}
