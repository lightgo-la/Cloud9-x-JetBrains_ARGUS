// Step 4, "Watch a game": one of the simulated games on the map, next to the same game with the default plan.
// The engine says what happens and where everybody walks (scenario-core/scene.rs); this module plays it.
import { A, showError, wasm } from "./core.js";
import { $, esc, keepFocus, mmss } from "./dom.js";
import { champTextOf, ROLES } from "./champions.js";
import { t } from "./i18n.js";
import { Minimap } from "./map.js";

const WHICH = ["typical", "won", "lost", "only_plan", "only_default"];
const HEX = { blue: "#338ced", red: "#eb6263" };
/** Highlights: slow around an event (seconds before and after it), fast in between. Game seconds per second. */
const AUTO = { before: 16, after: 9, slow: 9, fast: 75 };

let input = null; // what simulation.js handed over: { key, runs, seed, plans: [{ id, name, plan }], inputs }
let picked = { plan: null, which: "typical", compare: true, speed: "auto" };
let show = null; // the engine's answer, with `positions` (a copy: the next call overwrites the buffer)
let shownFor = ""; // which question `show` answers
let time = 0;
let frame = 0;
let stages = []; // { map, replay, positions }

// ------------------------------------------------------------------ data

function load() {
  const plan = input.plans.find((p) => p.id === picked.plan) ?? input.plans[0];
  picked.plan = plan.id;
  const question = JSON.stringify([input.key, plan.plan, picked.which]);
  if (question === shownFor) return;
  pause();
  shownFor = question;
  time = 0;
  try {
    show = JSON.parse(A.replay(JSON.stringify({ plan: plan.plan, which: picked.which, runs: input.runs, seed: input.seed })));
  } catch (e) {
    show = null;
    showError(e);
  }
  if (!show) return;
  const all = new Float32Array(wasm.memory.buffer, A.scene_ptr(), A.scene_len());
  for (const r of [show.plan, show.default]) r.positions = all.slice(r.offset, r.offset + r.rows * 20);
}

/** The ten players: `{ name, short, role, side, us }`; a role without a pick goes by its own name. */
function players() {
  const i = input.inputs;
  const of = (picks, side, us) => ROLES.map((role) => {
    const picked = picks.find((p) => p.role === role)?.champion;
    const name = picked ? champTextOf(picked) : t(role);
    const letters = name.replace(/[^\p{L}]/gu, "");
    const short = letters.slice(0, /[가-힣]/.test(letters) ? 2 : 3); // Korean letters are wider
    return { name, picked, short, role, side, us };
  });
  const other = i.our_side === "blue" ? "red" : "blue";
  return [...of(i.our_picks, i.our_side, true), ...of(i.their_picks, other, false)];
}

/** The curve jumps at events: two points at the same second, of which the later one counts. */
const goldAt = (r, s) => {
  const i = r.curve.findLastIndex((c) => c[0] <= s), [a, ga] = r.curve[i], [b, gb] = r.curve[i + 1] ?? [a + 1, ga];
  return ga + (gb - ga) * ((s - a) / (b - a || 1));
};
/** What both teams have taken so far. */
function scoreText(r, s) {
  const count = (kinds, us) => r.events.filter((e) => e.t <= s && kinds.includes(e.kind) && e.us === us).length;
  return [["dragon"], ["grubs", "herald"], ["baron"]].map((kinds) => `${t(`rp_s_${kinds[0]}`)} ${count(kinds, true)}:${count(kinds, false)}`).join(" · ");
}
const goldText = (g) => `${g >= 0 ? "+" : "−"}${Math.abs(Math.round(g)).toLocaleString()}`;

function eventText(e) {
  const base = t(`rp_e_${e.kind}_${e.us ? "us" : "them"}`, { lane: e.lane ? t(`lane_${e.lane}`) : "" });
  return e.note ? `${base} (${t(`rp_n_${e.note}`)})` : base;
}

// ------------------------------------------------------------------ drawing

function draw() {
  if (!show) return;
  const who = players();
  for (const [k, st] of stages.entries()) {
    const r = st.replay, s = Math.min(time, r.seconds);
    const row = Math.min(s / show.step_s, r.rows - 1), i = Math.floor(row), f = row - i;
    const at = (p, axis) => {
      const a = r.positions[(i * 10 + p) * 2 + axis], b = r.positions[(Math.min(i + 1, r.rows - 1) * 10 + p) * 2 + axis];
      return Math.hypot(r.positions[(Math.min(i + 1, r.rows - 1) * 10 + p) * 2] - r.positions[(i * 10 + p) * 2], r.positions[(Math.min(i + 1, r.rows - 1) * 10 + p) * 2 + 1] - r.positions[(i * 10 + p) * 2 + 1]) > 2500 ? a : a + (b - a) * f; // nobody glides home after a death
    };
    const now = r.events.filter((e) => Math.abs(e.t - s) < AUTO.after);
    st.map.render({
      wards: r.wards.filter((w) => s >= w[1] && s < w[2]).map((w) => ({ x: w[3].x, y: w[3].y, color: HEX[who[w[0] * 5].side] })),
      rings: now.map((e) => ({ x: e.at.x, y: e.at.y, color: HEX[who[e.us ? 0 : 5].side], age: (s - e.t) / AUTO.after })),
      players: who.map((p, n) => ({ ...p, color: HEX[p.side], x: at(n, 0), y: at(n, 1), dead: r.dead.some((d) => d[0] === n && s >= d[1] && s < d[2]) })),
    });
    const last = r.events.findLast((e) => e.t <= s + 0.5);
    const gold = goldAt(r, s);
    $(`rp-gold-${k}`).textContent = `${t("rp_gold")} ${goldText(gold)}`;
    $(`rp-gold-${k}`).className = `rp-gold ${gold >= 0 ? "up" : "down"}`;
    const score = scoreText(r, s);
    if ($(`rp-score-${k}`).textContent !== score) $(`rp-score-${k}`).textContent = score;
    const text = last ? `${mmss(last.t)} ${eventText(last)}` : "";
    if ($(`rp-now-${k}`).textContent !== text) $(`rp-now-${k}`).textContent = text;
  }
  $("rp-time").textContent = mmss(time);
  $("rp-range").value = String(Math.round(time));
  $("rp-range").setAttribute("aria-valuetext", mmss(time));
  document.querySelectorAll("#rp-events tbody tr").forEach((tr) => tr.classList.toggle("now", Math.abs(Number(tr.dataset.t) - time) < AUTO.after));
}

// ------------------------------------------------------------------ playing

const length = () => Math.max(...stages.map((s) => s.replay.seconds));
export const playing = () => frame !== 0;

function rate() {
  if (picked.speed !== "auto") return Number(picked.speed);
  return stages.some((s) => s.replay.events.some((e) => time > e.t - AUTO.before && time < e.t + AUTO.after)) ? AUTO.slow : AUTO.fast;
}

function play() {
  if (!show || frame) return;
  if (time >= length()) time = 0;
  let before = performance.now();
  const step = (now) => {
    if (!$("rp-stage").offsetParent) return pause(); // another step of the app is shown
    // A frame can carry a time from before the click, and after a pause a very long one.
    time = Math.min(length(), time + (Math.min(Math.max(now - before, 0), 100) / 1000) * rate());
    before = now;
    draw();
    if (time >= length()) return pause();
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  labelPlay();
}

function pause() {
  cancelAnimationFrame(frame);
  frame = 0;
  labelPlay();
}

function labelPlay() {
  $("rp-play").textContent = frame ? `❚❚ ${t("rp_pause")}` : `▶ ${t("rp_play")}`;
}

function jump(to) {
  time = Math.min(length(), Math.max(0, to));
  draw();
}

// ------------------------------------------------------------------ page

/** The events of both games in one table: the same moment in one row. */
function eventRows() {
  const key = (e) => (["invade", "defend", "caught", "clash"].includes(e.kind) ? "level1" : ["their_gank", "our_gank", "end"].includes(e.kind) ? e.kind : `${e.t}`);
  const rows = new Map();
  for (const [k, r] of [show.plan, show.default].slice(0, picked.compare ? 2 : 1).entries()) for (const e of r.events) rows.set(key(e), { ...rows.get(key(e)), [k]: e });
  return [...rows.values()].map((r) => ({ t: Math.min(r[0]?.t ?? Infinity, r[1]?.t ?? Infinity), cells: [r[0], r[1]] })).sort((a, b) => a.t - b.t);
}

function tableHtml(name) {
  const cell = (e) => (e ? `<td class="${e.us ? "up" : "down"}">${esc(eventText(e))}${e.gold ? ` <span class="muted">${goldText(e.gold)}</span>` : ""}</td>` : `<td class="muted">—</td>`);
  const two = picked.compare;
  const rows = eventRows().map((r) => {
    const differs = two && r.cells[0]?.us !== r.cells[1]?.us;
    return `<tr data-t="${r.t}"${differs ? ' class="differs"' : ""}><td><button type="button" class="link" data-jump="${r.t}">${mmss(r.t)}</button></td>${cell(r.cells[0])}${two ? cell(r.cells[1]) : ""}</tr>`;
  }).join("");
  return `<table><thead><tr><th>${esc(t("rp_time"))}</th><th>${esc(name)}</th>${two ? `<th>${esc(t("sim_baseline"))}</th>` : ""}</tr></thead><tbody>${rows}</tbody></table>${two ? `<p class="muted small">${esc(t("rp_differs"))}</p>` : ""}`;
}

/** Called with the results on screen, also after a change of language; a running game goes on if it is still the same one. */
export function renderReplay(next) {
  input = next;
  load();
  const option = (value, label, on) => `<option value="${esc(value)}"${on ? " selected" : ""}>${esc(label)}</option>`;
  $("rp-plan").innerHTML = input.plans.map((p) => option(p.id, p.name, p.id === picked.plan)).join("");
  $("rp-speed").innerHTML = [["auto", t("rp_auto")], ["10", "×10"], ["30", "×30"], ["60", "×60"]].map(([v, l]) => option(v, l, v === picked.speed)).join("");
  $("rp-compare").checked = picked.compare;
  $("rp-none").hidden = !!show;
  $("rp-body").hidden = !show;
  // Which game: with the number of such games, so that a rare one is not taken for the rule.
  const count = show && { won: show.won, lost: show.games - show.won, only_plan: show.only_plan, only_default: show.only_default };
  keepFocus($("rp-which"), () => ($("rp-which").innerHTML = WHICH.map((w) => `<button type="button" data-which="${w}" class="${w === picked.which ? "on" : ""}" aria-pressed="${w === picked.which}"${count?.[w] === 0 ? " disabled" : ""}>${esc(t(`rp_w_${w}`))}${count && w in count ? ` <span class="muted">${count[w].toLocaleString()}</span>` : ""}</button>`).join("")));
  if (!show) return;
  // Two plans that end the same way are a poor picture of what a plan changes: say so and offer a better one.
  $("rp-same").hidden = !(picked.compare && show.plan.win === show.default.win && show.only_plan > 0);
  $("rp-same-text").textContent = t(show.plan.win ? "rp_both_win" : "rp_both_lose");
  const name = input.plans.find((p) => p.id === picked.plan).name;
  $("rp-about").textContent = `${t("rp_about", { g: show.game + 1, n: show.games.toLocaleString() })} ${t("rp_counts", { a: show.only_plan, b: show.only_default })}`;
  $("rp-title-0").textContent = name;
  $("rp-fig-1").hidden = !picked.compare;
  $("rp-stage").classList.toggle("two", picked.compare);
  stages = [show.plan, show.default].slice(0, picked.compare ? 2 : 1).map((replay, k) => ({ replay, map: maps[k] }));
  $("rp-range").max = String(Math.round(length()));
  $("rp-marks").innerHTML = show.plan.events.map((e) => `<i class="${e.us ? "up" : "down"}" style="left:${(e.t / length()) * 100}%"></i>`).join("");
  $("rp-who").innerHTML = [0, 5].map((from) => players().slice(from, from + 5)).map((team) => `<span><i class="dot ${team[0].side}"></i><b>${esc(t(team[0].us ? "us" : "them"))}</b> ${team.map((p) => `${p.short === p.name ? "" : `${esc(p.short)} = `}${esc(p.name)}${p.picked ? ` <span class="muted">${esc(t(p.role))}</span>` : ""}`).join(", ")}</span>`).join("");
  $("rp-events").innerHTML = tableHtml(name);
  labelPlay();
  time = Math.min(time, length());
  draw();
}

let maps = [];
export function initReplay() {
  maps = [0, 1].map((k) => {
    const c = $(`rp-map-${k}`);
    c.width = c.height = 640 * Math.min(2, Math.max(1, Math.ceil(devicePixelRatio)));
    const m = new Minimap(c);
    new ResizeObserver(() => { if (show && c.clientWidth && m.builtFor !== m.k) draw(); }).observe(c);
    return m;
  });
  const change = (id, set) => ($(id).onchange = (e) => { set(e.target); renderReplay(input); });
  change("rp-plan", (x) => (picked.plan = x.value));
  change("rp-compare", (x) => (picked.compare = x.checked));
  const choose = (which) => {
    picked.which = which;
    renderReplay(input);
  };
  $("rp-which").onclick = (e) => {
    const b = e.target.closest("[data-which]");
    if (b) choose(b.dataset.which);
  };
  $("rp-differ").onclick = () => {
    choose("only_plan");
    $("rp-play").focus({ preventScroll: true }); // the link is gone
  };
  $("rp-speed").onchange = (e) => (picked.speed = e.target.value);
  $("rp-play").onclick = () => (frame ? pause() : play());
  $("rp-range").oninput = (e) => jump(Number(e.target.value));
  $("rp-events").onclick = (e) => {
    const b = e.target.closest("[data-jump]");
    if (b) jump(Number(b.dataset.jump));
  };
}

/** For automated checks. */
export const _debug = { get show() { return show; }, get time() { return time; }, get playing() { return frame !== 0; }, jump };
