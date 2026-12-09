// Shared by every screen: the Wasm engine, the state of the app, formatting and the chosen matchup.
import init, { Argus } from "./pkg/argus_wasm.js";
import { $, esc, mmss } from "./dom.js";
import { t } from "./i18n.js";
import { Minimap } from "./map.js";
import { ROLES, setChampions } from "./champions.js";

export { $, esc, mmss, ROLES };

export const pct = (x) => `${Math.round((x || 0) * 100)}%`;
export const fmt = (x, d = 1) => (x ?? 0).toFixed(d);
export const CLUSTER_HEX = ["#338ced", "#e76624", "#00a888"];
export const OTHER_HEX = "#6b6b6b";
export const MAX_PATHS = 5; // path clusters drawn on the map

// The engine, set at the start; the champion table again when professional statistics change it. The other modules see the current values.
export let wasm, A;
export let champs = [];
export let attrNames = [];
export const S = {
  team: null, layer: "paths", profile: null, trackIndex: null, heatInfo: null,
  leagueVision: 0, parseMs: 0, computeMs: 0, renderMs: 0, synthetic: true,
  draft: null, recs: null, role: "all", hoverCluster: -1,
  unsaved: false, // loaded files could not be stored
  saveDraft: false, // set once the stored series was read, so that starting up does not overwrite it
};

export async function startEngine() {
  wasm = await init();
  A = new Argus();
  Minimap.ground = JSON.parse(A.map());
  refreshChampions();
}

/** The champion table. Its roles change with the professional statistics. */
export function refreshChampions() {
  ({ champions: champs, attrs: attrNames } = JSON.parse(A.champions()));
  setChampions(champs);
}

// ---------------------------------------------------------------- helpers

export function showError(e) {
  const el = $("error");
  el.hidden = false;
  el.textContent = t("err", { e: e?.message ?? String(e) });
}
export function clearError() { $("error").hidden = true; }

export function timed(fn) {
  const t0 = performance.now();
  const r = fn();
  S.computeMs += performance.now() - t0;
  return r;
}

// Views over Wasm linear memory. Re-created on every use: memory growth detaches old views.
export const heatView = () => new Float32Array(wasm.memory.buffer, A.heat_ptr(), A.heat_len());
export const tracksView = () => new Float32Array(wasm.memory.buffer, A.tracks_ptr(), A.tracks_len());

export function updatePerf() {
  $("perf").textContent = t("perf", { p: fmt(S.parseMs), c: fmt(S.computeMs), r: fmt(S.renderMs) });
}

export function option(value, label, selected) {
  return `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
}

export function stackBar(parts) {
  const total = parts.reduce((a, p) => a + p.v, 0) || 1;
  return `<div class="stack">${parts.filter((p) => p.v > 0).map((p) => `<div title="${esc(p.label)} ${pct(p.v / total)}" style="flex:${p.v};background:${p.color}"></div>`).join("")}</div>
    <div class="keyrow">${parts.map((p) => `<span><i style="background:${p.color}"></i>${esc(p.label)} ${pct(p.v / total)}</span>`).join("")}</div>`;
}

export function adjText(a) {
  return t(`a_${a.code}`, { f: fmt(a.factor, 2), c: fmt(a.cause, 2) });
}

// ---------------------------------------------------------------- matchup (shared by every step)

export const segValue = (id) => $(id).dataset.value;
export function setSeg(id, value) {
  $(id).dataset.value = value;
  $(id).querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", b.dataset.value === value);
    b.setAttribute("aria-pressed", String(b.dataset.value === value));
  });
}

export function matchup() {
  return { us: $("g-us").value, them: $("g-them").value };
}

/** The team the Scout step analyses: the opponent by default, or us. */
export function analysedTeam() {
  const m = matchup();
  return segValue("m-who") === "us" ? m.us || m.them : m.them || m.us;
}
