// Times the real Wasm binary (web/pkg) in Node's V8 — the same engine as Chrome/Edge.
// usage: node bench/wasm_bench.mjs
import { readFileSync } from "node:fs";
import { initSync, Argus } from "../web/pkg/argus_wasm.js";

const root = new URL("../web/", import.meta.url);
const wasm = initSync({ module: readFileSync(new URL("pkg/argus_wasm_bg.wasm", root)) });
const A = new Argus();
const man = JSON.parse(readFileSync(new URL("samples/manifest.json", root), "utf8"));
const texts = man.files.map((f) => readFileSync(new URL(`samples/${f}`, root), "utf8"));
const mb = texts.reduce((a, s) => a + s.length, 0) / 1e6;

const time = (n, f) => { f(); const t0 = performance.now(); for (let i = 0; i < n; i++) f(); return (performance.now() - t0) / n; };

let t0 = performance.now();
for (const s of texts) A.load_match(s);
const parse = performance.now() - t0;
console.log(`load ${texts.length} games (${mb.toFixed(1)} MB JSON) into Wasm: ${parse.toFixed(1)} ms (${(mb * 1000 / parse).toFixed(0)} MB/s)`);
const team = "Red Lynx";
console.log(`team profile:               ${time(20, () => A.profile(team)).toFixed(2)} ms`);
console.log(`dragon ward heatmap:        ${time(200, () => A.compute_ward_heatmap(team, "dragon", 60)).toFixed(3)} ms`);
console.log(`jungle tracks (all games):  ${time(50, () => A.compute_tracks(team)).toFixed(2)} ms`);

// Zero-copy vs JSON for the same 4096-cell grid.
A.compute_ward_heatmap(team, "dragon", 60);
const view = () => new Float32Array(wasm.memory.buffer, A.heat_ptr(), A.heat_len());
const zc = time(20000, () => view()[100]);
const json = time(2000, () => JSON.parse(JSON.stringify(Array.from(view())))[100]);
console.log(`grid to JS: zero-copy view ${(zc * 1000).toFixed(2)} µs vs JSON round-trip ${(json * 1000).toFixed(1)} µs`);

A.series_new("hard", 3, "blue", "blue");
A.set_teams("Team Azure", team, true);
for (const n of ["Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", "Caitlyn"]) A.draft_apply_name(n);
for (const [d, b, w] of [[2, 6, 12], [3, 6, 12], [4, 6, 10], [5, 5, 10], [6, 4, 8]]) {
  const r = JSON.parse(A.recommend(d, b, w));
  const ms = time(10, () => A.recommend(d, b, w));
  console.log(`recommend depth ${d} beam ${b} width ${w}: ${ms.toFixed(2)} ms (${r.nodes} nodes)`);
}
console.log(`draft_state JSON (UI refresh): ${time(200, () => A.draft_state()).toFixed(3)} ms`);
