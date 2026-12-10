// Step 3: strategy scenarios, from AI or from the data. They are simulated in simulation.js.
import { A, matchup } from "./core.js";
import { champTextOf, koreanNamesIn, withKoreanNames } from "./champions.js";
import { t, tIn, getLang } from "./i18n.js";
import { $, esc, keepFocus, local, mmss, sseEvents } from "./dom.js";
import { currentResults, forgetResults, pct, pp, renderSimulation, runSimulation, simulationReport } from "./simulation.js";
import { aiOffline, aiReady, ERROR_KEYS, fmtUsd, providerName } from "./assist.js";

const LIB_KEY = "argus.scenarios.v1";
export const MAX_SIM = 3;
const PLAN_FIELDS = {
  jungle_start: ["topside", "botside"],
  level1: ["invade", "defend", "standard"],
  first_gank: ["top", "mid", "bot", "none"],
  gank_timing: ["early", "standard", "late"],
  jungle_focus: ["gank", "counter_gank", "farm"],
  vision: ["low", "medium", "high"],
  objective_focus: ["dragon", "top_side", "balanced"],
  lane_swap: [true, false],
  late_formation: ["one_three_one", "one_four", "grouped"],
  tempo: ["early", "balanced", "scaling"],
};

let switchTab = () => {};
let lib = [];
let aiCtl = null;
const uid = () => `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const MAX_TRANSLATE = 10; // plans per request, as the server takes them

// ------------------------------------------------------------------ library

const strings = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string"));
const codes = (v) => Array.isArray(v) && v.every((e) => typeof e?.code === "string" && Number.isFinite(e.value));
const phasesOk = (v) => Array.isArray(v) && v.every((p) => p && typeof p.goal === "string" && Array.isArray(p.actions) && strings(p.actions));
/** What the cards can draw. A stored list can be damaged or from another version: one bad plan must not stop the app. */
function sound(s) {
  return s && typeof s.id === "string" && ["ai", "data", "custom"].includes(s.source)
    && s.plan && Object.entries(PLAN_FIELDS).every(([f, values]) => values.includes(s.plan[f]))
    && strings(s.win_conditions) && strings(s.risks) && ["title", "summary", "opponent_response"].every((k) => s[k] === undefined || typeof s[k] === "string")
    && (s.phases === undefined || (phasesOk(s.phases) && s.phases.every((p) => typeof p.window === "string")))
    && (s.base === undefined || (typeof s.base?.template === "string" && codes(s.base.evidence)))
    && (s.tuned === undefined || (Array.isArray(s.tuned) && s.tuned.every((c) => PLAN_FIELDS[c?.field]?.includes(c.value))))
    && (s.copy === undefined || Number.isInteger(s.copy))
    && (s.source === "data" ? typeof s.template === "string" && codes(s.evidence) : strings(s.evidence));
}
/** A stored translation: the same texts as a plan has. */
const translationOk = (w) => w && typeof w === "object" && ["title", "summary", "opponent_response"].every((k) => typeof w[k] === "string")
  && ["win_conditions", "risks", "evidence"].every((k) => Array.isArray(w[k]) && strings(w[k])) && phasesOk(w.phases);

function load() {
  try {
    const v = JSON.parse(local.get(LIB_KEY) || "[]");
    const good = Array.isArray(v) ? v.filter(sound) : [];
    for (const s of good) if (s.tr !== undefined && !(s.tr && typeof s.tr === "object" && Object.values(s.tr).every(translationOk))) delete s.tr; // translated again
    if (good.length < v.length) console.warn(`${v.length - good.length} stored plans skipped: damaged`);
    return good;
  } catch {
    return [];
  }
}
function save() {
  local.set(LIB_KEY, JSON.stringify(lib, (k, v) => (k === "_editing" ? undefined : v)));
}
/** Changes the list (`change` may return a new one), stores it and shows it. */
export function updateLibrary(change) {
  lib = change(lib) ?? lib;
  save();
  renderScenarios();
}
/** A copy without UI-only state (edit mode). */
export const cloneScenario = (s) => {
  const c = structuredClone(s);
  delete c._editing;
  delete c.batch;
  delete c.demo; // a copy belongs to the coach
  return c;
};
export function scenarios() {
  return lib;
}

export const valueLabel = (field, v) => t(`pv_${field}_${v}`);
const laneLabel = (l) => (l ? t(`lane_${l}`) : "—");

const HANGUL = /[\uAC00-\uD7A3]/;

/**
 * The words a plan was written with, in one language: by the AI, or by the coach's ARGUS of an earlier version. The texts of the
 * templates are not among them: a plan from the data, also when edited (`base`), says them in the language of the page.
 */
function ownWords(s) {
  const made = s.source === "data" || !!s.base;
  return {
    title: made ? "" : s.title ?? "",
    summary: made ? "" : s.summary ?? "",
    phases: (s.phases ?? []).map((p) => ({ goal: p.goal, actions: p.actions })),
    win_conditions: s.win_conditions ?? [],
    risks: s.risks ?? [],
    opponent_response: s.opponent_response ?? "",
    evidence: made ? [] : s.evidence ?? [],
  };
}
const allWords = (w) => [w.title, w.summary, w.opponent_response, ...w.evidence, ...w.win_conditions, ...w.risks, ...w.phases.flatMap((p) => [p.goal, ...p.actions])].join(" ");

/**
 * The language of a plan's own words, whatever the AI was asked for; null if it has none. By the letters most of it is written in:
 * a Korean player name does not make an English plan Korean. A syllable block counts for two letters.
 */
export function writtenIn(s) {
  const text = allWords(ownWords(s));
  if (!text.trim()) return null;
  const syllables = [...text].filter((c) => HANGUL.test(c)).length, latin = text.match(/[A-Za-z]/g)?.length ?? 0;
  return syllables > 0 && syllables * 2 >= latin ? "ko" : "en";
}

// ------------------------------------------------------------------ plans of earlier versions

// Before 1.0.2 a data plan that was edited, or changed in step 4, kept its title, summary and evidence as words of the language it
// was changed in ("… · First gank: Mid"); only `template` was left of what it came from. Such a plan is made an edited data plan
// again, so that it follows the language without an AI: its figures come from the data plan of the same template for the same
// opponent, the changes from its title.
let suggested = null; // the data plans of the current matchup, for one turn of the event loop
function dataPlans() {
  if (!suggested) {
    try {
      suggested = JSON.parse(A.scenario_suggest()).scenarios;
    } catch {
      suggested = [];
    }
    queueMicrotask(() => (suggested = null));
  }
  return suggested;
}

function upgrade(s) {
  if (s.source !== "custom" || s.base || typeof s.template !== "string" || (s.matchup?.them && s.matchup.them !== matchup().them)) return;
  const like = dataPlans().find((x) => x.template === s.template);
  if (!like) return;
  const title = s.title ?? "";
  const tuned = [];
  for (const [f, values] of Object.entries(PLAN_FIELDS))
    for (const v of values)
      if (s.plan[f] === v && ["en", "ko"].some((l) => title.includes(` · ${tIn(l, `f_${f}`)}: ${tIn(l, `pv_${f}_${v}`)}`))) tuned.push({ field: f, value: v });
  const copy = Number(/ \((\d+)\)$/.exec(title)?.[1]) || undefined;
  Object.assign(s, { base: { template: s.template, evidence: like.evidence, confidence: like.confidence }, tuned: tuned.length ? tuned : undefined, copy, title: undefined, summary: undefined, evidence: undefined, template: undefined, confidence: undefined });
  queueMicrotask(save);
}

/**
 * Everything a plan says, in the language of the page: the templates of a data plan, the words of the AI or their translation
 * (`missing` while there is none), and the changes made in step 4.
 */
export function texts(s) {
  upgrade(s);
  const lang = getLang(), from = writtenIn(s);
  const tr = from && from !== lang ? s.tr?.[lang] : null;
  const own = ownWords(s);
  const w = tr ? { ...tr, phases: own.phases.map((p, i) => tr.phases[i] ?? p) } : own;
  const made = s.source === "data" ? s : s.base;
  const gen = made ? templateTexts(made) : null;
  const tuned = (s.tuned ?? []).map((c) => ` · ${t(`f_${c.field}`)}: ${valueLabel(c.field, c.value)}`).join("");
  return {
    title: `${gen?.title ?? w.title}${tuned}${s.copy ? ` (${s.copy})` : ""}`,
    summary: gen?.summary ?? w.summary,
    evidence: gen?.evidence ?? w.evidence,
    phases: (s.phases ?? []).map((p, i) => ({ window: p.window, goal: w.phases[i].goal, actions: w.phases[i].actions })),
    win_conditions: w.win_conditions,
    risks: w.risks,
    opponent_response: w.opponent_response,
    from,
    translated: !!tr,
    missing: !!(from && from !== lang && !tr),
  };
}

/** Title, summary and evidence of a template (`s` or the `base` of an edited plan: template + codes), in the language of the page. */
function templateTexts(s) {
  const e0 = s.evidence?.[0] ?? {};
  const lane = laneLabel(e0.lane);
  const evidence = (s.evidence ?? []).map((e) => {
    // "more:grouped" / "less:grouped": the opponent compared with all professional teams.
    const league = /^(more|less):(\w+)$/.exec(e.code);
    if (league) return t(`ev_${league[1]}`, { trait: t(`tr_${league[2]}`), pct: pct(Math.min(0.99, e.value)) });
    if (e.change) return t("ev_tuned", { field: t(`f_${e.change.field}`), value: valueLabel(e.change.field, e.change.value), d: pp(e.value) });
    // Differences between the two compositions are said in words: which way, and how much of the five points of the ratings.
    const edge = /_edge$/.test(e.code) ? (Math.abs(e.value) < 0.15 ? "_even" : e.value > 0 ? "_up" : "_down") : "";
    const vars = { lane: laneLabel(e.lane), pct: pct(e.value), v: Math.abs(e.value).toFixed(1), t: mmss(e.value) };
    return t(`ev_${e.code}${edge}`, vars);
  });
  if (s.confidence != null) evidence.push(t("ev_confidence", { pct: s.confidence >= 0.95 ? "95%+" : pct(s.confidence) }));
  return { title: t(`tpl_${s.template}_title`), summary: t(`tpl_${s.template}_summary`, { lane, share: pct(e0.value) }), evidence };
}

function add(list) {
  const { us, them } = matchup();
  // On top of the library and in their own order: the first suggestion answers the opponent's most distinctive trait.
  lib.unshift(...list.map((s) => ({ ...s, id: uid(), created: Date.now(), matchup: { us, them }, selected: false })));
  // Keep the newest batch selected for simulation (up to the limit).
  lib.forEach((s, i) => (s.selected = i < Math.min(list.length, MAX_SIM)));
  save();
  renderScenarios();
}

// ------------------------------------------------------------------ inputs

export function inputs() {
  try {
    return JSON.parse(A.scenario_inputs());
  } catch {
    return null;
  }
}

function inputsHtml(inp) {
  if (!inp) return "";
  const o = inp.opponent;
  const picks = (list) => (list.length ? list.map((p) => `${esc(champTextOf(p.champion))} <span class="muted">${t(p.role)}</span>`).join(", ") : `<span class="muted">${t("sc_no_picks")}</span>`);
  const notes = [];
  if (!inp.opponent_team) notes.push(t("sc_no_opponent"));
  if (o && !o.ganks_reliable) notes.push(t("gank_unreliable"));
  if (inp.neutral_roles.us + inp.neutral_roles.them > 0) notes.push(t("sc_neutral_roles", { us: inp.neutral_roles.us, them: inp.neutral_roles.them }));
  return `
    <dl class="kv">
      <dt>${t("them")}</dt><dd><b>${esc(inp.opponent_team ?? "—")}</b> <span class="muted">${t("games_n", { n: inp.opponent_games })}</span></dd>
      <dt>${t("sc_tendency")}</dt><dd>${t("sc_tendency_line", { top: pct(o.gank_share[0]), mid: pct(o.gank_share[1]), bot: pct(o.gank_share[2]), inv: pct(o.invade_rate), ts: pct(o.topside_rate), w: o.dragon_wards_per_window.toFixed(1), f131: pct(o.formation[0]), f14: pct(o.formation[1]), fg: pct(o.formation[2]) })}</dd>
      <dt>${t("sc_our_picks")}</dt><dd>${picks(inp.our_picks)}</dd>
      <dt>${t("sc_their_picks")}</dt><dd>${picks(inp.their_picks)}</dd>
    </dl>
    ${notes.map((n) => `<div class="note small">${esc(n)}</div>`).join("")}`;
}

/** What the AI scenario generator sees. */
export function scenarioAIContext() {
  const inp = inputs();
  return withKoreanNames({ matchup: matchup(), simulator_inputs: inp, existing_scenarios: lib.slice(0, 6).map((s) => ({ title: texts(s).title, plan: s.plan })) });
}

// ------------------------------------------------------------------ generation

// The status line is kept as a builder so a language switch re-renders it in the new language.
let status = { cls: "", build: () => "" };
function setStatus(build, cls = "") {
  status = { cls, build: typeof build === "function" ? build : () => build };
  paintStatus();
}
function paintStatus() {
  $("sc-status").className = `small ${status.cls}`;
  $("sc-status").innerHTML = status.build();
}

export function generateFromData() {
  const r = JSON.parse(A.scenario_suggest());
  add(r.scenarios.map((s) => ({ source: "data", template: s.template, plan: s.plan, evidence: s.evidence, confidence: s.confidence })));
  const n = r.scenarios.length, o = r.inputs.opponent, games = r.inputs.opponent_games;
  // General plans must not look like an answer to this opponent.
  const general = !r.inputs.opponent_team ? "" : !o.enough_games ? "sc_few_games" : o.traits && !r.scenarios.some((s) => s.confidence != null) ? "sc_no_trait" : "";
  setStatus(() => `✓ ${esc(t("sc_added", { n }))}${general ? ` ${esc(t(general, { n: games }))}` : ""}`, "ok");
}

/** Fills steps 3 and 4 for the demo: plans from the data, simulated. Plans of an earlier demo are replaced. */
export function demoPlans() {
  lib = lib.filter((s) => !s.demo);
  const before = lib.length;
  generateFromData();
  lib.slice(0, lib.length - before).forEach((s) => (s.demo = true));
  save();
  runSimulation();
}

/** The demo's plans lead the library unchanged, and with `simulated` they are what the results show. */
export function showsDemoPlans(simulated) {
  const top = lib.slice(0, 3);
  const r = simulated ? currentResults() : null;
  return top.length === 3 && top.every((s) => s.demo && s.source === "data") && (!simulated || (r?.runs === 2000 && r.seed === 2026 && r.results.map((x) => x.id).join() === top.map((s) => s.id).join()));
}

/** A scenario streamed by the server: shown at once, in order, at the top of the library. */
function insertStreamed(batch, index, s, asked) {
  const here = matchup().them === asked.them; // the coach may have moved on to another opponent
  if (index === 0 && here) lib.forEach((x) => (x.selected = false));
  const pos = Math.min(index, lib.filter((x) => x.batch === batch).length);
  lib.splice(pos, 0, { ...s, id: uid(), created: Date.now(), matchup: asked, batch, selected: here && index < MAX_SIM });
  save();
  renderScenarios();
}
function removeBatch(batch) {
  lib = lib.filter((x) => x.batch !== batch);
  save();
  renderScenarios();
}

const lastSentence = (text) => {
  const last = text.trim().split(/(?<=[.!?。])\s+|\n+/).filter(Boolean).at(-1) ?? "";
  return last.length > 160 ? `…${last.slice(-160)}` : last;
};

async function generateWithAI() {
  if (aiCtl) return;
  aiCtl = new AbortController();
  $("sc-ai").disabled = true;
  $("sc-stop").hidden = false;
  const t0 = Date.now();
  const lang = getLang();
  const batch = uid();
  const { us, them } = matchup(), asked = { us, them };
  let streamed = 0;
  let chars = 0;
  let thought = "";
  const secs = () => Math.round((Date.now() - t0) / 1000);
  const waiting = () => {
    const line = streamed ? t("sc_streaming", { n: streamed, s: secs() }) : chars ? `${t("sc_writing", { n: chars })} · ${t("as_elapsed", { s: secs() })}` : t("as_thinking_s", { s: secs() });
    return `<span class="dots">${esc(line)}</span>${!streamed && thought ? `<div class="think-now">${esc(lastSentence(thought))}</div>` : ""}${secs() >= 60 && !streamed ? `<div class="slow">${esc(t("as_slow_hint"))}</div>` : ""}`;
  };
  setStatus(waiting);
  const timer = setInterval(paintStatus, 1000);
  try {
    const res = await fetch("/api/scenarios", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lang, effort: $("sc-effort").value || "medium", count: Number($("sc-count").value), intent: $("sc-intent").value.trim(), context: scenarioAIContext() }),
      signal: aiCtl.signal,
    });
    if (!res.headers.get("content-type")?.startsWith("text/event-stream")) {
      const j = await res.json().catch(() => ({}));
      const kind = [404, 405, 501].includes(res.status) ? "no_server" : j.kind ?? "other";
      throw Object.assign(new Error(j.error ?? `HTTP ${res.status}`), { kind });
    }
    for await (const { event: ev, data } of sseEvents(res)) {
      if (ev === "progress") {
        chars = data.chars;
        paintStatus();
      } else if (ev === "thinking") {
        thought += data.text;
        paintStatus();
      } else if (ev === "scenario") {
        insertStreamed(batch, data.index, { source: "ai", lang, ...data.scenario }, asked);
        streamed++;
        paintStatus();
      } else if (ev === "reset") {
        removeBatch(batch);
        streamed = 0;
      } else if (ev === "done") {
        const final = data.scenarios.map((s) => ({ source: "ai", lang, ...s }));
        // The streamed cards are the same validated objects; only rebuild if they differ in number.
        if (lib.filter((x) => x.batch === batch).length !== final.length) {
          removeBatch(batch);
          final.forEach((s, k) => insertStreamed(batch, k, s, asked));
        }
        const n = final.length;
        const u = data.usage ?? {};
        const model = data.model;
        const took = secs();
        setStatus(() => `✓ ${esc(t("sc_added", { n }))} <span class="muted">${esc(model)} · ${esc(t("as_cost", { c: fmtUsd(u.cost_usd ?? 0), s: fmtUsd(u.session_usd ?? 0) }))} · ${esc(t("as_elapsed", { s: took }))}</span>`, "ok");
      } else if (ev === "refusal") throw Object.assign(new Error(""), { kind: "refusal", category: data.category });
      else if (ev === "error") throw Object.assign(new Error(data.message), { kind: data.kind });
    }
  } catch (e) {
    const kept = lib.filter((x) => x.batch === batch).length;
    const keptNote = () => (kept ? ` ${esc(t("sc_kept", { n: kept }))}` : "");
    if (e.name === "AbortError") setStatus(() => esc(t("as_stopped")) + keptNote(), "muted");
    else {
      const key = { invalid_output: "sc_err_invalid", truncated: "sc_err_invalid" }[e.kind] ?? ERROR_KEYS[e.kind] ?? (e instanceof TypeError ? "as_err_no_server" : "as_err_other");
      const msg = e.message ?? "";
      const cat = e.category ?? "—";
      setStatus(() => `✕ ${esc(t(key, { message: msg, category: cat, name: providerName() }))}${keptNote()} ${esc(t("sc_try_data"))}`, "err");
    }
  } finally {
    clearInterval(timer);
    aiCtl = null;
    renderAI();
    $("sc-stop").hidden = true;
  }
}

// ------------------------------------------------------------------ scenario cards

function planChips(s, editing) {
  return Object.entries(PLAN_FIELDS)
    .map(([f, values]) => {
      const v = s.plan[f];
      if (!editing) return `<span class="pchip" title="${esc(t(`f_${f}`))}"><i>${esc(t(`f_${f}`))}</i>${esc(valueLabel(f, v))}</span>`;
      const opts = values.map((x) => `<option value="${String(x)}"${x === v ? " selected" : ""}>${esc(valueLabel(f, x))}</option>`).join("");
      return `<label class="pedit"><span>${esc(t(`f_${f}`))}</span><select data-field="${f}">${opts}</select></label>`;
    })
    .join("");
}

/** The language a plan was written in, while it is not translated (… while it is being), or that it was. */
function langBadge(s, tx) {
  if (tx.translated) return `<span class="badge lang" title="${esc(t("sc_translated_tip"))}">${tx.from.toUpperCase()} → ${getLang().toUpperCase()}</span>`;
  if (!tx.missing) return "";
  return `<span class="badge lang" title="${esc(t("sc_lang_tip"))}">${tx.from.toUpperCase()}${asking.has(`${s.id}:${getLang()}`) ? " …" : ""}</span>`;
}

function cardHtml(s, i) {
  const tx = texts(s);
  const editing = s._editing;
  const list = (title, items) => (items?.length ? `<div class="sub"><b>${esc(title)}</b><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "");
  const phases = tx.phases.length
    ? `<details class="phases"><summary>${esc(t("sc_phases"))}</summary>${tx.phases.map((p) => `<div class="phase"><span class="win">${esc(p.window)}</span><div><b>${esc(p.goal)}</b><ul>${p.actions.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></div></div>`).join("")}</details>`
    : "";
  const other = s.matchup?.them && s.matchup.them !== matchup().them ? `<span class="badge other" title="${esc(t("sc_other_matchup_tip"))}">vs ${esc(s.matchup.them)}</span>` : "";
  return `<article class="sc-card${s.selected ? " sel" : ""}" data-id="${s.id}">
    <header>
      <label class="check pick" title="${esc(t("sc_pick_tip"))}"><input type="checkbox" data-act="select" ${s.selected ? "checked" : ""}><span>${esc(t("sc_for_sim"))}</span></label>
      <span class="badge ${s.source}">${s.source === "ai" ? "✦ AI" : esc(t(s.source === "custom" ? "sc_badge_custom" : "sc_badge_data"))}</span>${langBadge(s, tx)}${other}
    </header>
    <h3>${i + 1}. ${esc(tx.title)}</h3>
    <p>${esc(tx.summary)}</p>
    <div class="pchips">${planChips(s, editing)}</div>
    ${phases}
    ${list(t("sc_win_conditions"), tx.win_conditions)}
    ${list(t("sc_risks"), tx.risks)}
    ${tx.opponent_response ? `<div class="sub"><b>${esc(t("sc_response"))}</b> ${esc(tx.opponent_response)}</div>` : ""}
    ${list(t("sc_evidence"), tx.evidence)}
    <footer class="row">
      <button class="primary" data-act="simulate">${esc(t("sc_simulate_one"))}</button>
      <button class="ghost" data-act="edit">${esc(t(editing ? "sc_done_edit" : "sc_edit"))}</button>
      <button class="ghost" data-act="dup">${esc(t("sc_duplicate"))}</button>
      <button class="ghost" data-act="del">${esc(t("sc_delete"))}</button>
    </footer>
  </article>`;
}

export function renderScenarios() {
  const inp = inputs();
  $("sc-inputs").innerHTML = inputsHtml(inp);
  $("sc-effort").innerHTML = ["low", "medium", "high"].map((e) => `<option value="${e}"${e === ($("sc-effort").value || "medium") ? " selected" : ""}>${esc(t(`as_effort_${e}`))}</option>`).join("");
  const sel = lib.filter((s) => s.selected).length;
  $("sc-count-label").textContent = t("sc_count_label", { n: lib.length, s: sel, max: MAX_SIM });
  $("sc-simulate").disabled = sel === 0;
  $("sc-clear").disabled = lib.length === 0;
  $("sc-empty").hidden = lib.length > 0;
  $("sc-empty").innerHTML = `<b>${esc(t("sc_empty_title"))}</b><p>${esc(t(aiOffline() ? "sc_empty_offline" : "sc_empty_body"))}</p><button class="primary" data-fill="plans">${esc(t("sc_data"))}</button>`;
  renderAI();
  // Cards are drawn again on every change: what was unfolded stays unfolded.
  const open = new Set([...$("sc-list").querySelectorAll("details[open]")].map((d) => d.closest("[data-id]")?.dataset.id));
  keepFocus($("sc-list"), () => ($("sc-list").innerHTML = lib.map(cardHtml).join("")));
  for (const d of $("sc-list").querySelectorAll("details")) if (open.has(d.closest("[data-id]")?.dataset.id)) d.open = true;
  paintStatus();
  translateMissing();
}

// ------------------------------------------------------------------ translation

// Plans written in the other language are translated by the AI once, when they are shown, and kept with the plan. Without an AI
// they are shown as written, with their language on the card; a translation that failed is not asked again until the next start.
const asking = new Set();
const failed = new Set();

async function translateMissing() {
  if (!aiReady()) return;
  const lang = getLang();
  const key = (s) => `${s.id}:${lang}`;
  const todo = lib.filter((s) => texts(s).missing && !asking.has(key(s)) && !failed.has(key(s))).slice(0, MAX_TRANSLATE);
  if (!todo.length) return;
  todo.forEach((s) => asking.add(key(s)));
  const words = todo.map(ownWords);
  let got = null;
  try {
    const res = await fetch("/api/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lang, scenarios: words, names: lang === "ko" ? koreanNamesIn(JSON.stringify(words)) : {} }),
    });
    if (res.headers.get("content-type")?.startsWith("text/event-stream")) for await (const { event, data } of sseEvents(res)) if (event === "done") got = data.scenarios;
  } catch {
    // shown as written
  } finally {
    todo.forEach((s, i) => {
      asking.delete(key(s));
      if (got?.[i] && translationOk(got[i])) s.tr = { ...s.tr, [lang]: got[i] };
      else failed.add(key(s));
    });
    save();
    renderScenarios();
    renderSimulation();
  }
}

/** Without a server there is no AI: say so on the button instead of after a click. */
function renderAI() {
  const off = aiOffline();
  $("sc-ai").disabled = off || !!aiCtl;
  $("sc-ai-off").hidden = !off;
  $("sc-data").classList.toggle("primary", off);
}

function onCardClick(e) {
  const card = e.target.closest(".sc-card");
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!card || !act) return;
  const s = lib.find((x) => x.id === card.dataset.id);
  if (!s) return;
  if (act === "select") {
    if (!s.selected && lib.filter((x) => x.selected).length >= MAX_SIM) {
      e.preventDefault();
      setStatus(() => esc(t("sc_max_selected", { max: MAX_SIM })), "warn");
      return;
    }
    s.selected = !s.selected;
  } else if (act === "edit") s._editing = !s._editing;
  else if (act === "dup") lib.splice(lib.indexOf(s) + 1, 0, { ...cloneScenario(s), id: uid(), selected: false, copy: (s.copy ?? 1) + 1 });
  else if (act === "del") lib = lib.filter((x) => x !== s);
  else if (act === "simulate") {
    lib.forEach((x) => (x.selected = x === s));
    save();
    renderScenarios();
    runSimulation();
    switchTab("simulate");
    return;
  }
  save();
  renderScenarios();
}

function onCardChange(e) {
  const sel = e.target.closest("select[data-field]");
  if (!sel) return;
  const s = lib.find((x) => x.id === e.target.closest(".sc-card").dataset.id);
  const f = sel.dataset.field;
  s.plan[f] = f === "lane_swap" ? sel.value === "true" : sel.value;
  if (s.source === "data") Object.assign(s, edited(s));
  save();
}

/**
 * A data plan that was changed is no longer the template's plan: it is marked as edited, and keeps the template and its figures
 * (`base`), so that it is still said in the language of the page.
 */
export function edited(s) {
  if (s.source !== "data") return { source: "custom" };
  return { source: "custom", base: { template: s.template, evidence: s.evidence, confidence: s.confidence }, template: undefined, evidence: undefined, confidence: undefined };
}

/** What the AI sees on the Scenarios tab. */
export function scenariosContext() {
  return {
    matchup: matchup(),
    simulator_inputs: inputs(),
    scenarios: lib.map((s, i) => {
      const tx = texts(s);
      return { n: i + 1, source: s.source, made_against: s.matchup?.them ?? null, selected_for_simulation: s.selected, title: tx.title, summary: tx.summary, plan: s.plan, evidence: tx.evidence, win_conditions: tx.win_conditions, risks: tx.risks };
    }),
  };
}

/** Plans and results of the current matchup for the team report: formatted, not escaped. */
export function scenariosReport() {
  const them = matchup().them;
  const plans = lib.filter((s) => s.matchup?.them === them).map((s) => ({ ...texts(s), plan: Object.keys(PLAN_FIELDS).map((f) => [t(`f_${f}`), valueLabel(f, s.plan[f])]) }));
  return { plans, sim: simulationReport() };
}

export function initScenarios(opts) {
  switchTab = opts.switchTab;
  lib = load();
  $("sc-data").onclick = generateFromData;
  $("sc-empty").onclick = (e) => e.target.closest("[data-fill]") && generateFromData();
  document.addEventListener("argus:ai-status", renderScenarios);
  $("sc-ai").onclick = generateWithAI;
  $("sc-stop").onclick = () => aiCtl?.abort();
  $("sc-clear").onclick = () => confirm(t("sc_clear_confirm")) && updateLibrary(() => []);
  $("sc-simulate").onclick = () => {
    runSimulation();
    switchTab("simulate");
  };
  $("sc-list").onclick = onCardClick;
  $("sc-list").onchange = onCardChange;
}

/** For automated checks. */
export const _debug = {
  get lib() { return lib; },
  get simOut() { return currentResults(); },
  generateFromData,
  /** Empties the library without the confirm() dialog (automated runs only). */
  reset() {
    forgetResults();
    updateLibrary(() => []);
    renderSimulation();
  },
};
