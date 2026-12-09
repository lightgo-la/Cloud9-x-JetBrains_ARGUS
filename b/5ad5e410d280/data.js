// Which matches are loaded (samples, files, library), and what follows from a change.
import { $, A, analysedTeam, clearError, matchup, option, refreshChampions, S, showError } from "./core.js";
import { renderMacro } from "./scout.js";
import { applyTeams, setDraft } from "./draft.js";
import { Argus } from "./pkg/argus_wasm.js";
import { local } from "./dom.js";
import { t } from "./i18n.js";
import { renderScenarios } from "./scenarios.js";
import { renderSimulation } from "./simulation.js";
import { clearMatches, saveMatches, storedMatches } from "./store.js";
import { fetchDraftMeta } from "./library.js";
import { relabelIntro } from "./intro.js";

let version = 0; // counts what was loaded, so that late samples do not land in other data

/**
 * Loads the sample games. With `quick` only those of the first matchup; the returned function fetches the others. Call it when the app is
 * usable: they would hold up everything else on a slow line. They are dropped if other matches were loaded in the meantime.
 */
export async function loadSamples({ quick = false } = {}) {
  const before = version;
  const man = await (await fetch("samples/manifest.json")).json();
  const get = (files) => Promise.all(files.map(async (f) => {
    const r = await fetch(`samples/${f}`);
    if (!r.ok) throw new Error(`samples/${f}: HTTP ${r.status}`);
    return r.text();
  }));
  const first = quick ? man.games_per_pair : man.files.length;
  const texts = await get(man.files.slice(0, first));
  if (version !== before) return () => Promise.resolve(); // the coach was faster and loaded matches: those count
  const t0 = performance.now();
  A.clear_matches();
  for (const s of texts) A.load_match(s);
  S.parseMs = performance.now() - t0;
  S.synthetic = true;
  S.pending = man.files.length - texts.length;
  afterDataChange();
  const mine = version;
  return () => S.pending && mine === version ? get(man.files.slice(first)).then((more) => {
    if (mine !== version) return;
    const t1 = performance.now();
    for (const s of more) A.load_match(s);
    S.parseMs += performance.now() - t1;
    S.pending = 0;
    afterDataChange();
  }).catch((e) => {
    console.warn("further samples not loaded:", e);
    if (mine !== version) return;
    S.pending = 0;
    renderDataMenu();
  }) : Promise.resolve();
}

/** The matches loaded in an earlier visit; false if there are none. */
export async function loadStored() {
  const stored = await storedMatches();
  const t0 = performance.now();
  let n = 0;
  for (const m of stored) {
    try { A.load_match(m.text); n++; } catch (e) { console.warn(`stored match ${m.id} skipped:`, e); }
  }
  if (!n) return false;
  S.parseMs = performance.now() - t0;
  S.synthetic = false;
  S.pending = 0;
  afterDataChange();
  return true;
}

export async function resetToSamples() {
  if (!S.synthetic && !confirm(t("reset_confirm", { n: S.matchCount }))) return;
  clearError();
  delete document.body.dataset.reset;
  await loadSamples(); // first: if they cannot be fetched, nothing is lost
  if (!S.synthetic) return; // files or professional games came in meanwhile: those count, and stay stored
  await clearMatches();
  S.unsaved = false;
  renderDataMenu();
  document.body.dataset.reset = "1"; // the stored files are gone too: a reload now shows the samples (for automated checks)
}

export async function loadFiles(files) {
  clearError();
  // Try the files on a spare engine first: the loaded data is only touched once something is readable.
  const readable = [], errors = [];
  const trial = new Argus();
  for (const f of files) {
    try {
      const text = await f.text();
      readable.push({ id: JSON.parse(trial.load_match(text)).match_id, text });
    } catch (e) {
      const m = String(e.message ?? e);
      errors.push(`${f.name}: ${m.startsWith("not played on Summoner's Rift") ? t("load_map") : m}`);
    }
  }
  trial.free();
  if (errors.length) showError(new Error(errors.join(" · ")));
  if (!readable.length) return;
  const replace = S.synthetic;
  if (replace) { A.clear_matches(); S.synthetic = false; S.pending = 0; }
  const t0 = performance.now();
  for (const m of readable) A.load_match(m.text);
  S.parseMs = performance.now() - t0;
  afterDataChange();
  S.unsaved = !(await saveMatches(readable, { replace }));
  renderDataMenu();
}

/** Games from the library replace everything that is loaded; the chosen teams become the matchup. */
export async function loadLibraryGames(list, teams) {
  clearError();
  // On a spare engine first: a damaged game must not leave the loaded ones half replaced.
  const trial = new Argus();
  try {
    for (const m of list) {
      try { trial.load_match(m.text); } catch (e) { throw new Error(`${m.id}: ${e.message ?? e}`); }
    }
  } finally { trial.free(); }
  A.clear_matches();
  const t0 = performance.now();
  for (const m of list) A.load_match(m.text);
  S.parseMs = performance.now() - t0;
  S.synthetic = false;
  S.pending = 0;
  local.set("argus.us", teams.us);
  local.set("argus.them", teams.them);
  afterDataChange();
  S.unsaved = !(await saveMatches(list, { replace: true }));
  renderDataMenu();
}

// ---------------------------------------------------------------- draft statistics of the library

let draftMeta = null; // text of meta.json
const META_KEY = "argus.meta";

function applyDraftMeta() {
  const on = draftMeta && $("d-meta").checked;
  S.meta = JSON.parse(A.load_draft_meta(on ? draftMeta : ""));
  refreshChampions(); // professionals play some champions in more roles
  if (S.draft) setDraft(A.draft_state());
}

export function labelDraftMeta() {
  if (!draftMeta) return;
  const m = S.metaInfo;
  $("d-meta-text").textContent = t("meta_on", { p: m.patch, n: m.games.toLocaleString() });
}

/** `pending`: the statistics asked for earlier, so that the first screen does not wait for the answer. */
export async function initDraftMeta(pending = fetchDraftMeta()) {
  draftMeta = await pending;
  if (!draftMeta) return;
  try {
    S.metaInfo = JSON.parse(A.load_draft_meta(draftMeta));
  } catch (e) {
    console.warn("draft statistics ignored:", e);
    draftMeta = null;
    return;
  }
  $("d-meta").checked = local.get(META_KEY) !== "0";
  $("d-meta-label").hidden = false;
  $("d-meta").onchange = () => {
    local.set(META_KEY, $("d-meta").checked ? "1" : "0");
    applyDraftMeta();
  };
  labelDraftMeta();
  applyDraftMeta();
}

export function renderDataMenu() {
  const n = S.matchCount ?? 0;
  $("data-label").textContent = t(S.synthetic ? "data_label_sample" : "data_label", { n });
  $("data-menu").classList.toggle("sample", !!S.synthetic);
  $("data-note").textContent = t(S.synthetic ? "synthetic" : S.grid ? "data_grid" : "data_real");
  $("m-count").textContent = t("matches_loaded", { n }) + (S.pending ? ` · ${t("samples_pending", { n: S.pending })}` : "");
  $("m-unsaved").hidden = !S.unsaved;
  relabelIntro(); // it says whether these are sample games
}

function afterDataChange() {
  version++;
  const teams = JSON.parse(A.teams());
  const matches = JSON.parse(A.matches());
  S.matchCount = matches.length;
  S.grid = matches.length > 0 && matches.every((m) => m.match_id.startsWith("GRID-"));
  S.teams = teams;
  renderDataMenu();
  // Average of pre-dragon wards over the loaded teams, for context on the vision card. (With professional games the league comparison says it.)
  const vals = teams.map((x) => JSON.parse(A.profile(x.team)).tendency.dragon_wards_per_window);
  S.leagueVision = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  fillMatchup(teams);
}

/** The matchup the demo and the example answers are about; other loaded games keep their own. */
export const DEMO_TEAMS = { us: "Team Azure", them: "Red Lynx" };
export function chooseDemoTeams() {
  if (!S.synthetic) return;
  $("g-us").value = DEMO_TEAMS.us;
  $("g-them").value = DEMO_TEAMS.them;
}

const teamLabel = (x) => `${x.team} · ${t("games_n", { n: x.games })}`;
/** The team lists after a change of language. */
export function relabelMatchup() {
  for (const id of ["g-us", "g-them"]) for (const o of $(id).options) if (o.value) o.textContent = teamLabel(S.teams.find((x) => x.team === o.value));
}

function fillMatchup(teams) {
  const saved = { us: local.get("argus.us") ?? $("g-us").value, them: local.get("argus.them") ?? $("g-them").value };
  const has = (n) => teams.some((x) => x.team === n);
  const us = has(saved.us) ? saved.us : teams.find((x) => x.team === DEMO_TEAMS.us)?.team ?? teams[0]?.team ?? "";
  const them = has(saved.them) && saved.them !== us ? saved.them : teams.find((x) => x.team !== us && x.team === DEMO_TEAMS.them)?.team ?? teams.find((x) => x.team !== us)?.team ?? "";
  const opts = (sel) => option("", "—", !sel) + teams.map((x) => option(x.team, teamLabel(x), x.team === sel)).join("");
  $("g-us").innerHTML = opts(us);
  $("g-them").innerHTML = opts(them);
  onMatchupChange();
}

export function onMatchupChange() {
  const m = matchup();
  local.set("argus.us", m.us);
  local.set("argus.them", m.them);
  S.matchup = { "g-us": m.us, "g-them": m.them };
  S.team = analysedTeam();
  applyTeams();
  relabelIntro(); // the demo text names the team
  renderMacro();
  renderScenarios();
  renderSimulation();
}
