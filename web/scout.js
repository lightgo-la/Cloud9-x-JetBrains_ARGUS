// Step 1, Scout: map, jungle paths, vision, lanes and formations of one team.
import { $, A, adjText, analysedTeam, CLUSTER_HEX, esc, fmt, heatView, MAX_PATHS, mmss, OTHER_HEX, pct, S, segValue, showError, stackBar, timed, tracksView, updatePerf } from "./core.js";
import { bansHtml, playedHtml } from "./champions.js";
import { t } from "./i18n.js";
import { campText, Minimap, RAMP_BLUE, RAMP_ORANGE } from "./map.js";

export let map;
export function initMap() {
  $("map").width = $("map").height = 640 * Math.min(2, Math.max(1, Math.ceil(devicePixelRatio))); // sharp on fine screens
  map = new Minimap($("map"));
  // Another width (a turned phone, a step drawn while it was hidden) needs other text sizes.
  new ResizeObserver(() => { if (S.profile && map.c.clientWidth && map.builtFor !== map.k) drawMap(); }).observe(map.c);
}

export function renderMacro() {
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
  const history = { pool: S.profile.champion_pool, roster: S.profile.roster, drafts: S.profile.drafts, bans: S.profile.bans, bans_against: S.profile.bans_against };
  $("m-played").innerHTML = playedHtml(history) + bansHtml(history);
  renderFormation();
  renderLanes();
  renderTable();
  renderImplications();
  updatePerf();
}

function clusterIndexOfGame(matchId, side) {
  return S.profile.jungle.clusters.findIndex((c) => c.side === side && c.games.includes(matchId));
}
/** The most frequent path of each side, which the map stresses. The engine lists the clusters by frequency. */
export function mainPaths(clusters) {
  return ["blue", "red"].map((side) => clusters.findIndex((c) => c.side === side)).filter((i) => i >= 0).sort((a, b) => a - b);
}
/** The stressed paths get the first colours, the next frequent one the third; all others are grey. */
function clusterHex(i) {
  const clusters = S.profile.jungle.clusters;
  const order = [...new Set([...mainPaths(clusters), ...clusters.keys()])];
  return CLUSTER_HEX[order.indexOf(i)] ?? OTHER_HEX;
}

function visibleTracks() {
  const side = $("m-side").value;
  const view = tracksView();
  const main = mainPaths(S.profile.jungle.clusters);
  const out = [];
  let ci = 0;
  for (const tr of S.trackIndex.tracks) {
    const pts = view.subarray(tr.offset, tr.offset + tr.points * 2);
    if (tr.kind === "cluster") {
      const i = ci++;
      const hover = S.hoverCluster === i;
      if (side !== "both" && tr.side !== side && !hover) continue;
      if (i >= MAX_PATHS && !main.includes(i) && !hover) continue; // real teams vary: the rest is in the list, hover to see it
      const strong = S.hoverCluster < 0 ? main.includes(i) : hover;
      out.push({ kind: "cluster", i, pts, color: hover && clusterHex(i) === OTHER_HEX ? "#e6e6e6" : clusterHex(i), width: strong ? 4 : 2, alpha: strong ? 1 : 0.22, ticks: strong, step: S.trackIndex.step_s, strong, side: tr.side, label: tr.label, count: tr.count });
    } else if ($("m-games").checked && (side === "both" || tr.side === side)) {
      const i = clusterIndexOfGame(tr.label, tr.side);
      out.push({ kind: "game", i, pts, color: clusterHex(i), width: 1, alpha: 0.35, label: tr.label, count: 1 });
    }
  }
  return out.sort((a, b) => !!a.strong - !!b.strong); // the stressed ones on top
}

/** Draws the map again from what is computed, after a change of what is shown. */
export const redrawMap = () => S.profile && drawMap();

function drawMap() {
  const t0 = performance.now();
  let legend = "";
  if (S.layer === "paths") {
    const tracks = visibleTracks();
    map.render({ tracks });
    legend = tracks.filter((x) => x.strong).map((x) => `<span><i style="background:${x.color}"></i>${esc(t(`${x.side}_side`))}: ${esc(campText(x.label))} ×${x.count}</span>`).join("");
    legend += `<span class="muted">${esc(t("map_marks"))}</span>`;
    if (S.hoverCluster < 0 && tracks.some((x) => x.kind === "cluster" && !x.strong)) legend += `<span class="muted">${esc(t("map_faint"))}</span>`;
  } else {
    const ramp = S.layer === "wards" ? RAMP_BLUE : RAMP_ORANGE;
    map.render({ heat: heatView(), peak: S.heatInfo.peak, ramp });
    const max = S.layer === "wards" ? `${fmt(S.heatInfo.peak, 2)} ${t("tt_heat_w", { v: "" }).trim()}` : `${fmt(S.heatInfo.peak * 100, 1)}%`;
    legend = `<span>0<span class="ramp" style="background:linear-gradient(90deg,${ramp.join(",")})"></span>${max}</span>`;
    if (S.layer === "wards") legend += `<span class="muted">${esc(t("map_windows", { n: S.heatInfo.windows, w: S.heatInfo.wards }))}</span>`;
  }
  $("map-legend").innerHTML = legend;
  S.renderMs = performance.now() - t0;
}

function card(k, v, s = "") {
  return `<div class="card"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>${s ? `<div class="s">${esc(s)}</div>` : ""}</div>`;
}

// A frame every 60 s cannot show a level-1 invade: "0 of 20" would be wrong, not just imprecise.
export const invadeText = (j) => (j.low_resolution ? t("not_visible") : t("v_invade", { pct: pct(j.invades / Math.max(1, j.games)), n: j.invades, d: j.games }));

export const visionText = (p) => t(p.dragon_vision.control_only ? "v_vision_control" : "v_vision", { w: fmt(p.dragon_vision.wards_per_window), s: p.dragon_vision.window_s });

const traitValue = (code, v) => (code === "early_kills" || code === "objective_vision" ? fmt(v, code === "early_kills" ? 1 : 2) : pct(v));

/** Where a team stands among professional teams: `[label, value, average, words, percentile]` per trait. */
export function leagueRows(p) {
  return p.vs_league.map((x) => {
    const q = Math.round(x.percentile * 100);
    const words = q >= 60 ? t("lg_high", { p: Math.min(q, 99) }) : q <= 40 ? t("lg_low", { p: Math.min(100 - q, 99) }) : t("lg_mid");
    return { label: t(`tr_${x.code}`), value: traitValue(x.code, x.value), average: t("league_avg", { v: traitValue(x.code, x.league_mean) }), words, q };
  });
}

function leagueHtml(p) {
  if (!p.vs_league.length) return "";
  return `<h2>${esc(t("league_title", { y: p.league_season }))}</h2>${leagueRows(p).map((r) => `<div class="league-row${r.q >= 80 || r.q <= 20 ? " strong" : ""}"><span>${esc(r.label)}</span><b class="val">${esc(r.value)}</b><span class="where"><i style="left:${Math.min(97, Math.max(3, r.q))}%"></i></span><span class="words">${esc(r.words)} · ${esc(r.average)}</span></div>`).join("")}<p class="muted small">${esc(t("league_note", { n: p.games }))}</p>`;
}

export const aggressionText = (td) => t(td.ganks_reliable ? "v_aggr" : "v_aggr_vision", { v: fmt(td.early_aggression, 2) });

export function startText(j) {
  const known = j.topside + j.botside;
  const top = j.topside >= j.botside;
  return t("v_start", { side: t(top ? "topside" : "botside"), pct: pct((top ? j.topside : j.botside) / Math.max(1, known)), n: top ? j.topside : j.botside, d: known });
}

function renderInsights() {
  const p = S.profile, j = p.jungle, td = p.tendency;
  let html = card(t("card_start"), startText(j));
  html += card(t("card_invade"), invadeText(j));
  const li = [0, 1, 2].reduce((a, b) => (j.first_gank[b] > j.first_gank[a] ? b : a), 0);
  if (!td.ganks_reliable) html += card(t("card_gank"), t("not_visible"), t("gank_unreliable"));
  else if (j.first_gank[li] > 0) {
    html += card(t("card_gank"), t("v_gank", { lane: t(["lane_top", "lane_mid", "lane_bot"][li]), pct: pct(j.first_gank[li] / j.games), t: mmss(j.mean_first_gank_s[li]) }),
      [0, 1, 2].map((i) => `${t(["lane_top", "lane_mid", "lane_bot"][i])} ${j.first_gank[i]}`).join(" · ") + ` · ${t("none")} ${j.no_gank}` + (p.vs_league.length ? ` · ${t("gank_no_habit")}` : ""));
  }
  html += card(t("card_vision"), visionText(p), p.dragon_vision.control_only ? t("vision_control_note") : t("v_vision_cmp", { w: fmt(S.leagueVision) }));
  html += card(t("card_lanes"), t("v_lanes", { a: pct(td.adc_mid_rate), b: pct(td.lane_swap_rate) }));
  if (!p.vs_league.length) html += card(t("card_aggr"), aggressionText(td)); // the comparison below says it better
  if (j.low_resolution) html += `<div class="note">${esc(t("low_res", { s: Math.round(j.sample_interval_ms / 1000) }))}</div>`;
  if (S.layer === "wards" && S.heatInfo?.estimated_positions) html += `<div class="note">${esc(t("est_pos", { n: S.heatInfo.estimated_positions }))}</div>`;
  $("m-insights").innerHTML = html;
  $("m-league").innerHTML = leagueHtml(p);
}

function renderClusters() {
  const cl = S.profile.jungle.clusters;
  $("m-clusters").innerHTML = cl.map((c, i) => `
    <div class="cluster" data-i="${i}" tabindex="0">
      <i style="background:${clusterHex(i)}"></i>
      <div>${esc(campText(c.signature))}<div class="meta"><span class="dot ${c.side}"></span>${esc(t(c.side + "_side"))}${c.start_half ? " · " + esc(t(c.start_half + "side")) : ""}</div></div>
      <div class="num">${c.count}× <span class="muted">${pct(c.share)}</span></div>
    </div>`).join("");
  $("m-clusters").querySelectorAll(".cluster").forEach((el) => {
    const show = (i) => { S.hoverCluster = i; if (S.layer === "paths") drawMap(); };
    el.onmouseenter = el.onfocus = () => show(Number(el.dataset.i));
    el.onmouseleave = el.onblur = () => show(-1);
  });
}

function renderFormation() {
  const s = S.profile.split;
  $("m-formation").innerHTML = stackBar([
    { label: t("s131"), v: s.one_three_one, color: "var(--s1)" },
    { label: t("s14"), v: s.one_four, color: "var(--s2)" },
    { label: t("sgroup"), v: s.grouped, color: "var(--s3)" },
    { label: t("sother"), v: s.other, color: "var(--other)" },
  ]) + `<div class="muted small" style="margin-top:6px">${esc(t("formation_meta", { n: s.snapshots, d: Math.round(s.mean_spread), p: pct(s.side_lane_occupancy) }))}</div>`;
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

/** When a game was, as the reader's clock has it; its id if the file has no date. */
function gameText(g) {
  const at = new Date(g.date);
  if (!g.date || isNaN(at)) return g.match_id;
  const day = g.date.includes("T") ? `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}` : g.date;
  const set = g.match_id.startsWith("GRID-") && /-G(\d+)$/.exec(g.match_id); // a game of a real series (sample ids count games, not sets)
  return set ? `${day} · ${t("set_n", { n: set[1] })}` : day;
}

/** The games of a team, the newest first, for the table on the page and in the report: plain texts. `result` is null if no file has one. */
export function gameRows(j) {
  const results = j.per_game.some((g) => g.won != null);
  return [...j.per_game].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).map((g) => ({
    id: g.match_id, side: g.side, game: gameText(g), opponent: g.opponent, won: g.won,
    result: results ? (g.won == null ? "—" : t(g.won ? "won" : "lost")) : null,
    start: g.start_half ? t(`${g.start_half}side`) : t("none"),
    camps: g.camps.length ? campText(g.camps.slice(0, 3).join(" › ")) : t("none"),
    invaded: j.low_resolution ? "—" : t(g.invaded ? "yes" : "no"),
    gank: j.low_resolution ? "—" : g.first_lane ? `${t(`lane_${g.first_lane}`)} ${mmss(g.first_lane_ms / 1000)}` : t("none"),
  }));
}

function renderTable() {
  const list = gameRows(S.profile.jungle), results = list.some((g) => g.result != null);
  const rows = list.map((g) => `<tr>
    <td title="${esc(g.id)}">${esc(g.game)}</td><td>${esc(g.opponent)}</td>${results ? `<td class="${g.won == null ? "" : g.won ? "won" : "lost"}">${esc(g.result)}</td>` : ""}<td><span class="dot ${g.side}"></span>${esc(t(g.side))}</td>
    <td>${esc(g.start)}</td><td>${esc(g.camps)}</td><td>${esc(g.invaded)}</td><td>${esc(g.gank)}</td></tr>`).join("");
  $("m-table").innerHTML = `<table><thead><tr><th>${t("game")}</th><th>${t("opp")}</th>${results ? `<th>${t("result")}</th>` : ""}<th>${t("side_filter")}</th><th>${t("start")}</th><th>${t("first3")}</th><th>${t("invade")}</th><th>${t("first_gank")}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderImplications() {
  try {
    const r = JSON.parse(A.adjustments(S.team));
    const list = r.adjustments.length ? r.adjustments.map((a) => `<div class="note info">${esc(adjText(a))}</div>`).join("") : `<div class="muted small">${t("adj_average")}</div>`;
    $("m-implications").innerHTML = list + `<button id="m-to-draft" class="primary" style="margin-top:8px">${esc(t("to_draft", { team: S.team }))}</button>`;
  } catch (e) { showError(e); }
}

function trackText(tr) {
  if (tr.kind === "cluster") return campText(tr.label);
  const g = gameRows(S.profile.jungle).find((x) => x.id === tr.label);
  return g ? `${g.game}, ${g.opponent}` : tr.label;
}

export function onMapHover(ev) {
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
    let best = null, bd = 14 * map.k;
    for (const tr of visibleTracks()) {
      for (let k = 0; k < tr.pts.length; k += 2) {
        const [x, y] = map.toPx(tr.pts[k], tr.pts[k + 1]);
        const d = Math.hypot(x - px, y - py);
        if (d < bd) { bd = d; best = { tr, sec: (k / 2) * S.trackIndex.step_s }; }
      }
    }
    if (best) text = `${t("tt_track", { label: trackText(best.tr), n: best.tr.count })} · ${mmss(best.sec)}`;
  }
  if (!text) { tip.hidden = true; return; }
  tip.hidden = false;
  tip.textContent = text;
  const pr = map.c.parentElement.getBoundingClientRect();
  tip.style.left = `${ev.clientX - pr.left + 14}px`;
  tip.style.top = `${ev.clientY - pr.top + 14}px`;
}
