import init, { Argus } from "./pkg/argus_wasm.js";
import { t, setLang, getLang, applyStatic } from "./i18n.js";
import { Minimap, RAMP_BLUE, RAMP_ORANGE } from "./map.js";
import { initBackground, relabelBackground, runHashHooks } from "./bg-ui.js";
import { initAssist, onTabChange, relabelAssist, refreshStatus as refreshAssistStatus, setOpen as setAssistOpen, _debug as assistDebug } from "./assist.js";
import { initSettings, relabelSettings, _debug as settingsDebug } from "./settings.js";
import { initScenarios, renderScenarios, renderSimulation, scenariosContext, simulationContext, _debug as scenarioDebug } from "./scenarios.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (x) => `${Math.round((x || 0) * 100)}%`;
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const fmt = (x, d = 1) => (x ?? 0).toFixed(d);
const CLUSTER_COLORS = ["var(--s1)", "var(--s2)", "var(--s3)"];
const CLUSTER_HEX = ["#338ced", "#e76624", "#00a888"];
const OTHER_HEX = "#6b6b6b";
const ROLES = ["top", "jungle", "mid", "bot", "support"];

let wasm, A, map;
let champs = [];
let attrNames = [];
const S = {
  team: null, layer: "paths", profile: null, trackIndex: null, heatInfo: null,
  leagueVision: 0, parseMs: 0, computeMs: 0, renderMs: 0, synthetic: true,
  draft: null, recs: null, role: "all", hoverCluster: -1,
};

// ---------------------------------------------------------------- helpers

function showError(e) {
  const el = $("error");
  el.hidden = false;
  el.textContent = t("err", { e: e?.message ?? String(e) });
}
function clearError() { $("error").hidden = true; }

function timed(fn) {
  const t0 = performance.now();
  const r = fn();
  S.computeMs += performance.now() - t0;
  return r;
}

// Views over Wasm linear memory. Re-created on every use: memory growth detaches old views.
const heatView = () => new Float32Array(wasm.memory.buffer, A.heat_ptr(), A.heat_len());
const tracksView = () => new Float32Array(wasm.memory.buffer, A.tracks_ptr(), A.tracks_len());

function updatePerf() {
  $("perf").textContent = t("perf", { p: fmt(S.parseMs), c: fmt(S.computeMs), r: fmt(S.renderMs) });
}

function option(value, label, selected) {
  return `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
}

// ---------------------------------------------------------------- data

async function loadSamples() {
  A.clear_matches();
  const man = await (await fetch("samples/manifest.json")).json();
  const texts = await Promise.all(man.files.map((f) => fetch(`samples/${f}`).then((r) => r.text())));
  const t0 = performance.now();
  for (const s of texts) A.load_match(s);
  S.parseMs = performance.now() - t0;
  S.synthetic = true;
  afterDataChange();
}

async function loadFiles(files) {
  clearError();
  // Try the files on a spare engine first: the loaded data is only touched once something is readable.
  const readable = [], errors = [];
  const trial = new Argus();
  for (const f of files) {
    try {
      const text = await f.text();
      trial.load_match(text);
      readable.push(text);
    } catch (e) { errors.push(`${f.name}: ${e.message ?? e}`); }
  }
  trial.free();
  if (errors.length) showError(new Error(errors.join(" · ")));
  if (!readable.length) return;
  if (S.synthetic) { A.clear_matches(); S.synthetic = false; }
  const t0 = performance.now();
  for (const text of readable) A.load_match(text);
  S.parseMs = performance.now() - t0;
  afterDataChange();
}

function renderDataMenu() {
  const n = S.matchCount ?? 0;
  $("data-label").textContent = t(S.synthetic ? "data_label_sample" : "data_label", { n });
  $("data-menu").classList.toggle("sample", !!S.synthetic);
  $("data-note").textContent = t(S.synthetic ? "synthetic" : "data_real");
  $("m-count").textContent = t("matches_loaded", { n });
}

function afterDataChange() {
  const teams = JSON.parse(A.teams());
  S.matchCount = JSON.parse(A.matches()).length;
  S.teams = teams;
  renderDataMenu();
  // League average of pre-dragon wards, for context on the vision card.
  const vals = teams.map((x) => JSON.parse(A.profile(x.team)).tendency.dragon_wards_per_window);
  S.leagueVision = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  fillMatchup(teams);
}

// ---------------------------------------------------------------- matchup (shared by every step)

const segValue = (id) => $(id).dataset.value;
function setSeg(id, value) {
  $(id).dataset.value = value;
  $(id).querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.value === value));
}

function matchup() {
  return { us: $("g-us").value, them: $("g-them").value };
}

/** The team the Scout step analyses: the opponent by default, or us. */
function analysedTeam() {
  const m = matchup();
  return segValue("m-who") === "us" ? m.us || m.them : m.them || m.us;
}

function fillMatchup(teams) {
  const saved = { us: localStorage.getItem("argus.us") ?? $("g-us").value, them: localStorage.getItem("argus.them") ?? $("g-them").value };
  const has = (n) => teams.some((x) => x.team === n);
  const us = has(saved.us) ? saved.us : teams.find((x) => x.team === "Team Azure")?.team ?? teams[0]?.team ?? "";
  const them = has(saved.them) && saved.them !== us ? saved.them : teams.find((x) => x.team !== us && x.team === "Red Lynx")?.team ?? teams.find((x) => x.team !== us)?.team ?? "";
  const opts = (sel) => option("", "—", !sel) + teams.map((x) => option(x.team, `${x.team} · ${t("games_n", { n: x.games })}`, x.team === sel)).join("");
  $("g-us").innerHTML = opts(us);
  $("g-them").innerHTML = opts(them);
  onMatchupChange();
}

function onMatchupChange() {
  const m = matchup();
  localStorage.setItem("argus.us", m.us);
  localStorage.setItem("argus.them", m.them);
  S.team = analysedTeam();
  applyTeams();
  renderMacro();
  renderScenarios();
  renderSimulation();
}

// ---------------------------------------------------------------- macro

function renderMacro() {
  if (!S.team) return;
  S.computeMs = 0;
  S.team = analysedTeam();
  S.layer = segValue("m-layer");
  document.querySelectorAll(".for-wards").forEach((el) => (el.hidden = S.layer !== "wards"));
  document.querySelectorAll(".for-paths").forEach((el) => (el.hidden = S.layer !== "paths"));
  try {
    S.profile = timed(() => JSON.parse(A.profile(S.team)));
    S.trackIndex = timed(() => JSON.parse(A.compute_tracks(S.team)));
    if (S.layer === "wards") {
      S.heatInfo = timed(() => JSON.parse(A.compute_ward_heatmap(S.team, $("m-objective").value, Number($("m-window").value) || 60)));
    } else if (S.layer === "presence") {
      S.heatInfo = timed(() => JSON.parse(A.compute_position_heatmap(S.team, "jungle", 0, 240)));
    } else {
      S.heatInfo = null;
    }
  } catch (e) { showError(e); return; }
  drawMap();
  renderInsights();
  renderClusters();
  renderFormation();
  renderLanes();
  renderTable();
  renderImplications();
  updatePerf();
}

function clusterIndexOfGame(matchId, side) {
  return S.profile.jungle.clusters.findIndex((c) => c.side === side && c.games.includes(matchId));
}
const clusterHex = (i) => (i >= 0 && i < 3 ? CLUSTER_HEX[i] : OTHER_HEX);

function visibleTracks() {
  const side = $("m-side").value;
  const view = tracksView();
  const out = [];
  const idx = S.trackIndex.tracks;
  let ci = 0;
  for (const tr of idx) {
    const pts = view.subarray(tr.offset, tr.offset + tr.points * 2);
    if (tr.kind === "cluster") {
      const i = ci++;
      if (side !== "both" && tr.side !== side) continue;
      out.push({ kind: "cluster", i, pts, color: clusterHex(i), width: S.hoverCluster === i ? 5 : 3, alpha: S.hoverCluster < 0 || S.hoverCluster === i ? 1 : 0.35, ticks: true, label: tr.label, count: tr.count });
    } else if ($("m-games").checked && (side === "both" || tr.side === side)) {
      const i = clusterIndexOfGame(tr.label, tr.side);
      out.unshift({ kind: "game", i, pts, color: clusterHex(i), width: 1, alpha: 0.35, label: tr.label, count: 1 });
    }
  }
  return out;
}

function drawMap() {
  const t0 = performance.now();
  let legend = "";
  if (S.layer === "paths") {
    const tracks = visibleTracks();
    map.render({ tracks });
    legend = tracks.filter((x) => x.kind === "cluster").map((x) => `<span><i style="background:${x.color}"></i>${esc(x.label)} ×${x.count}</span>`).join("");
    legend += `<span class="muted">○ 0:00 · ● 30 s · ▶ 4:00</span>`;
  } else {
    const ramp = S.layer === "wards" ? RAMP_BLUE : RAMP_ORANGE;
    map.render({ heat: heatView(), peak: S.heatInfo.peak, ramp });
    const max = S.layer === "wards" ? `${fmt(S.heatInfo.peak, 2)} ${t("tt_heat_w", { v: "" }).trim()}` : `${fmt(S.heatInfo.peak * 100, 1)}%`;
    legend = `<span>0<span class="ramp" style="background:linear-gradient(90deg,${ramp.join(",")})"></span>${max}</span>`;
    if (S.layer === "wards") legend += `<span class="muted">${S.heatInfo.windows} windows · ${S.heatInfo.wards} wards</span>`;
  }
  $("map-legend").innerHTML = legend;
  S.renderMs = performance.now() - t0;
}

function card(k, v, s = "") {
  return `<div class="card"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>${s ? `<div class="s">${esc(s)}</div>` : ""}</div>`;
}

function renderInsights() {
  const p = S.profile, j = p.jungle, td = p.tendency;
  const known = j.topside + j.botside;
  const top = j.topside >= j.botside;
  let html = card(t("card_start"), t("v_start", { side: t(top ? "topside" : "botside"), pct: pct((top ? j.topside : j.botside) / Math.max(1, known)), n: top ? j.topside : j.botside, d: known }));
  html += card(t("card_invade"), t("v_invade", { pct: pct(j.invades / Math.max(1, j.games)), n: j.invades, d: j.games }));
  const li = [0, 1, 2].reduce((a, b) => (j.first_gank[b] > j.first_gank[a] ? b : a), 0);
  if (j.first_gank[li] > 0) {
    html += card(t("card_gank"), t("v_gank", { lane: t(["lane_top", "lane_mid", "lane_bot"][li]), pct: pct(j.first_gank[li] / j.games), t: mmss(j.mean_first_gank_s[li]) }),
      [0, 1, 2].map((i) => `${t(["lane_top", "lane_mid", "lane_bot"][i])} ${j.first_gank[i]}`).join(" · ") + ` · ${t("none")} ${j.no_gank}` + (td.ganks_reliable ? "" : ` · ${t("gank_unreliable")}`));
  }
  html += card(t("card_vision"), t("v_vision", { w: fmt(p.dragon_vision.wards_per_window), s: p.dragon_vision.window_s }), t("v_vision_cmp", { w: fmt(S.leagueVision) }));
  html += card(t("card_lanes"), t("v_lanes", { a: pct(td.adc_mid_rate), b: pct(td.lane_swap_rate) }));
  html += card(t("card_aggr"), t("v_aggr", { v: fmt(td.early_aggression, 2) }));
  if (j.low_resolution) html += `<div class="note">${esc(t("low_res", { s: Math.round(j.sample_interval_ms / 1000) }))}</div>`;
  if (S.layer === "wards" && S.heatInfo?.estimated_positions) html += `<div class="note">${esc(t("est_pos", { n: S.heatInfo.estimated_positions }))}</div>`;
  $("m-insights").innerHTML = html;
}

function renderClusters() {
  const cl = S.profile.jungle.clusters;
  $("m-clusters").innerHTML = cl.map((c, i) => `
    <div class="cluster" data-i="${i}">
      <i style="background:${clusterHex(i)}"></i>
      <div>${esc(c.signature)}<div class="meta"><span class="dot ${c.side}"></span>${esc(t(c.side + "_side"))}${c.start_half ? " · " + esc(t(c.start_half + "side")) : ""}</div></div>
      <div class="num">${c.count}× <span class="muted">${pct(c.share)}</span></div>
    </div>`).join("");
  $("m-clusters").querySelectorAll(".cluster").forEach((el) => {
    el.onmouseenter = () => { S.hoverCluster = Number(el.dataset.i); if (S.layer === "paths") drawMap(); };
    el.onmouseleave = () => { S.hoverCluster = -1; if (S.layer === "paths") drawMap(); };
  });
}

function stackBar(parts) {
  const total = parts.reduce((a, p) => a + p.v, 0) || 1;
  return `<div class="stack">${parts.filter((p) => p.v > 0).map((p) => `<div title="${esc(p.label)} ${pct(p.v / total)}" style="flex:${p.v};background:${p.color}"></div>`).join("")}</div>
    <div class="keyrow">${parts.map((p) => `<span><i style="background:${p.color}"></i>${esc(p.label)} ${pct(p.v / total)}</span>`).join("")}</div>`;
}

function renderFormation() {
  const s = S.profile.split;
  $("m-formation").innerHTML = stackBar([
    { label: t("s131"), v: s.one_three_one, color: "var(--s1)" },
    { label: t("s14"), v: s.one_four, color: "var(--s2)" },
    { label: t("sgroup"), v: s.grouped, color: "var(--s3)" },
    { label: t("sother"), v: s.other, color: "var(--other)" },
  ]) + `<div class="muted small" style="margin-top:6px">${s.snapshots} snapshots · spread ${Math.round(s.mean_spread)} · side-lane ${pct(s.side_lane_occupancy)}</div>`;
}

function renderLanes() {
  const l = S.profile.lanes;
  const parts = (z) => [
    { label: t("z_top"), v: z.top, color: "var(--s1)" },
    { label: t("z_mid"), v: z.mid, color: "var(--s2)" },
    { label: t("z_bot"), v: z.bot, color: "var(--s3)" },
    { label: `${t("z_jungle")}/${t("z_river")}/${t("z_base")}`, v: z.jungle + z.river + z.base, color: "var(--other)" },
  ];
  $("m-lanes").innerHTML = `<div class="small muted">${t("early_window")}</div>${stackBar(parts(l.adc_early))}
    <div class="small muted" style="margin-top:8px">${t("mid_window")}</div>${stackBar(parts(l.adc_mid_game))}`;
}

function renderTable() {
  const rows = S.profile.jungle.per_game.map((g) => `<tr>
    <td>${esc(g.match_id)}</td><td><span class="dot ${g.side}"></span>${esc(t(g.side))}</td>
    <td>${g.start_half ? esc(t(g.start_half + "side")) : t("none")}</td>
    <td>${esc(g.camps.slice(0, 3).join(" › ") || t("none"))}</td>
    <td>${g.invaded ? t("yes") : t("no")}</td>
    <td>${g.first_lane ? `${esc(t("lane_" + g.first_lane))} ${mmss(g.first_lane_ms / 1000)}` : t("none")}</td></tr>`).join("");
  $("m-table").innerHTML = `<table><thead><tr><th>${t("game")}</th><th>${t("side_filter")}</th><th>${t("start")}</th><th>${t("first3")}</th><th>${t("invade")}</th><th>${t("first_gank")}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function adjText(a) {
  return t(`a_${a.code}`, { f: fmt(a.factor, 2), c: fmt(a.cause, 2) });
}

function renderImplications() {
  try {
    const r = JSON.parse(A.adjustments(S.team));
    const list = r.adjustments.length ? r.adjustments.map((a) => `<div class="note info">${esc(adjText(a))}</div>`).join("") : `<div class="muted small">${t("adj_none")}</div>`;
    $("m-implications").innerHTML = list + `<button id="m-to-draft" class="primary" style="margin-top:8px">${esc(t("to_draft", { team: S.team }))}</button>`;
    $("m-to-draft").onclick = () => {
      if (segValue("m-who") === "us") return switchTab("draft");
      $("d-link").checked = true;
      applyTeams();
      switchTab("draft");
    };
  } catch (e) { showError(e); }
}

function onMapHover(ev) {
  const rect = map.c.getBoundingClientRect();
  const px = ((ev.clientX - rect.left) / rect.width) * map.w;
  const py = ((ev.clientY - rect.top) / rect.height) * map.c.height;
  const tip = $("tooltip");
  let text = "";
  if (S.layer !== "paths" && S.heatInfo) {
    const i = map.cellAt(px, py);
    const v = i >= 0 ? heatView()[i] : 0;
    if (v > 0) text = S.layer === "wards" ? t("tt_heat_w", { v: fmt(v, 2) }) : t("tt_heat_p", { v: fmt(v * 100, 2) });
  } else if (S.layer === "paths") {
    let best = null, bd = 14;
    for (const tr of visibleTracks()) {
      for (let k = 0; k < tr.pts.length; k += 2) {
        const [x, y] = map.toPx(tr.pts[k], tr.pts[k + 1]);
        const d = Math.hypot(x - px, y - py);
        if (d < bd) { bd = d; best = { tr, sec: (k / 2) * S.trackIndex.step_s }; }
      }
    }
    if (best) text = `${t("tt_track", { label: best.tr.label, n: best.tr.count })} · ${mmss(best.sec)}`;
  }
  if (!text) { tip.hidden = true; return; }
  tip.hidden = false;
  tip.textContent = text;
  const pr = map.c.parentElement.getBoundingClientRect();
  tip.style.left = `${ev.clientX - pr.left + 14}px`;
  tip.style.top = `${ev.clientY - pr.top + 14}px`;
}

// ---------------------------------------------------------------- draft

function applyTeams() {
  const m = matchup();
  setDraft(A.set_teams(m.us, m.them, $("d-link").checked));
}

function newSeries() {
  try {
    A.series_new($("d-mode").value, Number($("d-bo").value), $("d-side").value);
    applyTeams();
  } catch (e) { showError(e); }
}

function setDraft(json) {
  S.draft = JSON.parse(json);
  S.recs = null;
  if (!S.draft.complete) {
    try {
      const t0 = performance.now();
      S.recs = JSON.parse(A.recommend(Number($("d-depth").value), Number($("d-beam").value), Number($("d-width").value)));
      S.recs.ms = performance.now() - t0;
    } catch (e) { showError(e); }
  }
  renderDraft();
  const cur = S.draft.current;
  if (cur && !cur.us && $("d-auto").checked && S.recs?.recs.length) {
    setTimeout(() => act(() => A.draft_apply(S.recs.recs[0].champ)), 350);
  }
}

function act(fn) {
  clearError();
  try { setDraft(fn()); } catch (e) { showError(e); }
}

const champName = (id) => champs[id]?.name ?? "?";

function sideName(side) {
  const us = S.draft.us_side === side;
  const team = us ? S.draft.us_team : S.draft.them_team;
  return `${t(side)}${team ? " · " + team : ""} (${t(us ? "us" : "them")})`;
}

function renderDraft() {
  const d = S.draft;
  // Turn line.
  if (d.current) {
    const who = d.current.us ? t("our_turn") : t("their_turn");
    $("d-turn").innerHTML = t("turn", { g: d.game, bo: d.best_of, s: d.step + 1, who: `<span class="who ${d.current.side}">${esc(who)}</span>`, act: t(d.current.action) });
  } else {
    $("d-turn").textContent = d.series_over ? `${t("turn_done", { g: d.game, bo: d.best_of })} · ${t("series_over")}` : t("turn_done", { g: d.game, bo: d.best_of });
  }
  // Pick/ban track.
  for (const side of ["blue", "red"]) {
    const steps = d.steps.map((s, i) => ({ ...s, i })).filter((s) => s.side === side);
    const slot = (s) => `<div class="slot ${s.action} ${s.done ? "done" : ""} ${s.i === d.step ? "now" : ""}">
        <span class="lbl">${s.action === "ban" ? "B" : "P"}${s.i + 1}</span><span class="name">${s.champ != null ? esc(champName(s.champ)) : s.done ? "—" : ""}</span></div>`;
    $(`d-${side}`).innerHTML = `<h3>${esc(sideName(side))}</h3>${steps.filter((s) => s.action === "ban").map(slot).join("")}<div style="height:6px"></div>${steps.filter((s) => s.action === "pick").map(slot).join("")}`;
  }
  $("d-undo").disabled = !d.can_undo;
  $("d-skip").disabled = !d.current || d.current.action !== "ban";
  $("d-next").disabled = !d.complete || d.series_over;
  // History.
  $("d-history").innerHTML = d.games.length ? `<h2>${t("history")}</h2>` + d.games.map((g) => `<div class="history-game"><b>G${g.number}</b> (${t(g.us_side)}) ${t("us")}: ${g.us_picks.map(champName).join(", ")}<br>${t("them")}: ${g.them_picks.map(champName).join(", ")}</div>`).join("") : "";
  renderPool();
  renderRecs();
  renderComp("blue");
  renderComp("red");
  $("d-adj").innerHTML = d.adjustments.length ? d.adjustments.map((a) => `<div class="note info">${esc(adjText(a))}</div>`).join("") : `<span class="muted">${t("adj_none")}</span>`;
}

function renderPool() {
  const d = S.draft;
  const q = $("d-search").value.trim().toLowerCase();
  const banned = new Set(d.banned);
  const pBlue = new Set(d.picked.blue), pRed = new Set(d.picked.red);
  const lockUs = new Set(d.locked.us), lockThem = new Set(d.locked.them);
  const lockInfo = new Map(d.lock_info.map((l) => [l.champ, l]));
  const rank = new Map((S.recs?.recs ?? []).map((r, i) => [r.champ, i + 1]));
  const actingUs = d.current?.us;
  const isPick = d.current?.action === "pick";
  const html = champs.filter((c) => (S.role === "all" || c.roles.includes(S.role)) && (!q || c.name.toLowerCase().includes(q) || c.key.includes(q))).map((c) => {
    let cls = "champ", why = "";
    if (pBlue.has(c.id)) { cls += " off picked-blue"; why = t("picked"); }
    else if (pRed.has(c.id)) { cls += " off picked-red"; why = t("picked"); }
    else if (banned.has(c.id)) { cls += " off"; why = t("banned"); }
    else {
      const lu = lockUs.has(c.id), lt = lockThem.has(c.id);
      const blocked = isPick ? (actingUs ? lu : lt) : lu && lt;
      if (blocked || lu || lt) {
        const li = lockInfo.get(c.id);
        if (blocked) cls += " off";
        why = li ? t("locked_by", { g: li.game, who: t(li.by_us ? "us" : "them") }) : t("locked");
      }
    }
    if (rank.has(c.id)) cls += " rec";
    return `<button class="${cls}" data-id="${c.id}" data-rank="${rank.get(c.id) ?? ""}" title="${esc(c.name)}${why ? " — " + esc(why) : ""}">
      ${esc(c.name)}<div class="roles">${c.roles.map((r) => t(r)).join(" · ")}</div><span class="why">${esc(why)}</span></button>`;
  }).join("");
  $("d-pool").innerHTML = html;
}

function topAttrs(c) {
  const names = { phys: t("ad"), magic: t("ap"), tank: t("g_tank"), cc: t("g_cc"), clear: t("g_clear"), side: t("g_side"), early: t("g_early") };
  const keys = ["phys", "magic", "tank", "cc", "clear", "side", "early"];
  return keys.map((k, i) => [k, c.attrs[i]]).filter(([, v]) => v >= 4).map(([k, v]) => `${names[k]} ${v}`).join(" · ");
}

function renderRecs() {
  const r = S.recs;
  if (!r) {
    $("d-recs").innerHTML = "";
    $("d-stats").textContent = "";
    $("d-rec-for").textContent = "";
    $("d-apply-top").disabled = true;
    return;
  }
  $("d-apply-top").disabled = !r.recs.length;
  $("d-rec-for").textContent = t("rec_for", { who: r.us ? t("our_turn") : t("their_turn"), act: t(r.action) });
  $("d-stats").textContent = t("search_stats", { nodes: r.nodes.toLocaleString(), ms: fmt(r.ms, 2) });
  // Early bans rarely reach a pick within the search depth: every value ties, so rank by the denied gain.
  const flat = r.recs.every((x) => Math.abs(x.value - r.recs[0].value) < 1e-3);
  const vals = r.recs.map((x) => (flat ? x.immediate : x.value));
  const hi = Math.max(...vals), lo = Math.min(...vals);
  $("d-recs").innerHTML = r.recs.map((x, i) => {
    const c = champs[x.champ];
    const v = flat ? x.immediate : x.value;
    const w = hi > lo ? 25 + 75 * ((v - lo) / (hi - lo)) : 100;
    const metric = (flat ? "" : `${t("value")} ${fmt(x.value)} · `) + t(r.is_ban ? "deny" : "gain", { v: `${x.immediate < 0 ? "−" : "+"}${fmt(Math.abs(x.immediate))}` });
    const reply = x.line.slice(0, 3).map(champName).join(" → ");
    return `<li data-id="${x.champ}">
      <div class="head"><b>${i + 1}. ${esc(c.name)}</b><span class="muted small">${esc(metric)}</span></div>
      <div class="bar" style="width:${w}%"></div>
      <div class="sub">${esc(c.roles.map((rr) => t(rr)).join(" · "))}${topAttrs(c) ? " — " + esc(topAttrs(c)) : ""}</div>
      ${reply ? `<div class="sub">${t("reply")}: ${esc(reply)}</div>` : ""}</li>`;
  }).join("");
}

function renderComp(side) {
  const c = S.draft.comps[side];
  const g = c.gauges;
  const gauge = (k, v, raw) => `<div class="gauge"><span>${t(k)}</span><div class="track-bg"><div class="fill" style="width:${Math.round(v * 100)}%"></div></div><span class="val">${raw}</span></div>`;
  const dmg = c.totals[0] + c.totals[1];
  const ad = dmg ? c.totals[0] / dmg : 0;
  const lv = { 1: "lvl_info", 2: "lvl_warn", 3: "lvl_crit" };
  const warnText = (w) => t(`w_${w.code}`, { v: w.code === "ad_heavy" || w.code === "ap_heavy" || w.code.startsWith("vs_") ? pct(w.value) : fmt(w.value, 0) });
  const roles = c.roles ? c.roles.map(([r, id]) => `${t(r)}: ${champName(id)}`).join(" · ") : "";
  $(`d-comp-${side}`).className = `panel comp ${side}`;
  $(`d-comp-${side}`).innerHTML = `
    <h3>${esc(sideName(side))} — ${t("comp")} <span class="muted small">score ${fmt(c.score)}</span></h3>
    ${dmg ? stackBar([{ label: t("ad"), v: ad, color: "var(--ad)" }, { label: t("ap"), v: 1 - ad, color: "var(--ap)" }]) : ""}
    ${gauge("g_dmg", g.dmg, fmt(dmg, 0))}${gauge("g_tank", g.tank, fmt(c.totals[2], 0))}${gauge("g_cc", g.cc, fmt(c.totals[3], 0))}
    ${gauge("g_clear", g.clear, fmt(c.totals[4], 0))}${gauge("g_side", g.side, fmt(g.side * 5, 1))}${gauge("g_early", g.early, fmt(g.early * 5, 1))}
    ${roles ? `<div class="muted small" style="margin:6px 0">${esc(roles)}</div>` : ""}
    ${c.warnings.map((w) => `<div class="warn l${w.level}"><span class="lv">${t(lv[w.level])}</span>${esc(warnText(w))}</div>`).join("")}`;
}

// ---------------------------------------------------------------- shell

// ---------------------------------------------------------------- AI Assist context

const r2 = (x) => (typeof x === "number" ? Math.round(x * 100) / 100 : x);
const named = (attrs) => Object.fromEntries(attrNames.map((k, i) => [k, attrs[i]]));

/** What the AI sees for the Macro Scouting tab: the profile on screen, flags and sample sizes included. */
function macroContext() {
  if (!S.profile) throw new Error("no team profile loaded");
  const p = S.profile, j = p.jungle;
  let implications = [];
  try { implications = JSON.parse(A.adjustments(S.team)).adjustments; } catch { /* no data */ }
  return {
    data_note: S.synthetic ? "synthetic sample data with planted tendencies (not real matches)" : "loaded match files",
    team: p.team,
    games: p.games,
    sides_played: { blue: p.blue_games, red: p.red_games },
    tendency: Object.fromEntries(Object.entries(p.tendency).map(([k, v]) => [k, Array.isArray(v) ? v.map(r2) : r2(v)])),
    jungle: {
      start_side: { topside: j.topside, botside: j.botside, unknown: j.unknown_start },
      level1_invades: j.invades,
      first_gank_counts: { top: j.first_gank[0], mid: j.first_gank[1], bot: j.first_gank[2], none_before_8min: j.no_gank },
      mean_first_gank_s: { top: r2(j.mean_first_gank_s[0]), mid: r2(j.mean_first_gank_s[1]), bot: r2(j.mean_first_gank_s[2]) },
      path_clusters: j.clusters.map((c) => ({ side: c.side, first_camps: c.signature, start_half: c.start_half, games: c.count, share: r2(c.share) })),
      per_game: j.per_game.map((g) => ({ game: g.match_id, side: g.side, camps: g.camps.slice(0, 4), start_half: g.start_half, invaded: g.invaded, first_gank: g.first_lane ? { lane: g.first_lane, at_s: Math.round(g.first_lane_ms / 1000) } : null })),
      position_sample_interval_ms: j.sample_interval_ms,
      low_resolution: j.low_resolution,
    },
    dragon_vision: { window_s: p.dragon_vision.window_s, windows: p.dragon_vision.windows, wards: p.dragon_vision.wards, wards_per_window: r2(p.dragon_vision.wards_per_window), near_pit_share: r2(p.dragon_vision.near_pit_share), control_ward_share: r2(p.dragon_vision.control_share), estimated_positions: p.dragon_vision.estimated_positions, league_average_wards_per_window: r2(S.leagueVision) },
    bot_laner: { lane_swap_rate: r2(p.lanes.lane_swap_rate), mid_after_14_rate: r2(p.lanes.adc_mid_rate), zone_share_1m30_10m: p.lanes.adc_early, zone_share_14m_20m: p.lanes.adc_mid_game },
    late_game_formation: { snapshots: p.split.snapshots, one_three_one: r2(p.split.one_three_one), one_four: r2(p.split.one_four), grouped: r2(p.split.grouped), other: r2(p.split.other), dominant: p.split.dominant, mean_spread_units: Math.round(p.split.mean_spread), side_lane_occupancy: r2(p.split.side_lane_occupancy) },
    champion_pool: p.champion_pool.slice(0, 25),
    draft_weights_if_we_face_them: implications,
    on_screen: { layer: S.layer, objective: $("m-objective").value, window_s: Number($("m-window").value) || 60, heat: S.heatInfo ? { windows: S.heatInfo.windows, wards: S.heatInfo.wards, peak: r2(S.heatInfo.peak) } : null },
  };
}

function compactComp(c) {
  return {
    score: r2(c.score),
    physical_share: r2(c.ad_share),
    totals: Object.fromEntries(attrNames.map((k, i) => [k, c.totals[i]])),
    roles: c.roles ? c.roles.map(([r, id]) => ({ role: r, champion: champName(id) })) : "not assignable",
    warnings: c.warnings.map((w) => ({ code: w.code, level: w.level, value: r2(w.value) })),
  };
}

/** What the AI sees for the Draft Board tab. */
function draftContext() {
  const d = S.draft;
  if (!d) throw new Error("no draft loaded");
  const side = (s) => (s === d.us_side ? "us" : "opponent");
  return {
    series: { game: d.game, best_of: d.best_of, fearless: d.mode, our_side: d.us_side, our_team: d.us_team, opponent_team: d.them_team, scouting_linked: d.link },
    turn: d.current ? { side: d.current.side, team: side(d.current.side), action: d.current.action, step: d.step + 1 } : "draft complete",
    sequence: d.steps.filter((s) => s.done).map((s, i) => ({ step: i + 1, side: s.side, team: side(s.side), action: s.action, champion: s.champ != null ? champName(s.champ) : "(no ban)" })),
    picks: { blue: d.picked.blue.map(champName), red: d.picked.red.map(champName) },
    fearless_locks: d.lock_info.map((l) => ({ champion: champName(l.champ), game: l.game, played_by: l.by_us ? "us" : "opponent", locked_for_us: l.locked_us, locked_for_opponent: l.locked_them })),
    previous_games: d.games.map((g) => ({ game: g.number, our_side: g.us_side, our_picks: g.us_picks.map(champName), their_picks: g.them_picks.map(champName) })),
    compositions: { blue: { team: side("blue"), ...compactComp(d.comps.blue) }, red: { team: side("red"), ...compactComp(d.comps.red) } },
    recommendations: S.recs
      ? {
          for: { side: S.recs.side, team: S.recs.us ? "us" : "opponent", action: S.recs.action },
          search: { depth: S.recs.depth, nodes: S.recs.nodes },
          value_meaning: "minimax difference in ARGUS composition score from the acting side's view (not a win probability)",
          items: S.recs.recs.map((r) => ({ champ: champName(r.champ), value: r2(r.value), immediate_gain: r2(r.immediate), roles: champs[r.champ].roles, attributes: named(champs[r.champ].attrs), expected_reply: r.line.slice(0, 4).map(champName) })),
        }
      : null,
    scouting_adjustments: d.adjustments,
    opponent_tendency: d.opponent_tendency,
  };
}

export function assistContext(tab) {
  if (tab === "draft") return draftContext();
  if (tab === "scenarios") return scenariosContext();
  if (tab === "simulate") return simulationContext();
  return macroContext();
}

const STEPS = ["macro", "draft", "scenarios", "simulate"];
let currentTab = "macro";

function renderStepChrome() {
  $("tab-hint").textContent = t(`hint_${currentTab}`);
  const next = STEPS[STEPS.indexOf(currentTab) + 1];
  $("next-step").hidden = !next;
  if (next) $("next-step").textContent = t("next_step", { step: t(`tab_${next}`) });
  document.querySelectorAll(".tabs button").forEach((b) => {
    const on = b.dataset.tab === currentTab;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
    b.classList.toggle("done", STEPS.indexOf(b.dataset.tab) < STEPS.indexOf(currentTab));
  });
}

function switchTab(name) {
  if (!STEPS.includes(name)) return;
  currentTab = name;
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("on", el.id === `tab-${name}`));
  location.hash = name;
  if (name === "scenarios") renderScenarios();
  if (name === "simulate") renderSimulation();
  renderStepChrome();
  onTabChange(name);
}

function relabel() {
  applyStatic();
  $("d-roles").innerHTML = ["all", ...ROLES].map((r) => `<button data-role="${r}" class="${S.role === r ? "on" : ""}">${t(r === "all" ? "role_all" : r)}</button>`).join("");
  $("d-roles").querySelectorAll("button").forEach((b) => (b.onclick = () => { S.role = b.dataset.role; relabel(); renderPool(); }));
  if (S.team) renderMacro();
  if (S.draft) renderDraft();
  if (S.matchCount != null) renderDataMenu();
  renderScenarios();
  renderSimulation();
  renderStepChrome();
  relabelBackground();
  relabelAssist();
  relabelSettings();
  updatePerf();
}

function wire() {
  document.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
  $("lang").onclick = () => { setLang(getLang() === "en" ? "ko" : "en"); relabel(); };
  for (const id of ["m-who", "m-layer"]) {
    $(id).onclick = (e) => {
      const b = e.target.closest("button[data-value]");
      if (!b) return;
      setSeg(id, b.dataset.value);
      renderMacro();
    };
    setSeg(id, segValue(id));
  }
  for (const id of ["m-objective", "m-window", "m-side", "m-games"]) $(id).onchange = renderMacro;
  $("g-us").onchange = $("g-them").onchange = onMatchupChange;
  $("g-swap").onclick = () => {
    const m = matchup();
    $("g-us").value = m.them;
    $("g-them").value = m.us;
    onMatchupChange();
  };
  $("next-step").onclick = () => switchTab(STEPS[STEPS.indexOf(currentTab) + 1]);
  $("data-menu").addEventListener("toggle", () => { if ($("data-menu").open) updatePerf(); });
  $("m-files").onchange = (e) => { if (e.target.files.length) loadFiles([...e.target.files]); e.target.value = ""; };
  $("m-reset").onclick = () => loadSamples().catch(showError);
  map.c.onmousemove = onMapHover;
  map.c.onmouseleave = () => ($("tooltip").hidden = true);
  $("d-new").onclick = newSeries;
  $("d-link").onchange = applyTeams;
  for (const id of ["d-depth", "d-beam", "d-width"]) $(id).onchange = () => setDraft(A.draft_state());
  $("d-pool").onclick = (e) => { const b = e.target.closest(".champ"); if (b && !b.classList.contains("off")) act(() => A.draft_apply(Number(b.dataset.id))); };
  $("d-recs").onclick = (e) => { const li = e.target.closest("li"); if (li) act(() => A.draft_apply(Number(li.dataset.id))); };
  $("d-apply-top").onclick = () => S.recs?.recs.length && act(() => A.draft_apply(S.recs.recs[0].champ));
  $("d-auto").onchange = () => setDraft(A.draft_state());
  $("d-search").oninput = renderPool;
  $("d-undo").onclick = () => act(() => A.draft_undo());
  $("d-skip").onclick = () => act(() => A.draft_skip_ban());
  $("d-reset").onclick = () => act(() => A.draft_reset());
  $("d-next").onclick = () => act(() => A.draft_next_game($("d-next-side").value));
}

async function boot() {
  try {
    initBackground(); // not awaited: presets paint immediately, a custom image arrives later
    wasm = await init();
    A = new Argus();
    const cj = JSON.parse(A.champions());
    champs = cj.champions;
    attrNames = cj.attrs;
    map = new Minimap($("map"));
    wire();
    initAssist({ getContext: assistContext, tab: "macro" });
    initSettings({ onChange: refreshAssistStatus });
    initScenarios({ A, getMatchup: matchup, switchTab, showError });
    relabel();
    await loadSamples();
    newSeries();
    const hash = new URLSearchParams(location.hash.slice(1));
    for (const step of STEPS) if (hash.has(step)) switchTab(step);
    // Demo / screenshot helper: #draft&auto=12 applies the top recommendation 12 times.
    for (let i = 0; i < Number(hash.get("auto") || 0) && S.recs?.recs.length; i++) act(() => A.draft_apply(S.recs.recs[0].champ));
    if (hash.has("ko")) { setLang("ko"); relabel(); }
    await runHashHooks(hash);
    window.__argus = { A, S, assist: assistDebug, assistContext, scenarios: scenarioDebug, settings: settingsDebug, switchTab, setAssistOpen }; // for automated checks
    document.body.dataset.ready = "1";
  } catch (e) {
    showError(e);
    console.error(e);
  }
}

boot();
