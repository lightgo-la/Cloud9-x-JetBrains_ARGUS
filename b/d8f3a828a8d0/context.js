// What the screens hand over: the numbers for AI Assist and the team report.
import { $, A, adjText, attrNames, champs, CLUSTER_HEX, heatView, matchup, mmss, pct, S, tracksView } from "./core.js";
import { aggressionText, gameRows, invadeText, leagueRows, mainPaths, renderMacro, startText, visionText } from "./scout.js";
import { bansReport, champName, champText, playedReport, withKoreanNames } from "./champions.js";
import { warnText } from "./draft.js";
import { t } from "./i18n.js";
import { campText, Minimap, RAMP_BLUE } from "./map.js";
import { DEMO_PICKS } from "./examples.js";
import { DEMO_TEAMS } from "./data.js";
import { scenariosContext, scenariosReport, showsDemoPlans } from "./scenarios.js";
import { simulationContext } from "./simulation.js";
import { reportFileName, reportHtml } from "./report.js";

// ---------------------------------------------------------------- AI Assist

const r2 = (x) => (typeof x === "number" ? Math.round(x * 100) / 100 : x);
const named = (attrs) => Object.fromEntries(attrNames.map((k, i) => [k, attrs[i]]));

const playedFor = (pool) => pool.slice(0, 40).map(({ champion, role, player, games }) => ({ champion, role, player, games }));
const bansFor = (list) => list.slice(0, 15).map(({ champion, games }) => ({ champion, games }));
const playersFor = (roster) => roster.map(({ player, role, games, recent }) => ({ player, role, games, in_last_5_games: recent }));

/** What the AI sees for the Macro Scouting tab: the profile on screen, flags and sample sizes included. */
function macroContext() {
  if (!S.profile) throw new Error("no team profile loaded");
  const p = S.profile, j = p.jungle;
  let implications = [];
  try { implications = JSON.parse(A.adjustments(S.team)).adjustments; } catch { /* no data */ }
  return {
    data_note: S.synthetic ? "synthetic sample data with planted tendencies (not real matches)" : S.grid ? "real professional matches recorded by GRID" : "loaded match files",
    compared_with_professional_teams: p.vs_league.length ? { season: p.league_season, traits: p.vs_league.map((x) => ({ trait: x.code, value: r2(x.value), league_average: r2(x.league_mean), percentile: Math.round(x.percentile * 100), certainty: r2(x.certainty) })) } : undefined,
    team: p.team,
    games: p.games,
    sides_played: { blue: p.blue_games, red: p.red_games },
    tendency: Object.fromEntries(Object.entries(p.tendency).map(([k, v]) => [k, Array.isArray(v) ? v.map(r2) : r2(v)])),
    jungle: {
      start_side: { topside: j.topside, botside: j.botside, unknown: j.unknown_start },
      level1_invades: j.low_resolution ? "cannot be seen at this position resolution" : j.invades,
      ...(j.low_resolution ? { first_ganks: "cannot be seen at this position resolution" } : {
        first_gank_counts: { top: j.first_gank[0], mid: j.first_gank[1], bot: j.first_gank[2], none_before_8min: j.no_gank },
        mean_first_gank_s: { top: r2(j.mean_first_gank_s[0]), mid: r2(j.mean_first_gank_s[1]), bot: r2(j.mean_first_gank_s[2]) },
      }),
      path_clusters: j.clusters.map((c) => ({ side: c.side, first_camps: c.signature, start_half: c.start_half, games: c.count, share: r2(c.share) })),
      per_game: j.per_game.map((g) => ({ game: g.match_id, date: g.date.slice(0, 10) || undefined, opponent: g.opponent, won: g.won ?? undefined, side: g.side, camps: g.camps.slice(0, 4), start_half: g.start_half, ...(j.low_resolution ? {} : { invaded: g.invaded }), first_gank: g.first_lane && !j.low_resolution ? { lane: g.first_lane, at_s: Math.round(g.first_lane_ms / 1000) } : null })),
      position_sample_interval_ms: j.sample_interval_ms,
      low_resolution: j.low_resolution,
    },
    dragon_vision: { window_s: p.dragon_vision.window_s, windows: p.dragon_vision.windows, wards: p.dragon_vision.wards, wards_per_window: r2(p.dragon_vision.wards_per_window), near_pit_share: r2(p.dragon_vision.near_pit_share), control_ward_share: r2(p.dragon_vision.control_share), estimated_positions: p.dragon_vision.estimated_positions, average_of_loaded_teams_wards_per_window: r2(S.leagueVision) },
    bot_laner: { lane_swap_rate: r2(p.lanes.lane_swap_rate), mid_after_14_rate: r2(p.lanes.adc_mid_rate), zone_share_1m30_10m: p.lanes.adc_early, zone_share_14m_20m: p.lanes.adc_mid_game },
    late_game_formation: { snapshots: p.split.snapshots, one_three_one: r2(p.split.one_three_one), one_four: r2(p.split.one_four), grouped: r2(p.split.grouped), other: r2(p.split.other), dominant: p.split.dominant, mean_spread_units: Math.round(p.split.mean_spread), side_lane_occupancy: r2(p.split.side_lane_occupancy) },
    players: playersFor(p.roster),
    champion_pool: playedFor(p.champion_pool),
    ...(p.drafts ? { bans: { drafts: p.drafts, by_them: bansFor(p.bans), against_them: bansFor(p.bans_against) } } : {}),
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
    series: { game: d.game, best_of: d.best_of, fearless: d.mode, first_pick: d.first === d.us_side ? "us" : "opponent", our_side: d.us_side, our_team: d.us_team, opponent_team: d.them_team, scouting_linked: d.link },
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
          value_meaning: `minimax difference in ARGUS composition score${S.meta ? " plus how often professionals pick or ban the champion" : ""} from the acting side's view (not a win probability)`,
          items: S.recs.recs.map((r) => ({ champ: champName(r.champ), value: r2(r.value), immediate_gain: r2(r.immediate), ...(r.presence != null ? { professional_draft_presence: r2(r.presence) } : {}), roles: champs[r.champ].roles, attributes: named(champs[r.champ].attrs), expected_reply: r.line.slice(0, 4).map(champName) })),
        }
      : null,
    champions_played_in_loaded_games: Object.fromEntries([["us", "us"], ["opponent", "them"]].map(([k, who]) => [k, { games: d.played[who].games, players: playersFor(d.played[who].roster), pool: playedFor(d.played[who].pool), ...(d.played[who].drafts ? { bans: bansFor(d.played[who].bans), banned_against: bansFor(d.played[who].bans_against), drafts: d.played[who].drafts } : {}) }])),
    scouting_adjustments: d.adjustments,
    opponent_tendency: d.opponent_tendency,
  };
}

export function assistContext(tab) {
  return withKoreanNames(({ draft: draftContext, scenarios: scenariosContext, simulate: simulationContext }[tab] ?? macroContext)());
}

/** Whether a step shows what the example answers are about: the sample matchup, the demo's draft, its plans and their simulation. */
export function showsDemo(tab) {
  const m = matchup();
  if (!S.synthetic || S.pending || m.us !== DEMO_TEAMS.us || m.them !== DEMO_TEAMS.them) return false;
  if (tab === "macro") return S.team === m.them;
  const names = (side) => S.draft.picked[side].map(champName).join(", ");
  if (S.draft.game !== 1 || names("blue") !== DEMO_PICKS.blue || names("red") !== DEMO_PICKS.red) return false;
  return tab === "draft" || showsDemoPlans(tab === "simulate");
}

// ---------------------------------------------------------------- team report

function reportScouting(team) {
  const p = JSON.parse(A.profile(team)), j = p.jungle, td = p.tendency;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 720;
  const mini = new Minimap(canvas, 430);
  const image = (draw) => { mini.render(draw); return canvas.toDataURL("image/png"); };
  // The buffers in Wasm memory are shared with the map on screen: copy, and let it redraw afterwards.
  const idx = JSON.parse(A.compute_tracks(team));
  const view = tracksView();
  const paths = idx.tracks.filter((x) => x.kind === "cluster");
  const tracks = mainPaths(j.clusters).map((c) => paths[c]).map((x, i) => ({ pts: view.slice(x.offset, x.offset + x.points * 2), color: CLUSTER_HEX[i], width: 4, ticks: true, step: idx.step_s, label: `${t(`${x.side}_side`)}: ${campText(x.label)} ×${x.count}` }));
  const maps = [{ src: image({ tracks }), caption: `${t("rep_map_paths")} · ${t("map_marks")}`, legend: tracks.map((x) => ({ color: x.color, label: x.label })) }];
  const heat = JSON.parse(A.compute_ward_heatmap(team, "dragon", 60));
  maps.push({ src: image({ heat: heatView(), peak: heat.peak, ramp: RAMP_BLUE }), caption: t("rep_map_wards"), legend: [] });

  const facts = [[t("card_start"), startText(j)], [t("card_invade"), invadeText(j)]];
  if (td.ganks_reliable) facts.push([t("card_gank"), ["lane_top", "lane_mid", "lane_bot"].map((k, i) => `${t(k)} ${j.first_gank[i]}`).join(" · ")]);
  else facts.push([t("card_gank"), t("not_visible")]);
  facts.push([t("card_vision"), visionText(p)], [t("card_lanes"), t("v_lanes", { a: pct(td.adc_mid_rate), b: pct(td.lane_swap_rate) })]);
  if (!p.vs_league.length) facts.push([t("card_aggr"), aggressionText(td)]);
  const notes = [];
  if (j.low_resolution) notes.push(t("low_res", { s: Math.round(j.sample_interval_ms / 1000) }));
  if (heat.estimated_positions) notes.push(t("est_pos", { n: heat.estimated_positions }));
  const rows = gameRows(j);
  return {
    facts, notes, maps,
    league: p.vs_league.length ? { title: t("league_title", { y: p.league_season }), rows: leagueRows(p).map((r) => [r.label, r.value, r.average, r.words]), note: t("league_note", { n: p.games }) } : null,
    formation: [[t("s131"), pct(p.split.one_three_one)], [t("s14"), pct(p.split.one_four)], [t("sgroup"), pct(p.split.grouped)], [t("sother"), pct(p.split.other)]],
    pool: [...playedReport({ pool: p.champion_pool, roster: p.roster }), ...bansReport(p)],
    games: {
      head: [t("game"), t("opp"), ...(rows[0]?.result != null ? [t("result")] : []), t("side_filter"), t("start"), t("first3"), t("first_gank")],
      rows: rows.map((g) => [g.game, g.opponent, ...(g.result != null ? [g.result] : []), t(g.side), g.start, g.camps, g.gank]),
    },
    implications: JSON.parse(A.adjustments(team)).adjustments.map(adjText),
  };
}

function reportDraft() {
  const d = S.draft;
  const names = (ids) => ids.map(champText).join(", ");
  const who = (us) => `${t(us ? "us" : "them")}${(us ? d.us_team : d.them_team) ? ` (${us ? d.us_team : d.them_team})` : ""}`;
  const games = d.games.map((g) => ({ title: `G${g.number} · ${t(g.us_side + "_side")}`, rows: [[who(true), names(g.us_bans), names(g.us_picks)], [who(false), names(g.them_bans), names(g.them_picks)]], warnings: [] }));
  if (d.step > 0) {
    const bans = (side) => d.steps.filter((s) => s.done && s.side === side && s.action === "ban").map((s) => (s.champ != null ? champText(s.champ) : t("rep_skipped"))).join(", ");
    const them = d.us_side === "blue" ? "red" : "blue";
    games.push({
      title: `G${d.game} · ${t(d.us_side + "_side")}${d.complete ? "" : ` · ${d.step}/20`}`,
      rows: [[who(true), bans(d.us_side), names(d.picked[d.us_side])], [who(false), bans(them), names(d.picked[them])]],
      warnings: d.picked[d.us_side].length ? d.comps[d.us_side].warnings.map(warnText) : [],
    });
  }
  return { games };
}

export function buildReport() {
  const { us, them } = matchup();
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const title = t("rep_head", { us: us || "—", them: them || "—" });
  const n = S.teams?.find((x) => x.team === them)?.games ?? 0;
  let scouting = null;
  try {
    if (them) scouting = reportScouting(them);
  } finally {
    renderMacro(); // restores the shared buffers for the map on screen
  }
  const html = reportHtml({
    title, subtitle: t("rep_sub", { date, n, them: them || "—" }), notes: S.synthetic ? [t("synthetic")] : [],
    headings: [t("rep_scouting", { them: them || "—" }), t("rep_draft"), t("rep_plans"), t("rep_sim")],
    scouting, draft: reportDraft(), ...scenariosReport(),
  });
  return { html, title, name: reportFileName(us, them, date) };
}
