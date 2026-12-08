// "Watch a game" in step 4: the right game, the controls, the comparison, and that it shows what the simulation says.
//   node tests/web/replay_e2e.mjs
import { checker, launchEdge, sleep, startServer } from "./cdp.mjs";

const PORT = 18798, CDP_PORT = 9343;
const C = checker();
const check = C.check;
const app = await startServer(PORT);
let browser;

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-replay" });
  const { send, ev, call, until, shot, open } = browser;
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  browser.on((m) => { if (m.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: true }); });
  const click = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}).click(), true)`);
  const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`);
  const choose = (id, value) => call((id, value) => { const e = document.getElementById(id); e.value = value; e.dispatchEvent(new Event("change", { bubbles: true })); return true; }, id, value);
  const R = "window.__argus.replay";
  const jump = (s) => ev(`(${R}.jump(${s}), true)`);
  /** How many pixels of a map differ from the empty one: is anything drawn, and does it change? */
  const picture = (k) => ev(`(() => { const c = document.getElementById("rp-map-${k}"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] * 3 + d[i + 1] * 5 + d[i + 2]) | 0; return h })()`);

  check("app boots", !!(await open(`http://127.0.0.1:${PORT}/`)));
  await click("#intro-demo");
  await until(`document.getElementById("intro-demo").hidden && window.__argus.scenarios.simOut`);
  await ev(`(window.__argus.switchTab("simulate"), true)`);

  // ---- the game
  check("a typical game is ready, next to the default plan, and does not start by itself", await ev(`${R}.show.plan.events.length > 10 && !${R}.playing && ${R}.time === 0 && document.getElementById("rp-fig-1").getClientRects().length > 0`));
  check("it is one of the simulated games", await ev(`(() => { const s = ${R}.show, o = window.__argus.scenarios.simOut; return s.games === o.runs && Math.abs(s.won / s.games - o.results[0].result.win_rate) < 1e-6 && Math.abs((s.won - s.only_plan + s.only_default) / s.games - o.baseline.win_rate) < 1e-6 })()`), await text("#rp-about"));
  check("the page says what is simulated and what is drawn", /not a prediction/.test(await text("#sim-replay .note")) && /only drawn/.test(await text("#sim-replay .note")));
  const gold = await ev(`(() => { const s = ${R}.show.plan, b = window.__argus.scenarios.simOut.results[0].result.gold; return s.gold.slice(1).every((g, i) => g[1] > b[i].p25 && g[1] < b[i].p75) })()`);
  check("its gold curve runs in the middle half of all games", gold);
  check("ten players with the drafted champions", await ev(`(() => { const i = window.__argus.scenarios.simOut.inputs, t = document.getElementById("rp-who").textContent; return [...i.our_picks, ...i.their_picks].every(p => t.includes(p.champion)) })()`), await text("#rp-who"));
  const times = await ev(`[...document.querySelectorAll("#rp-events tbody tr")].map(r => r.cells[0].textContent)`);
  check("the table lists the events in order", times.length >= 12 && times.includes("6:00") && times.at(-1) === "35:00", times.join(" "));

  // ---- found at first sight
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  await ev(`(document.getElementById("intro-close").click(), window.scrollTo(0, 0), true)`);
  check("Play is on the first screen of a laptop, above the maps", await ev(`(() => { const p = document.getElementById("rp-play").getBoundingClientRect(), m = document.getElementById("rp-map-0").getBoundingClientRect(); return p.bottom < innerHeight && p.bottom <= m.top })()`), await ev(`String(Math.round(document.getElementById("rp-play").getBoundingClientRect().bottom))`));
  check("the results fit into two and a half screens", (await ev(`document.documentElement.scrollHeight`)) < 2.6 * 768 + 600, String(await ev(`document.documentElement.scrollHeight`)));
  const view = () => ev(`["watch", "gold", "why", "table"].filter(v => document.getElementById("sim-view-" + v).getClientRects().length > 0).join()`);
  check("one part of the results at a time", (await view()) === "watch");
  await ev(`(document.getElementById("sim-tab-watch").focus(), document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })), true)`);
  check("arrow keys go to the next part", (await view()) === "gold" && (await ev(`document.activeElement.id === "sim-tab-gold" && document.activeElement.getAttribute("aria-selected") === "true"`)));
  await click("#sim-tab-why");
  check("a suggestion can be tried from there", (await view()) === "why" && (await ev(`document.querySelectorAll("#sim-tuning .tune").length`)) === 3);
  await click("#sim-tab-watch");
  check("a game that ends the same way says so and offers another", (await ev(`${R}.show.plan.win === ${R}.show.default.win && document.getElementById("rp-same").getClientRects().length > 0`)) && /only this plan wins/.test(await text("#rp-differ")));
  await click("#rp-differ");
  check("... which shows the difference", (await ev(`${R}.show.plan.win && !${R}.show.default.win && document.getElementById("rp-same").hidden && document.querySelector("#rp-which .on").dataset.which === "only_plan"`)));
  check("how many games of each kind there are", await ev(`(() => { const s = ${R}.show, n = (w) => Number(document.querySelector('#rp-which [data-which="' + w + '"] span').textContent.replace(/\\D/g, "")); return n("won") === s.won && n("lost") === s.games - s.won && n("only_plan") === s.only_plan && n("only_default") === s.only_default })()`), await text("#rp-which"));
  await click("#rp-which [data-which=typical]");

  // ---- jumping
  await jump(0);
  const start = await picture(0);
  await click('#rp-events [data-jump="360"]');
  check("a time in the table jumps there", (await ev(`${R}.time`)) === 360 && (await text("#rp-time")) === "6:00" && /^6:00 /.test(await text("#rp-now-0")) && (await picture(0)) !== start);
  check("the row of the moment is marked", (await text("#rp-events tr.now td")) === "6:00");
  const near = await call(() => {
    const { show } = window.__argus.replay, r = show.plan, e = r.events.find((x) => x.t === 360), row = 360 / show.step_s;
    return [0, 1].map((team) => [0, 1, 2, 3, 4].filter((p) => Math.hypot(r.positions[(row * 10 + team * 5 + p) * 2] - e.at.x, r.positions[(row * 10 + team * 5 + p) * 2 + 1] - e.at.y) < 1200).length)[e.us ? 0 : 1];
  });
  check("the team that takes the dragon is at the dragon", near >= 4, String(near));
  await ev(`(() => { const r = document.getElementById("rp-range"); r.value = "1500"; r.dispatchEvent(new Event("input")); return true })()`);
  check("so does the time line", (await ev(`${R}.time`)) === 1500 && (await ev(`document.getElementById("rp-range").getAttribute("aria-valuetext")`)) === "25:00");
  const formation = await call(() => {
    const { show } = window.__argus.replay;
    // 24:00 to 26:30, a row every 5 s: how many of ours are in a side lane on average.
    const side = (r) => Array.from({ length: 30 }, (_, k) => [0, 1, 2, 3, 4].filter((p) => { const i = ((288 + k) * 10 + p) * 2, x = r.positions[i], y = r.positions[i + 1]; return Math.abs(x - y) > 5000 && x + y > 6000; }).length).reduce((a, b) => a + b) / 30;
    return [side(show.plan), side(show.default)];
  });
  check("late in the game our 1-3-1 stands next to the grouped default", formation[0] > 1.3 && formation[1] < 0.7, formation.map((x) => x.toFixed(1)).join(" vs "));
  const bad = await call(() => {
    const { show } = window.__argus.replay, g = JSON.parse(window.__argus.A.map());
    const inside = (w, x, y) => w.reduce((odd, a, i) => { const b = w[(i + 1) % w.length]; return a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x ? !odd : odd; }, false);
    let n = 0;
    for (let i = 0; i < show.plan.positions.length; i += 2) n += g.walls.some((w) => inside(w, show.plan.positions[i], show.plan.positions[i + 1]));
    return [g.walls.length, (200 * n) / show.plan.positions.length];
  });
  check("players walk around the walls", bad[0] > 50 && bad[1] < 1, `${bad[1].toFixed(2)} % of the positions are in one of ${bad[0]} walls`);

  // ---- what is going on
  const state = async (s) => { await jump(s); return { score: await text("#rp-score-0"), gold: Number((await text("#rp-gold-0")).replace("−", "-").replace(/[^\d-]/g, "")) }; };
  const baron = await ev(`${R}.show.plan.events.find(e => e.kind === "baron")`);
  const [was, is] = [await state(baron.t - 1), await state(baron.t + 0.1)];
  check("the score counts with the events", was.score.endsWith("Barons 0:0") && is.score.endsWith(baron.us ? "Barons 1:0" : "Barons 0:1"), `${was.score} -> ${is.score}`);
  check("the gold difference jumps with them", Math.abs(is.gold - was.gold - baron.gold) < 60, `${was.gold} -> ${is.gold}, Baron ${baron.gold}`);
  const wards = await call(() => {
    const { show } = window.__argus.replay, n = (r, team) => r.wards.filter((w) => w[0] === team && w[1] < 360 && w[2] > 360).length;
    return { plan: n(show.plan, 0), theirs: [n(show.plan, 1), n(show.default, 1)], vision: window.__argus.scenarios.simOut.results[0].plan.vision, habit: window.__argus.scenarios.simOut.inputs.opponent.dragon_wards_per_window };
  });
  check("as many wards as the plan and the opponent's habit say", wards.plan === { low: 2, medium: 4, high: 7 }[wards.vision] && wards.theirs.every((w) => w === Math.round(wards.habit)), JSON.stringify(wards));
  await shot("replay.png");

  // ---- the first frame after a click can carry a time from before it: this once stopped the replay at 0:00 with an error
  await jump(0);
  const early = await call(async () => {
    const real = window.requestAnimationFrame, seen = [];
    let first = true;
    window.requestAnimationFrame = (f) => real((now) => { const t = first ? now - 5000 : now; first = false; f(t); seen.push(window.__argus.replay.time); });
    document.getElementById("rp-play").click();
    await new Promise((r) => setTimeout(r, 500));
    window.requestAnimationFrame = real;
    const out = { least: Math.min(...seen), last: seen.at(-1), playing: window.__argus.replay.playing };
    if (out.playing) document.getElementById("rp-play").click();
    return out;
  });
  check("Play starts also when the first frame is older than the click", early.least >= 0 && early.last > 0 && early.playing, JSON.stringify(early));

  // ---- playing
  await jump(100);
  await choose("rp-speed", "60");
  await click("#rp-play");
  await sleep(600);
  const ran = await ev(`${R}.time`);
  check("plays at the chosen speed", ran > 115 && ran < 170 && (await ev(`${R}.playing`)), `${ran.toFixed(0)} s`);
  check("the button says that it can pause", /Pause/.test(await text("#rp-play")));
  await click("#rp-play");
  const held = await ev(`${R}.time`);
  await sleep(300);
  check("pauses", (await ev(`${R}.time`)) === held && !(await ev(`${R}.playing`)));
  await click("#rp-play");
  await ev(`(window.__argus.switchTab("macro"), true)`);
  await sleep(200);
  check("stops when another step is shown", !(await ev(`${R}.playing`)));
  await ev(`(window.__argus.switchTab("simulate"), true)`);
  await choose("rp-speed", "auto");
  const rates = [];
  for (const at of [240, 352]) {
    await jump(at);
    await click("#rp-play");
    await sleep(250);
    await click("#rp-play");
    rates.push((await ev(`${R}.time`)) - at);
  }
  check("highlights: fast between events, slow around them", rates[0] > 3 * rates[1] && rates[1] > 0.5, rates.map((x) => x.toFixed(1)).join(" vs "));
  await jump(2098);
  await choose("rp-speed", "60");
  await click("#rp-play");
  check("stops at the end", !!(await until(`!${R}.playing && ${R}.time === 2100`)) && /35:00/.test(await text("#rp-now-0")));
  await click("#rp-play");
  await sleep(150);
  check("Play at the end starts over", (await ev(`${R}.time`)) < 60);
  await click("#rp-play");

  // ---- which game
  for (const [which, want] of [["won", [true, null]], ["lost", [false, null]], ["only_plan", [true, false]], ["only_default", [false, true]]]) {
    await click(`#rp-which [data-which=${which}]`);
    const got = await ev(`${R}.show && [${R}.show.plan.win, ${R}.show.default.win]`);
    check(`game: ${which}`, got && got[0] === want[0] && (want[1] === null || got[1] === want[1]) && (await ev(`${R}.time`)) === 0, JSON.stringify(got));
  }
  check("rows that end differently are marked", (await ev(`document.querySelectorAll("#rp-events tr.differs").length`)) >= 1);
  await click("#rp-which [data-which=typical]");
  const games = [];
  for (const id of await ev(`[...document.getElementById("rp-plan").options].map(o => o.value)`)) {
    await choose("rp-plan", id);
    games.push(await ev(`JSON.stringify(${R}.show.plan.events)`));
  }
  check("every simulated plan has its own game", games.length === 3 && new Set(games).size === 3);
  await click("#rp-compare");
  check("without the comparison: one map, one column", (await ev(`document.getElementById("rp-fig-1").hidden && document.querySelectorAll("#rp-events th").length === 2`)));
  await click("#rp-compare");

  // ---- language, and what it is about
  await jump(361);
  await click("#lang");
  check("Korean, at the same moment of the same game", /드래곤/.test(await text("#rp-now-0")) && (await ev(`${R}.time`)) === 361 && !/rp_|undefined|[{}]/.test(await text("#sim-replay")));
  await click("#lang");
  await choose("g-them", "Stormbreak");
  check("another opponent: the old game is gone with the old results", await ev(`document.getElementById("sim-results").hidden`));
  await click("#sim-empty [data-fill=again]");
  check("... and a new one starts at 0:00", (await ev(`${R}.time`)) === 0 && (await ev(`${R}.show.games`)) === 2000);
  await call(() => { const s = window.__argus.scenarios.lib.filter((x) => x.selected); window.__argus.switchTab("draft"); document.getElementById("d-side").value = "red"; document.getElementById("d-new").click(); return s.length; });
  await ev(`(window.__argus.switchTab("simulate"), document.querySelector("#sim-empty [data-fill=again]").click(), true)`);
  check("on the red side we start in the upper right corner, and roles stand in for missing picks", await ev(`${R}.show.plan.positions[0] > 13000 && /Jungle/.test(document.getElementById("rp-who").textContent)`), await text("#rp-who"));

  // ---- phone
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(200);
  check("phone: the maps stand below each other and nothing sticks out", await ev(`(() => { const [a, b] = [0, 1].map(k => document.getElementById("rp-fig-" + k).getBoundingClientRect()); return b.top >= a.bottom && document.documentElement.scrollWidth <= 390 })()`));
  await ev(`(document.getElementById("rp-stage").scrollIntoView(), true)`);
  await shot("replay-phone.png");
  check("no console errors", browser.consoleErrors.length === 0, browser.consoleErrors.join(" | ").slice(0, 400));
} catch (e) {
  check("test ran to the end", false, e.stack);
} finally {
  browser?.close();
  app.kill();
}
console.log(C.failures ? `${C.failures} FAILED` : "ALL PASSED");
process.exit(C.failures ? 1 : 0);
