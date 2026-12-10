// The local library of professional matches (`argus import`), served by the ARGUS server on this computer. Without
// it — no import, or a plain static host — nothing of this is shown.
import { t } from "./i18n.js";
import { $, esc } from "./dom.js";
import { initImport, relabelImport } from "./importer.js";

const PARALLEL = 6;
let index = null;
let onLoad = async () => {};
let busy = false;

/** The newest `n` games of each team; `season` is the major patch ("16") or "" for all. `games` is sorted newest first. */
function chooseGames(games, teams, n, season) {
  const picked = new Set();
  for (const team of teams.filter(Boolean)) {
    for (const g of games.filter((g) => g.teams.includes(team) && (!season || g.patch.startsWith(`${season}.`))).slice(0, n)) picked.add(g.id);
  }
  return games.filter((g) => picked.has(g.id));
}

async function getText(path) {
  const r = await fetch(path, { cache: "no-store" });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.text();
}

/** Draft statistics of the library, or null. */
export async function fetchDraftMeta() {
  try {
    return await getText("/api/library/meta");
  } catch {
    return null;
  }
}

const selection = () => ({ us: $("lib-us").value, them: $("lib-them").value, n: Number($("lib-n").value), season: $("lib-season").value });

function renderCount() {
  if (!index || busy) return;
  const s = selection();
  const list = chooseGames(index.games, [s.us, s.them], s.n, s.season);
  const count = (team) => list.filter((g) => g.teams.includes(team)).length;
  $("lib-status").textContent = s.us === s.them ? t("lib_same") : t("lib_count", { us: count(s.us), them: count(s.them), mb: (list.reduce((a, g) => a + g.bytes, 0) / 1e6).toFixed(1) });
  $("lib-load").disabled = s.us === s.them || !list.length;
}

export function relabelLibrary() {
  relabelImport();
  if (!index) return;
  const keep = { us: $("lib-us").value, them: $("lib-them").value };
  const options = (value) => index.teams.map((x) => `<option value="${esc(x.name)}"${x.name === value ? " selected" : ""}>${esc(x.name)} · ${esc(t("games_n", { n: x.games }))}</option>`).join("");
  $("lib-us").innerHTML = options(keep.us);
  $("lib-them").innerHTML = options(keep.them);
  renderCount();
}

async function load() {
  if (busy || !index) return; // no library (yet): the button is hidden, but a keyboard shortcut or a script may still press it
  busy = true;
  $("lib-load").disabled = true;
  const s = selection();
  try {
    const list = chooseGames(index.games, [s.us, s.them], s.n, s.season);
    const out = new Array(list.length);
    let next = 0, done = 0;
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let i = next++; i < list.length; i = next++) {
        out[i] = { id: list[i].id, text: await getText(`/api/library/games/${encodeURIComponent(list[i].id)}`) };
        $("lib-status").textContent = t("lib_loading", { n: ++done, of: list.length });
      }
    }));
    await onLoad(out, { us: s.us, them: s.them });
  } finally {
    busy = false;
    $("lib-load").disabled = false;
    renderCount(); // also after a failure: "loading 3 of 4" would stay for ever
  }
}

export async function initLibrary(opts) {
  onLoad = opts.onLoad;
  $("lib-load").onclick = () => load().catch(opts.showError);
  for (const id of ["lib-us", "lib-them", "lib-n", "lib-season"]) $(id).onchange = renderCount;
  if (!(await readIndex())) return; // static host
  // A new library also has new draft statistics.
  initImport({ showError: opts.showError, onDone: () => Promise.all([readIndex(), opts.onImport()]) });
}

/** Shows the library if there is one. False if there is no ARGUS server. */
async function readIndex() {
  try {
    const j = JSON.parse(await getText("/api/library"));
    if (j.format !== "argus-library/v1" || !Array.isArray(j.games) || !j.teams?.length) return true;
    index = j;
  } catch {
    return false;
  }
  const has = (name) => index.teams.find((x) => x.name === name);
  const us = has($("lib-us").value) ?? index.teams.find((x) => /cloud9/i.test(x.name)) ?? index.teams[0];
  const them = [has($("lib-them").value), ...index.teams].find((x) => x && x !== us);
  $("lib-us").innerHTML = `<option value="${esc(us.name)}" selected></option>`;
  $("lib-them").innerHTML = `<option value="${esc(them?.name ?? "")}" selected></option>`;
  $("lib").hidden = false;
  relabelLibrary();
  return true;
}
