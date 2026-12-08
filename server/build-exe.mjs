// Packs ARGUS into one program for this kind of computer: Node, the server, the page and the import. Who runs it needs neither Rust nor Node.
//
//   ./build-web.sh && npm ci --prefix server && node server/build-exe.mjs        -> target/exe/ARGUS.exe (Windows), target/exe/argus (others)
//
// Nothing personal gets in: no settings, no keys, no match data but the synthetic samples.
import { execFileSync } from "node:child_process";
import { copyFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { inject } from "postject";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "target/exe");
const WORK = path.join(OUT, "work");
const windows = process.platform === "win32", mac = process.platform === "darwin";
const exe = path.join(OUT, windows ? "ARGUS.exe" : "argus");
for (const f of ["web/pkg/argus_wasm_bg.wasm", "server/pkg/argus_import_bg.wasm", "web/samples/manifest.json"]) {
  if (!existsSync(path.join(ROOT, f))) {
    console.error(`${f} is missing: run ./build-web.sh first`);
    process.exit(1);
  }
}
rmSync(OUT, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

// 1. The server as one file.
const { metafile } = await build({
  entryPoints: [path.join(ROOT, "server/program.mjs")], outfile: path.join(WORK, "program.cjs"), bundle: true, platform: "node", format: "cjs", target: "node22",
  define: { "import.meta.url": "__here" }, banner: { js: 'const __here = require("node:url").pathToFileURL(__filename).href;' }, legalComments: "eof", metafile: true, logLevel: "warning",
});

// 2. The files it serves and uses.
const assets = {};
const add = (name) => (assets[name] = path.join(ROOT, name));
for (const e of readdirSync(path.join(ROOT, "web"), { recursive: true, withFileTypes: true })) if (e.isFile()) add(path.relative(ROOT, path.join(e.parentPath, e.name)).replaceAll("\\", "/"));
for (const f of ["server/import-worker.cjs", "server/pkg/argus_import.js", "server/pkg/argus_import_bg.wasm"]) add(f);
const config = path.join(WORK, "sea.json");
writeFileSync(config, JSON.stringify({ main: path.join(WORK, "program.cjs"), output: path.join(WORK, "argus.blob"), disableExperimentalSEAWarning: true, assets }));
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: ["ignore", "ignore", "inherit"] });

// 3. Both into a copy of this Node.
copyFileSync(process.execPath, exe);
chmodSync(exe, 0o755);
if (windows) unsign(exe);
if (mac) execFileSync("codesign", ["--remove-signature", exe]);
await inject(exe, "NODE_SEA_BLOB", readFileSync(path.join(WORK, "argus.blob")), { sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", ...(mac ? { machoSegmentName: "NODE_SEA" } : {}) });
if (mac) execFileSync("codesign", ["--sign", "-", exe]);

// 4. Whose work is in it.
const packages = [...new Set(Object.keys(metafile.inputs).map((f) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path.resolve(f).replaceAll("\\", "/"))?.[1]).filter(Boolean))].sort();
const notices = packages.map((dir) => {
  const p = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  return `${p.name} ${p.version} (${p.license})\n\n${file ? readFileSync(path.join(dir, file), "utf8") : ""}`;
});
writeFileSync(path.join(OUT, "LICENSES.txt"), [
  `ARGUS\n\n${readFileSync(path.join(ROOT, "LICENSE"), "utf8")}`, `Node.js ${process.version}\n\nhttps://github.com/nodejs/node/blob/${process.version}/LICENSE\n`, ...notices,
].join(`\n${"-".repeat(80)}\n\n`));
rmSync(WORK, { recursive: true });
console.log(`${exe}  ${(readFileSync(exe).length / 1e6).toFixed(0)} MB, ${Object.keys(assets).length} files inside`);

/** Node's signature does not fit the changed file any more. None is more honest than a broken one. */
function unsign(file) {
  const b = readFileSync(file);
  const pe = b.readUInt32LE(0x3c), header = pe + 24, plus = b.readUInt16LE(header) === 0x20b;
  const entry = header + (plus ? 112 : 96) + 4 * 8; // the fifth data directory: certificates, always at the end of the file
  const at = b.readUInt32LE(entry), size = b.readUInt32LE(entry + 4);
  if (!at || at + size !== b.length) return;
  b.fill(0, entry, entry + 8);
  writeFileSync(file, b.subarray(0, at));
}
