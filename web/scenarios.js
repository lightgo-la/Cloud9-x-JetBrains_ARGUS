// Steps 3 and 4: strategy scenarios (AI or data-driven) and the Monte-Carlo scenario simulation.
import { t, getLang } from "./i18n.js";
import { escapeHtml as esc } from "./md.js";
import { aiOffline, fmtUsd, providerName } from "./assist.js";

const LIB_KEY = "argus.scenarios.v1";
const SERIES_HEX = ["#338ced", "#e76624", "#00a888"]; // validated categorical slots (dark)
const BASE_HEX = "#8a8a8a";
const MAX_SIM = 3;
const NOTICEABLE = 0.015; // as in scenario-core: smaller differences are noise
export const PLAN_FIELDS = {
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

let A = null;
let getMatchup = () => ({ us: "", them: "" });
let switchTab = () => {};
let showError = () => {};
let lib = [];
let simOut = null;
let aiCtl = null;
const $ = (id) => document.getElementById(id);
const pct = (x, d = 0) => `${((x ?? 0) * 100).toFixed(d)}%`;
const pp = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(1)}%p`;
const goldFmt = (g) => `${g >= 0 ? "+" : "−"}${Math.abs(Math.round(g)).toLocaleString()}`;
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const uid = () => `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

// ------------------------------------------------------------------ library

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(LIB_KEY) || "[]");
    return Array.isArray(v) ? v.filter((s) => s && s.id && s.plan) : [];
  } catch {
    return [];
  }
}
function save() {
  localStorage.setItem(LIB_KEY, JSON.stringify(lib, (k, v) => (k === "_editing" ? undefined : v)));
}
/** A copy without UI-only state (edit mode). */
const cloneScenario = (s) => {
  const c = structuredClone(s);
  delete c._editing;
  delete c.batch;
  delete c.demo; // a copy belongs to the coach
  return c;
};
export function scenarios() {
  return lib;
}

const valueLabel = (field, v) => t(`pv_${field}_${v}`);
const laneLabel = (l) => (l ? t(`lane_${l}`) : "—");

/** Localised title/summary/evidence for data-driven scenarios (stored as template + codes). */
function texts(s) {
  if (s.source !== "data") return { title: s.title, summary: s.summary, evidence: s.evidence ?? [] };
  const e0 = s.evidence?.[0] ?? {};
  const lane = laneLabel(e0.lane);
  const evidence = (s.evidence ?? []).map((e) => {
    // "more:grouped" / "less:grouped": the opponent compared with all professional teams.
    const league = /^(more|less):(\w+)$/.exec(e.code);
    if (league) return t(`ev_${league[1]}`, { trait: t(`tr_${league[2]}`), pct: pct(e.value) });
    const vars = { lane: laneLabel(e.lane), pct: pct(e.value), v: Number(e.value).toFixed(2), t: mmss(e.value) };
    return t(`ev_${e.code}`, vars);
  });
  if (s.confidence != null) evidence.push(t("ev_confidence", { pct: s.confidence >= 0.95 ? "95%+" : pct(s.confidence) }));
  return { title: t(`tpl_${s.template}_title`), summary: t(`tpl_${s.template}_summary`, { lane, share: pct(e0.value) }), evidence };
}

function add(list) {
  const m = getMatchup();
  // On top of the library and in their own order: the first suggestion answers the opponent's most distinctive trait.
  lib.unshift(...list.map((s) => ({ ...s, id: uid(), created: Date.now(), matchup: { us: m.us, them: m.them }, selected: false })));
  // Keep the newest batch selected for simulation (up to the limit).
  lib.forEach((s, i) => (s.selected = i < Math.min(list.length, MAX_SIM)));
  save();
  renderScenarios();
}

// ------------------------------------------------------------------ inputs

function inputs() {
  try {
    return JSON.parse(A.scenario_inputs());
  } catch {
    return null;
  }
}

function inputsHtml(inp) {
  if (!inp) return "";
  const o = inp.opponent;
  const picks = (list) => (list.length ? list.map((p) => `${esc(p.champion)} <span class="muted">${t(p.role)}</span>`).join(", ") : `<span class="muted">${t("sc_no_picks")}</span>`);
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
  return { matchup: getMatchup(), simulator_inputs: inp, existing_scenarios: lib.slice(0, 6).map((s) => ({ title: texts(s).title, plan: s.plan })) };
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

function generateFromData() {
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

/** A scenario streamed by the server: shown at once, in order, at the top of the library. */
function insertStreamed(batch, index, s) {
  const m = getMatchup();
  if (index === 0) lib.forEach((x) => (x.selected = false));
  const pos = Math.min(index, lib.filter((x) => x.batch === batch).length);
  lib.splice(pos, 0, { ...s, id: uid(), created: Date.now(), matchup: { us: m.us, them: m.them }, batch, selected: index < MAX_SIM });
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
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const m = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, cut));
        buf = buf.slice(cut + 2);
        if (!m) continue;
        const [ev, data] = [m[1], JSON.parse(m[2])];
        if (ev === "progress") {
          chars = data.chars;
          paintStatus();
        } else if (ev === "thinking") {
          thought += data.text;
          paintStatus();
        } else if (ev === "scenario") {
          insertStreamed(batch, data.index, { source: "ai", lang, ...data.scenario });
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
            final.forEach((s, k) => insertStreamed(batch, k, s));
          }
          const n = final.length;
          const u = data.usage ?? {};
          const model = data.model;
          const took = secs();
          setStatus(() => `✓ ${esc(t("sc_added", { n }))} <span class="muted">${esc(model)} · ${esc(t("as_cost", { c: fmtUsd(u.cost_usd ?? 0), s: fmtUsd(u.session_usd ?? 0) }))} · ${esc(t("as_elapsed", { s: took }))}</span>`, "ok");
        } else if (ev === "refusal") throw Object.assign(new Error(""), { kind: "refusal", category: data.category });
        else if (ev === "error") throw Object.assign(new Error(data.message), { kind: data.kind });
      }
    }
  } catch (e) {
    const kept = lib.filter((x) => x.batch === batch).length;
    const keptNote = () => (kept ? ` ${esc(t("sc_kept", { n: kept }))}` : "");
    if (e.name === "AbortError") setStatus(() => esc(t("as_stopped")) + keptNote(), "muted");
    else {
      const key = { no_server: "as_err_no_server", auth: "as_err_auth", budget: "as_err_budget", quota: "as_err_quota", rate_limit: "as_err_rate", refusal: "as_err_refusal", invalid_output: "sc_err_invalid", truncated: "sc_err_invalid" }[e.kind] ?? (e instanceof TypeError ? "as_err_no_server" : "as_err_other");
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

function cardHtml(s, i) {
  const tx = texts(s);
  const editing = s._editing;
  const list = (title, items) => (items?.length ? `<div class="sub"><b>${esc(title)}</b><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "");
  const phases = s.phases?.length
    ? `<details class="phases"><summary>${esc(t("sc_phases"))}</summary>${s.phases.map((p) => `<div class="phase"><span class="win">${esc(p.window)}</span><div><b>${esc(p.goal)}</b><ul>${p.actions.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></div></div>`).join("")}</details>`
    : "";
  const other = s.matchup?.them && s.matchup.them !== getMatchup().them ? `<span class="badge other" title="${esc(t("sc_other_matchup_tip"))}">vs ${esc(s.matchup.them)}</span>` : "";
  return `<article class="sc-card${s.selected ? " sel" : ""}" data-id="${s.id}">
    <header>
      <label class="check pick" title="${esc(t("sc_pick_tip"))}"><input type="checkbox" data-act="select" ${s.selected ? "checked" : ""}><span>${esc(t("sc_for_sim"))}</span></label>
      <span class="badge ${s.source}">${s.source === "ai" ? "✦ AI" : esc(t(s.source === "custom" ? "sc_badge_custom" : "sc_badge_data"))}</span>${s.lang && s.lang !== getLang() ? `<span class="badge lang" title="${esc(t("sc_lang_tip"))}">${s.lang.toUpperCase()}</span>` : ""}${other}
    </header>
    <h3>${i + 1}. ${esc(tx.title)}</h3>
    <p>${esc(tx.summary)}</p>
    <div class="pchips">${planChips(s, editing)}</div>
    ${phases}
    ${list(t("sc_win_conditions"), s.win_conditions)}
    ${list(t("sc_risks"), s.risks)}
    ${s.opponent_response ? `<div class="sub"><b>${esc(t("sc_response"))}</b> ${esc(s.opponent_response)}</div>` : ""}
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
  if (!A) return;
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
  $("sc-list").innerHTML = lib.map(cardHtml).join("");
  paintStatus();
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
  else if (act === "dup") lib.splice(lib.indexOf(s) + 1, 0, { ...cloneScenario(s), id: uid(), selected: false, source: s.source, title: s.source === "data" ? undefined : `${texts(s).title} (2)` });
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
  if (s.source === "data") {
    // An edited data scenario is no longer the template's plan: keep its text, mark it custom.
    const tx = texts(s);
    Object.assign(s, { source: "custom", title: tx.title, summary: tx.summary, evidence: tx.evidence });
  }
  save();
}

// ------------------------------------------------------------------ simulation

function simPickHtml() {
  if (!lib.length) return `<p class="muted small">${esc(t("sim_no_scenarios"))}</p>`;
  return lib
    .map((s, i) => `<label class="check sim-opt"><input type="checkbox" data-id="${s.id}" ${s.selected ? "checked" : ""}><span>${i + 1}. ${esc(texts(s).title)}</span></label>`)
    .join("");
}

export function runSimulation() {
  const chosen = lib.filter((s) => s.selected).slice(0, MAX_SIM);
  if (!chosen.length) {
    renderSimulation();
    return;
  }
  const req = { plans: chosen.map((s) => ({ id: s.id, plan: s.plan })), runs: Number($("sim-runs").value), seed: Number($("sim-seed").value) || 2026, sensitivity: $("sim-sens").checked };
  const t0 = performance.now();
  try {
    simOut = JSON.parse(A.simulate(JSON.stringify(req)));
    simOut.ms = performance.now() - t0;
    simOut.names = Object.fromEntries(chosen.map((s) => [s.id, texts(s).title]));
  } catch (e) {
    showError(e);
  }
  renderSimulation();
}

function series() {
  if (!simOut) return [];
  const out = simOut.results.map((r, i) => ({ id: r.id, name: simOut.names[r.id] ?? r.id, color: SERIES_HEX[i], r: r.result, delta: r.delta_win, suggestions: r.suggestions, plan: r.plan }));
  out.push({ id: "baseline", name: t("sim_baseline"), color: BASE_HEX, r: simOut.baseline, delta: 0, baseline: true });
  return out;
}

function cardsHtml(ss) {
  return ss
    .map((s) => {
      const r = s.r;
      const d = s.baseline ? `<span class="muted">${esc(t("sim_baseline_tip"))}</span>` : Math.abs(s.delta) < NOTICEABLE ? `<span class="muted">${esc(t("sim_same", { d: pp(s.delta) }))}</span>` : `<span class="delta ${s.delta >= 0 ? "up" : "down"}">${s.delta >= 0 ? "▲" : "▼"} ${pp(s.delta)} ${esc(t("sim_vs_base"))}</span>`;
      const metric = (k, v) => `<div><span>${esc(t(k))}</span><b>${v}</b></div>`;
      return `<div class="sim-card${s.baseline ? " base" : ""}">
        <div class="name"><i style="background:${s.color}"></i>${esc(s.name)}</div>
        <div class="big">${pct(r.win_rate, 1)}</div>
        <div class="muted small">${esc(t("sim_win_est"))} · 95% ${pct(r.win_ci95[0], 1)}–${pct(r.win_ci95[1], 1)}</div>
        <div class="small">${d}</div>
        <div class="metrics">
          ${metric("sim_m_gold15", goldFmt(r.gold[2].p50))}
          ${metric("sim_m_fd", pct(r.first_dragon_us))}
          ${metric("sim_m_dragons", `${r.dragons_us.toFixed(1)} : ${r.dragons_them.toFixed(1)}`)}
          ${metric("sim_m_baron", `${r.barons_us.toFixed(2)} : ${r.barons_them.toFixed(2)}`)}
          ${metric("sim_m_their_gank", r.their_gank_success == null ? "—" : pct(r.their_gank_success))}
          ${metric("sim_m_fb", r.first_blood_any > 0 ? pct(r.first_blood_us) : "–")}
        </div>
      </div>`;
    })
    .join("");
}

/** Gold-difference bands over time: median line + p10–p90 band per series, crosshair tooltip. */
function chartSvg(ss) {
  const W = 1000, H = 300, L = 56, R = 16, T = 12, B = 30;
  const xs = ss[0].r.gold.map((b) => b.minute);
  const all = ss.flatMap((s) => s.r.gold.flatMap((b) => [b.p10, b.p90]));
  let lo = Math.min(-1000, ...all), hi = Math.max(1000, ...all);
  const span = hi - lo;
  lo -= span * 0.05;
  hi += span * 0.05;
  const x = (m) => L + ((m - xs[0]) / (xs.at(-1) - xs[0])) * (W - L - R);
  const y = (g) => T + (1 - (g - lo) / (hi - lo)) * (H - T - B);
  const rough = (hi - lo) / 6, unit = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].find((m) => m * unit >= rough) * unit; // 4 to 7 round lines
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  const grid = ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="${v === 0 ? "zero" : "grid"}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${goldFmt(v)}</text>`).join("");
  const xt = xs.map((m) => `<text x="${x(m)}" y="${H - 8}" text-anchor="middle">${m}′</text>`).join("");
  // One band: with the same luck for every plan they lie on top of each other and would hide the lines.
  const bands = ss
    .filter((s) => s.baseline)
    .map((s) => {
      const top = s.r.gold.map((b) => `${x(b.minute)},${y(b.p90)}`).join(" ");
      const bot = s.r.gold.slice().reverse().map((b) => `${x(b.minute)},${y(b.p10)}`).join(" ");
      return `<polygon points="${top} ${bot}" fill="${s.color}" opacity="0.14"/>`;
    })
    .join("");
  const lines = ss
    .map((s) => `<polyline points="${s.r.gold.map((b) => `${x(b.minute)},${y(b.p50)}`).join(" ")}" fill="none" stroke="#191919" stroke-width="5"/><polyline points="${s.r.gold.map((b) => `${x(b.minute)},${y(b.p50)}`).join(" ")}" fill="none" stroke="${s.color}" stroke-width="2" ${s.baseline ? 'stroke-dasharray="5 4"' : ""}/>${s.r.gold.map((b) => `<circle cx="${x(b.minute)}" cy="${y(b.p50)}" r="3.5" fill="${s.color}" stroke="#191919" stroke-width="2"/>`).join("")}`)
    .join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="gold-chart" role="img" aria-label="${esc(t("sim_gold"))}">
    <g class="axis">${grid}${xt}</g>${bands}${lines}
    <line class="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
    <rect class="hit" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/>
  </svg><div class="tooltip" hidden></div>`;
}

function wireChart(ss) {
  const box = $("sim-chart");
  const svg = box.querySelector("svg");
  const tip = box.querySelector(".tooltip");
  const cross = svg.querySelector(".cross");
  const xs = ss[0].r.gold.map((b) => b.minute);
  const L = 56, R = 16, W = 1000;
  svg.querySelector(".hit").onmousemove = (ev) => {
    const pt = svg.getBoundingClientRect();
    const vx = ((ev.clientX - pt.left) / pt.width) * W;
    const i = Math.max(0, Math.min(xs.length - 1, Math.round(((vx - L) / (W - L - R)) * (xs.length - 1))));
    const cx = L + (i / (xs.length - 1)) * (W - L - R);
    cross.setAttribute("x1", cx);
    cross.setAttribute("x2", cx);
    cross.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.innerHTML = `<b>${xs[i]}′</b>` + ss.map((s) => `<div><i style="background:${s.color}"></i>${esc(s.name)}: ${goldFmt(s.r.gold[i].p50)} <span class="muted">(${goldFmt(s.r.gold[i].p10)} … ${goldFmt(s.r.gold[i].p90)})</span></div>`).join("");
    const bx = box.getBoundingClientRect();
    tip.style.left = `${Math.min(ev.clientX - bx.left + 14, bx.width - 260)}px`;
    tip.style.top = `${ev.clientY - bx.top + 10}px`;
  };
  svg.querySelector(".hit").onmouseleave = () => {
    tip.hidden = true;
    cross.setAttribute("visibility", "hidden");
  };
}

function phasesHtml(ss, phases) {
  const max = Math.max(1, ...ss.flatMap((s) => s.r.contributions.map(Math.abs)));
  return `<div class="phase-bars">${phases
    .map((ph, k) => `<div class="pb-row"><span class="pb-label">${esc(t(`ph_${ph}`))}</span><div class="pb-bars">${ss
      .map((s) => {
        const v = s.r.contributions[k];
        const w = (Math.abs(v) / max) * 50;
        return `<div class="pb" title="${esc(s.name)}: ${goldFmt(v)}"><span class="pb-axis"></span><span class="pb-fill ${v >= 0 ? "pos" : "neg"}" style="width:${w}%;background:${s.color};${v >= 0 ? "left:50%" : `left:${50 - w}%`}"></span><em>${goldFmt(v)}</em></div>`;
      })
      .join("")}</div></div>`)
    .join("")}</div><p class="muted small">${esc(t("sim_phases_note"))}</p>`;
}

function tuningHtml(ss) {
  const rows = ss.filter((s) => !s.baseline).map((s) => {
    if (!s.suggestions?.length) return `<div class="tune"><div class="name"><i style="background:${s.color}"></i>${esc(s.name)}</div><p class="muted small">${esc(t(simOut.results.length && $("sim-sens").checked ? "sim_no_better" : "sim_sens_off"))}</p></div>`;
    return `<div class="tune"><div class="name"><i style="background:${s.color}"></i>${esc(s.name)}</div>${s.suggestions
      .map((g) => `<div class="tune-row"><span>${esc(t(`f_${g.change.field}`))} → <b>${esc(valueLabel(g.change.field, g.change.field === "lane_swap" ? g.change.value === "true" : g.change.value))}</b></span><span class="delta up">▲ ${pp(g.delta)}</span><button class="ghost small" data-apply="${s.id}" data-field="${g.change.field}" data-value="${esc(g.change.value)}">${esc(t("sim_apply_change"))}</button></div>`)
      .join("")}</div>`;
  });
  return rows.join("") + `<p class="muted small">${esc(t("sim_tuning_note"))}</p>`;
}

function tableHtml(ss) {
  const rows = [
    ["sim_win_est", (r) => `${pct(r.win_rate, 1)} (${pct(r.win_ci95[0], 1)}–${pct(r.win_ci95[1], 1)})`],
    ["sim_m_fb", (r) => (r.first_blood_any > 0 ? pct(r.first_blood_us) : "–")],
    ["sim_m_invade", (r) => (r.level1_invade_success == null ? "—" : pct(r.level1_invade_success))],
    ["sim_m_their_gank", (r) => (r.their_gank_success == null ? "—" : pct(r.their_gank_success))],
    ["sim_m_our_gank", (r) => (r.our_gank_success == null ? "—" : pct(r.our_gank_success))],
    ["sim_m_fd", (r) => pct(r.first_dragon_us)],
    ["sim_m_dragons", (r) => `${r.dragons_us.toFixed(2)} : ${r.dragons_them.toFixed(2)}`],
    ["sim_m_soul", (r) => `${pct(r.soul_us)} : ${pct(r.soul_them)}`],
    ["sim_m_topside", (r) => r.topside_objectives_us.toFixed(2)],
    ["sim_m_baron", (r) => `${r.barons_us.toFixed(2)} : ${r.barons_them.toFixed(2)}`],
    ["sim_m_early_end", (r) => pct(r.early_end)],
    ...[10, 15, 20, 25].map((m, i) => [`sim_m_gold_at`, (r) => goldFmt(r.gold[[1, 2, 3, 4][i]].p50), m]),
  ];
  return `<table><thead><tr><th></th>${ss.map((s) => `<th><i class="dot" style="background:${s.color}"></i>${esc(s.name)}</th>`).join("")}</tr></thead><tbody>${rows
    .map(([k, f, m]) => `<tr><td>${esc(t(k, { m }))}</td>${ss.map((s) => `<td class="num">${f(s.r)}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

export function renderSimulation() {
  if (!A) return;
  $("sim-pick").innerHTML = simPickHtml();
  const inp = inputs();
  $("sim-inputs").innerHTML = inp ? `<p class="muted">${esc(t("sim_inputs_line", { them: inp.opponent_team ?? "—", g: inp.opponent_games, nu: 5 - inp.neutral_roles.us, nt: 5 - inp.neutral_roles.them }))}</p>` : "";
  $("sim-run").disabled = !lib.some((s) => s.selected);
  const ss = series();
  $("sim-results").hidden = !ss.length;
  $("sim-empty").hidden = !!ss.length;
  $("sim-empty").innerHTML = `<b>${esc(t("sim_empty_title"))}</b><p>${esc(t(lib.length ? "sim_empty_body" : "sim_empty_no_lib"))}</p>${lib.length ? "" : `<button class="primary" data-fill="simulation">${esc(t("sim_fill"))}</button>`}`;
  if (!ss.length) return;
  $("sim-cards").innerHTML = cardsHtml(ss) + `<p class="muted small sim-meta">${esc(t("sim_meta", { runs: simOut.runs, seed: simOut.seed, ms: simOut.ms.toFixed(0) }))}</p>`;
  $("sim-chart").innerHTML = chartSvg(ss);
  wireChart(ss);
  $("sim-legend").innerHTML = ss.map((s) => `<span><i style="background:${s.color}${s.baseline ? ";opacity:.7" : ""}"></i>${esc(s.name)}</span>`).join("") + `<span class="muted">${esc(t("sim_band"))}</span>`;
  $("sim-phases").innerHTML = phasesHtml(ss, simOut.phases);
  $("sim-tuning").innerHTML = tuningHtml(ss);
  $("sim-table").innerHTML = tableHtml(ss);
}

/** What the AI sees on the Simulation tab. */
export function simulationContext() {
  const ss = series();
  if (!ss.length) throw new Error("no simulation has been run yet");
  return {
    model_note: "heuristic Monte-Carlo plan model for comparing plans — not a prediction of real matches; win-rate differences below 1.5 points are noise",
    runs: simOut.runs,
    seed: simOut.seed,
    inputs: simOut.inputs,
    phases: simOut.phases,
    results: ss.map((s) => ({
      name: s.name,
      baseline: !!s.baseline,
      plan: s.plan ?? "default plan",
      win_rate: +s.r.win_rate.toFixed(3),
      win_ci95: s.r.win_ci95.map((v) => +v.toFixed(3)),
      delta_vs_baseline: +s.delta.toFixed(3),
      gold_median_by_minute: Object.fromEntries(s.r.gold.map((b) => [b.minute, Math.round(b.p50)])),
      gold_contribution_by_phase: Object.fromEntries(simOut.phases.map((p, i) => [p, Math.round(s.r.contributions[i])])),
      objectives: { first_dragon: +s.r.first_dragon_us.toFixed(2), dragons_us: +s.r.dragons_us.toFixed(2), dragons_them: +s.r.dragons_them.toFixed(2), soul_us: +s.r.soul_us.toFixed(2), barons_us: +s.r.barons_us.toFixed(2), barons_them: +s.r.barons_them.toFixed(2) },
      their_gank_success: s.r.their_gank_success,
      tuning_suggestions: (s.suggestions ?? []).map((g) => ({ field: g.change.field, value: g.change.value, delta_win: +g.delta.toFixed(3) })),
    })),
  };
}

/** What the AI sees on the Scenarios tab. */
export function scenariosContext() {
  return {
    matchup: getMatchup(),
    simulator_inputs: inputs(),
    scenarios: lib.map((s, i) => {
      const tx = texts(s);
      return { n: i + 1, source: s.source, selected_for_simulation: s.selected, title: tx.title, summary: tx.summary, plan: s.plan, evidence: tx.evidence, win_conditions: s.win_conditions, risks: s.risks };
    }),
  };
}

/** Plans and results of the current matchup for the team report: formatted, not escaped. */
export function scenariosReport() {
  const them = getMatchup().them;
  const plans = lib.filter((s) => s.matchup?.them === them).map((s) => ({ ...texts(s), plan: Object.keys(PLAN_FIELDS).map((f) => [t(`f_${f}`), valueLabel(f, s.plan[f])]), phases: s.phases, win_conditions: s.win_conditions, risks: s.risks, opponent_response: s.opponent_response }));
  if (!simOut || simOut.inputs?.opponent_team !== them) return { plans, sim: null };
  const rows = series().map((s) => [s.name, `${pct(s.r.win_rate, 1)} (${pct(s.r.win_ci95[0], 1)}–${pct(s.r.win_ci95[1], 1)})`, s.baseline ? "—" : Math.abs(s.delta) < NOTICEABLE ? t("sim_same", { d: pp(s.delta) }) : pp(s.delta), goldFmt(s.r.gold[2].p50), `${s.r.dragons_us.toFixed(1)} : ${s.r.dragons_them.toFixed(1)}`, `${s.r.barons_us.toFixed(2)} : ${s.r.barons_them.toFixed(2)}`]);
  return { plans, sim: { head: ["", t("sim_win_est"), t("sim_vs_base"), t("sim_m_gold15"), t("sim_m_dragons"), t("sim_m_baron")], rows, meta: t("sim_meta", { runs: simOut.runs, seed: simOut.seed, ms: simOut.ms.toFixed(0) }) } };
}

export function initScenarios(opts) {
  ({ A, getMatchup, switchTab, showError } = opts);
  lib = load();
  $("sc-data").onclick = generateFromData;
  $("sc-empty").onclick = (e) => e.target.closest("[data-fill]") && generateFromData();
  $("sim-empty").onclick = (e) => {
    if (!e.target.closest("[data-fill]")) return;
    generateFromData();
    runSimulation();
  };
  document.addEventListener("argus:ai-status", () => renderScenarios());
  $("sc-ai").onclick = generateWithAI;
  $("sc-stop").onclick = () => aiCtl?.abort();
  $("sc-clear").onclick = () => {
    if (!confirm(t("sc_clear_confirm"))) return;
    lib = [];
    save();
    renderScenarios();
  };
  $("sc-simulate").onclick = () => {
    runSimulation();
    switchTab("simulate");
  };
  $("sc-list").onclick = onCardClick;
  $("sc-list").onchange = onCardChange;
  $("sim-run").onclick = runSimulation;
  $("sim-pick").onchange = (e) => {
    const id = e.target.dataset.id;
    const s = lib.find((x) => x.id === id);
    if (!s) return;
    if (e.target.checked && lib.filter((x) => x.selected).length >= MAX_SIM) {
      e.target.checked = false;
      return;
    }
    s.selected = e.target.checked;
    save();
    renderSimulation();
  };
  $("sim-tuning").onclick = (e) => {
    const b = e.target.closest("[data-apply]");
    if (!b) return;
    const src = lib.find((x) => x.id === b.dataset.apply);
    if (!src) return;
    const f = b.dataset.field;
    const plan = { ...src.plan, [f]: f === "lane_swap" ? b.dataset.value === "true" : b.dataset.value };
    const tx = texts(src);
    lib.unshift({ ...cloneScenario(src), id: uid(), created: Date.now(), source: "custom", title: `${tx.title} · ${t(`f_${f}`)}: ${valueLabel(f, plan[f])}`, summary: tx.summary, evidence: tx.evidence, plan, selected: false });
    // Compare the tuned copy with its original.
    lib.forEach((x) => (x.selected = x === lib[0] || x === src));
    save();
    renderScenarios();
    runSimulation();
  };
}

/** For automated checks. */
export const _debug = {
  get lib() { return lib; },
  get simOut() { return simOut; },
  generateFromData,
  /** Empties the library without the confirm() dialog (automated runs only). */
  reset() {
    lib = [];
    simOut = null;
    save();
    renderScenarios();
    renderSimulation();
  },
};
