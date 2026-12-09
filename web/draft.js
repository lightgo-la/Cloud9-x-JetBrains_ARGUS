// Step 2, Draft: the Fearless series, champion pool, recommendations and both compositions.
import { $, A, adjText, champs, clearError, esc, fmt, matchup, pct, S, showError, stackBar } from "./core.js";
import { bansHtml, champText, findsChampion, gamesWith, playedHtml, sortChampions } from "./champions.js";
import { keepFocus, local } from "./dom.js";
import { t } from "./i18n.js";
import { discardedSeries, keepDiscarded, saveSeries, storedSeries } from "./store.js";

export function applyTeams() {
  const m = matchup();
  setDraft(A.set_teams(m.us, m.them, $("d-link").checked));
}

const inProgress = () => S.draft?.step > 0 || S.draft?.games.length > 0;

/** Asks before work is thrown away, and keeps it for `restoreDiscarded`. */
export function mayDiscard(question) {
  if (!(S.draft?.step > 0 || (question === "new_confirm" && inProgress()))) return true;
  if (!confirm(t(question))) return false;
  keepDiscarded(A.series_save());
  return true;
}

/** Brings back the draft that was thrown away last; the current one takes its place. */
export function restoreDiscarded() {
  clearError();
  const back = discardedSeries(), now = inProgress() ? A.series_save() : null;
  if (!back) return;
  try {
    showSeries(A.series_restore(back));
    keepDiscarded(now);
    renderDraft();
  } catch (e) { showError(e); }
}

function showSeries(json) {
  const d = JSON.parse(json);
  $("d-mode").value = d.mode;
  $("d-bo").value = String(d.best_of);
  $("d-side").value = d.us_side;
  $("d-first").value = d.first === d.us_side ? "us" : "them";
  applyTeams();
}

/** The side of the map that drafts first. Since 2026 teams choose side and draft order separately. */
const firstSide = (ourSide, who) => (who === "us" ? ourSide : ourSide === "blue" ? "red" : "blue");

/** New settings of an untouched series count at once; otherwise they wait for "New series". */
export const settingsChanged = () => inProgress() || newSeries();

export const nextGame = () => A.draft_next_game($("d-next-side").value, firstSide($("d-next-side").value, $("d-next-first").value));

export function newSeries() {
  try {
    A.series_new($("d-mode").value, Number($("d-bo").value), $("d-side").value, firstSide($("d-side").value, $("d-first").value));
    applyTeams();
  } catch (e) { showError(e); }
}

let autoTimer = 0;
const opponentsTurn = () => S.draft.current && !S.draft.current.us && $("d-auto").checked;

/** Takes back the last move. While the opponent is played automatically, back to our own last decision: it would only move again. */
export function undo() {
  let state = A.draft_undo();
  for (let d = JSON.parse(state); $("d-auto").checked && d.can_undo && d.current && !d.current.us; d = JSON.parse(state)) state = A.draft_undo();
  return state;
}

export function setDraft(json) {
  clearTimeout(autoTimer); // a move planned for the draft as it was
  S.draft = JSON.parse(json);
  S.recs = null;
  if (S.saveDraft) saveSeries(A.series_save(), $("d-link").checked);
  if (!S.draft.complete) {
    try {
      const t0 = performance.now();
      S.recs = JSON.parse(A.recommend(Number($("d-depth").value), Number($("d-beam").value), Number($("d-width").value)));
      S.recs.ms = performance.now() - t0;
    } catch (e) { showError(e); }
  }
  renderDraft();
  if (opponentsTurn() && S.recs?.recs.length) {
    autoTimer = setTimeout(() => opponentsTurn() && act(() => A.draft_apply(S.recs.recs[0].champ)), 350);
  }
}

/** Continues the series of the last visit; false if there is none (or it no longer fits the champion table). */
export function restoreSeries() {
  const saved = storedSeries();
  if (!saved) return false;
  try {
    const json = A.series_restore(saved.series);
    $("d-link").checked = saved.link !== false;
    showSeries(json);
    return true;
  } catch (e) {
    console.warn("stored draft skipped:", e);
    local.set("argus.series.unreadable", saved.series); // the next move overwrites the stored one
    return false;
  }
}

export function act(fn) {
  clearError();
  try { setDraft(fn()); } catch (e) { showError(e); }
}

/** The demo: a whole first game, every choice the engine's first recommendation. */
export function demoDraft() {
  $("d-mode").value = "hard";
  $("d-bo").value = "3";
  $("d-side").value = "blue";
  $("d-first").value = "us";
  $("d-link").checked = true;
  $("d-auto").checked = false;
  newSeries();
  let state = S.draft;
  while (!state.complete) {
    const best = JSON.parse(A.recommend(4, 6, 10)).recs[0];
    state = JSON.parse(A.draft_apply(best.champ));
  }
  setDraft(A.draft_state());
}

/** How often both teams have played a champion in the loaded games, in words; empty if neither has. */
function playedBy(id) {
  const list = ["them", "us"].map((who) => [who, gamesWith(S.draft.played[who], id)]).filter(([, n]) => n.all).map(([who, n]) => t(`pl_by_${who}`, { n: n.all, of: S.draft.played[who].games }) + (n.now < n.all ? ` (${t("pl_now", { n: n.now })})` : ""));
  return list.length ? t("pl_by", { list: list.join(" · ") }) : "";
}

/** What both teams have played, without what is taken, banned or locked by now: the argument for a ban, and what is left for later. */
function renderPlayed() {
  const d = S.draft;
  const taken = [...d.banned, ...d.picked.blue, ...d.picked.red];
  for (const who of ["them", "us"]) {
    const p = d.played[who], team = d[`${who}_team`];
    $(`d-played-${who}`).hidden = !p.games;
    $(`d-played-${who}-title`).textContent = t("pl_title", { team: team ?? t(who), n: p.games });
    $(`d-played-${who}-list`).innerHTML = playedHtml(p, new Set([...taken, ...d.locked[who]])) + bansHtml(p);
  }
}

function sideName(side) {
  const us = S.draft.us_side === side;
  const team = us ? S.draft.us_team : S.draft.them_team;
  return `${t(side)}${team ? " · " + team : ""} (${t(us ? "us" : "them")})`;
}

export function renderDraft() {
  $("d-restore").hidden = !discardedSeries();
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
        <span class="lbl">${s.action === "ban" ? "B" : "P"}${s.i + 1}</span><span class="name">${s.champ != null ? esc(champText(s.champ)) : s.done ? "—" : ""}</span></div>`;
    $(`d-${side}`).innerHTML = `<h3>${esc(sideName(side))}</h3>${steps.filter((s) => s.action === "ban").map(slot).join("")}<div style="height:6px"></div>${steps.filter((s) => s.action === "pick").map(slot).join("")}`;
  }
  $("d-undo").disabled = !d.can_undo;
  $("d-skip").disabled = !d.current || d.current.action !== "ban";
  $("d-next").disabled = !d.complete || d.series_over;
  // History.
  $("d-history").innerHTML = d.games.length ? `<h2>${t("history")}</h2>` + d.games.map((g) => `<div class="history-game"><b>G${g.number}</b> (${t(g.us_side)}) ${t("us")}: ${g.us_picks.map(champText).join(", ")}<br>${t("them")}: ${g.them_picks.map(champText).join(", ")}</div>`).join("") : "";
  renderPlayed();
  renderPool();
  renderRecs();
  renderComp("blue");
  renderComp("red");
  $("d-adj").innerHTML = d.adjustments.length ? d.adjustments.map((a) => `<div class="note info">${esc(adjText(a))}</div>`).join("") : `<span class="muted">${t(d.link && d.played.them.games ? "adj_average" : "adj_none")}</span>`;
}

export function renderPool() {
  const d = S.draft;
  const q = $("d-search").value;
  const banned = new Set(d.banned);
  const pBlue = new Set(d.picked.blue), pRed = new Set(d.picked.red);
  const lockUs = new Set(d.locked.us), lockThem = new Set(d.locked.them);
  const lockInfo = new Map(d.lock_info.map((l) => [l.champ, l]));
  const rank = new Map((S.recs?.recs ?? []).map((r, i) => [r.champ, i + 1]));
  const actingUs = d.current?.us;
  const isPick = d.current?.action === "pick";
  const html = sortChampions(champs.filter((c) => (S.role === "all" || c.roles.includes(S.role)) && findsChampion(c, q))).map((c) => {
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
    const name = champText(c.id);
    const used = ["them", "us"].map((who) => [who, gamesWith(d.played[who], c.id).all]).filter(([, n]) => n).map(([who, n]) => `<span class="${who}">${n}</span>`);
    return `<button class="${cls}"${/ off/.test(cls) ? ' aria-disabled="true"' : ""} data-id="${c.id}" data-rank="${rank.get(c.id) ?? ""}" title="${esc([name, why, playedBy(c.id)].filter(Boolean).join(" — "))}">
      ${esc(name)}<div class="roles used-${used.length}">${c.roles.map((r) => t(r)).join(" · ")}</div><span class="why">${esc(why)}</span>${used.length ? `<span class="used" aria-hidden="true">${used.join("")}</span>` : ""}</button>`;
  }).join("") || `<p class="muted">${esc(t("search_none"))}</p>`;
  keepFocus($("d-pool"), () => ($("d-pool").innerHTML = html));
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
  const wanted = Math.min(8, Math.max(1, Number($("d-depth").value)));
  $("d-stats").textContent = t("search_stats", { nodes: r.nodes.toLocaleString(), ms: fmt(r.ms, 2) }) + (r.depth < wanted ? ` · ${t("search_cut", { d: r.depth, w: wanted })}` : "");
  // Early bans rarely reach a pick within the search depth: every value ties, so rank by the denied gain.
  const flat = r.recs.every((x) => Math.abs(x.value - r.recs[0].value) < 1e-3);
  const vals = r.recs.map((x) => (flat ? x.immediate : x.value));
  const hi = Math.max(...vals), lo = Math.min(...vals);
  $("d-recs").innerHTML = r.recs.map((x, i) => {
    const c = champs[x.champ];
    const v = flat ? x.immediate : x.value;
    const w = hi > lo ? 25 + 75 * ((v - lo) / (hi - lo)) : 100;
    const metric = (flat ? "" : `${t("value")} ${fmt(x.value)} · `) + t(r.is_ban ? "deny" : "gain", { v: `${x.immediate < 0 ? "−" : "+"}${fmt(Math.abs(x.immediate))}` });
    const reply = x.line.slice(0, 3).map(champText).join(" → ");
    return `<li data-id="${x.champ}" role="button" tabindex="0">
      <div class="head"><b>${i + 1}. ${esc(champText(x.champ))}</b><span class="muted small">${esc(metric)}</span></div>
      <div class="bar" style="width:${w}%"></div>
      <div class="sub">${esc(c.roles.map((rr) => t(rr)).join(" · "))}${topAttrs(c) ? " — " + esc(topAttrs(c)) : ""}</div>
      ${playedBy(x.champ) ? `<div class="sub by">${esc(playedBy(x.champ))}</div>` : ""}
      ${x.presence != null ? `<div class="sub">${esc(t("presence", { p: pct(x.presence) }))}</div>` : ""}
      ${reply ? `<div class="sub">${t("reply")}: ${esc(reply)}</div>` : ""}</li>`;
  }).join("");
}

export const warnText = (w) => t(`w_${w.code}`, { v: w.code === "ad_heavy" || w.code === "ap_heavy" || w.code.startsWith("vs_") ? pct(w.value) : fmt(w.value, 0) });

function renderComp(side) {
  const c = S.draft.comps[side];
  const g = c.gauges;
  const gauge = (k, v, raw) => `<div class="gauge"><span>${t(k)}</span><div class="track-bg"><div class="fill" style="width:${Math.round(v * 100)}%"></div></div><span class="val">${raw}</span></div>`;
  const dmg = c.totals[0] + c.totals[1];
  const ad = dmg ? c.totals[0] / dmg : 0;
  const lv = { 1: "lvl_info", 2: "lvl_warn", 3: "lvl_crit" };
  const roles = c.roles.map(([r, id]) => `${t(r)}: ${champText(id)}`).join(" · ");
  $(`d-comp-${side}`).className = `panel comp ${side}`;
  $(`d-comp-${side}`).innerHTML = `
    <h3>${esc(sideName(side))} — ${t("comp")} <span class="muted small">${t("comp_score")} ${fmt(c.score)}</span></h3>
    ${dmg ? stackBar([{ label: t("ad"), v: ad, color: "var(--ad)" }, { label: t("ap"), v: 1 - ad, color: "var(--ap)" }]) : ""}
    ${gauge("g_dmg", g.dmg, fmt(dmg, 0))}${gauge("g_tank", g.tank, fmt(c.totals[2], 0))}${gauge("g_cc", g.cc, fmt(c.totals[3], 0))}
    ${gauge("g_clear", g.clear, fmt(c.totals[4], 0))}${gauge("g_side", g.side, fmt(g.side * 5, 1))}${gauge("g_early", g.early, fmt(g.early * 5, 1))}
    ${roles ? `<div class="muted small" style="margin:6px 0">${esc(roles)}</div>` : ""}
    ${c.warnings.map((w) => `<div class="warn l${w.level}"><span class="lv">${t(lv[w.level])}</span>${esc(warnText(w))}</div>`).join("")}`;
}
