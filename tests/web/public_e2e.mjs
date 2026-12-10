// The public site as a stranger finds it: plain files without the ARGUS server, as on GitHub Pages.
//   node tests/web/public_e2e.mjs                 (web/ as it is)
//   SITE=target/site node tests/web/public_e2e.mjs (as it is published: node server/build-site.mjs)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { EXAMPLES } from "../../web/examples.js";
import { checker, launchEdge, ROOT } from "./cdp.mjs";

const PORT = 18790, CDP_PORT = 9341;
const C = checker();
const check = C.check;
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", wasm: "application/wasm", json: "application/json", png: "image/png" };
const DIR = path.resolve(ROOT, process.env.SITE ?? "web");
const site = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (req.method !== "GET") return res.writeHead(405).end(); // GitHub Pages answers like this
  try {
    const file = pathname === "/" ? "/index.html" : pathname;
    const body = readFileSync(path.join(DIR, file));
    res.writeHead(200, { "content-type": TYPES[file.split(".").pop()] ?? "text/plain" }).end(body);
  } catch {
    let page = "";
    try { page = readFileSync(path.join(DIR, "404.html")); } catch { /* web/ as it is has a template only */ }
    res.writeHead(404, { "content-type": "text/html" }).end(page);
  }
});
await new Promise((r) => site.listen(PORT, "127.0.0.1", r));
let browser;

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-public" });
  const { send, ev, until, shot, open } = browser;
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const asked = []; // dialogs
  let accept = true;
  browser.on((m) => {
    if (m.method !== "Page.javascriptDialogOpening") return;
    asked.push(m.params.message);
    send("Page.handleJavaScriptDialog", { accept });
  });
  const visible = (id) => ev(`(() => { const e = document.getElementById("${id}"); return !!e && e.getClientRects().length > 0 })()`);
  const text = (id) => ev(`document.getElementById("${id}").textContent`);
  const click = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}).click(), true)`);
  const tab = (name) => ev(`(window.__argus.switchTab("${name}"), true)`);
  const url = `http://127.0.0.1:${PORT}/`;

  await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__shift = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__shift += e.value; }).observe({ type: "layout-shift", buffered: true });` });
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  check("the page opens without a server", !!(await open(url)));
  check("nothing jumps while the first screen arrives (layout shift below 0.1)", (await ev(`window.__shift`)) < 0.1, await ev(`window.__shift`));
  await send("Emulation.clearDeviceMetricsOverride");
  const code = await ev(`[...new Set(performance.getEntriesByType("resource").map((r) => new URL(r.name).pathname).filter((p) => /\.(js|css|wasm)$/.test(p)).map((p) => p.split("/").slice(0, -1).join("/")))]`);
  check(process.env.SITE ? "all code comes from the folder of one version" : "the code comes from the page's folder", process.env.SITE ? code.every((d) => /^\/b\/[0-9a-f]{12}(\/pkg)?$/.test(d)) && code.length === 2 : code.every((d) => d === "" || d === "/pkg"), code.join());
  check("a skip link leads to the step on screen without changing it", await ev(`(() => { const a = document.querySelector(".skip"), before = location.hash; a.focus(); const shown = a.getBoundingClientRect().top >= 0; a.click(); return shown && document.activeElement.id === "content" && location.hash === before && document.querySelectorAll("main").length === 1 && document.querySelector("#content .tab.on") !== null; })()`));
  if (process.env.SITE) {
    const lost = await fetch(`${url}no/such/page`);
    const page = await lost.text();
    check("a wrong address gets a page that leads back", lost.status === 404 && page.includes('href="/Cloud9-x-JetBrains_ARGUS/"') && /없는 페이지/.test(page));
  }
  check("the introduction is shown on the first visit", (await visible("intro")) && /League of Legends/.test(await text("intro-body")) && /made-up/.test(await text("intro-data")));
  check("the footer links the source and carries the Riot notice", (await ev(`document.querySelector(".foot a").href`)).startsWith("https://github.com/") && /isn't endorsed by Riot Games/.test(await ev(`document.querySelector(".foot").textContent`)));
  check("preview for shared links: description and an image that exists", await ev(`(async () => { const m = (p) => document.querySelector(\`meta[property="\${p}"]\`).content; const r = await fetch(m("og:image").split("/").pop()); const b = await createImageBitmap(await r.blob()); return document.querySelector('meta[name="description"]').content.length > 50 && b.width === 1200 && b.height === 630 })()`));

  // The samples have a schedule: dates, results and a new top laner of Red Lynx.
  const sched = await ev(`(() => { const rows = [...document.querySelectorAll("#m-table tbody tr")].map((r) => [...r.cells].map((c) => c.textContent)); return { rows: rows.length, first: rows[0], former: [...document.querySelectorAll("#m-played .former")].map((e) => e.textContent) }; })()`);
  check("the sample games have a date, an opponent and a result", sched.rows === 16 && /^2026-\d\d-\d\d$/.test(sched.first[0]) && ["Team Azure", "Stormbreak"].includes(sched.first[1]) && /^(Won|Lost)$/.test(sched.first[2]), JSON.stringify(sched.first));
  const bans = await ev(`[...document.querySelectorAll("#m-played .bans .list")].map((e) => e.textContent)`);
  check("... their bans, the planted habit first", bans.length === 2 && /^Azir 14 Kai'Sa 14 Sejuani 14 Vi 14/.test(bans[0].replace(/\s+/g, " ").trim()), bans.join(" | "));
  check("... and a player who has left is told apart", sched.former.length === 1 && /^Tusk10 games · not in the last 5 games/.test(sched.former[0]), sched.former.join());

  // The map stresses one path per side.
  check("map legend names one path per side", await ev(`(() => { const s = [...document.querySelectorAll("#map-legend span")].map(e => e.textContent); return s.filter(x => x.startsWith("Blue side:")).length === 1 && s.filter(x => x.startsWith("Red side:")).length === 1 })()`), await text("map-legend"));
  await ev(`(document.querySelectorAll(".cluster")[3].focus(), true)`);
  check("a path chosen in the list by keyboard is the one shown", await ev(`(() => { const name = document.activeElement.children[1].firstChild.textContent; const s = [...document.querySelectorAll("#map-legend span:has(i)")].map(e => e.textContent); return s.length === 1 && s[0].includes(name) })()`));
  await ev(`(document.activeElement.blur(), true)`);

  // Nobody gets stuck in an empty step.
  await tab("simulate");
  check("simulate: an empty step offers to fill itself", await visible("sim-empty"));
  await click("#sim-empty [data-fill]");
  check("simulate: one click creates plans and compares them", (await ev(`document.querySelectorAll(".sim-card").length`)) === 4);
  await tab("scenarios");
  check("scenarios: the AI button says why it is off", (await ev(`document.getElementById("sc-ai").disabled`)) && (await visible("sc-ai-off")));
  await ev(`(window.__argus.scenarios.reset(), true)`);
  await click("#sc-empty [data-fill]");
  check("scenarios: an empty step offers plans from the data", (await ev(`document.querySelectorAll(".sc-card").length`)) === 3);
  await ev(`(window.__argus.scenarios.reset(), true)`);

  // An example answer about numbers that are not on screen says so and can bring them up.
  const example = async (name) => {
    await tab(name);
    await click("#assist-clear");
    await click("#assist-quick [data-q]");
    return ev(`!!document.querySelector("#assist-msgs-${name} [data-fill-demo]")`);
  };
  await ev(`(window.__argus.setAssistOpen(true), true)`);
  check("example answers: Scout shows its numbers from the start, the other steps do not", !(await example("macro")) && (await example("draft")) && (await example("scenarios")) && (await example("simulate")));
  await click("#assist-msgs-simulate [data-fill-demo]");
  check("example answers: the demo can be filled from there, on the same step", !!(await until(`document.querySelectorAll(".sim-card").length === 4 && document.getElementById("tab-simulate").classList.contains("on") && !document.querySelector("[data-demo-off]")`)));
  check("example answers: now they match every step", !(await example("draft")) && !(await example("scenarios")) && !(await example("simulate")));
  await click("#m-who [data-value=us]");
  check("example answers: looking at our own team is noticed", await example("macro"));
  await click("#m-who [data-value=them]");
  await ev(`(() => { document.querySelectorAll("#assist-clear").forEach(b => b.click()); for (const t of ["macro", "draft", "scenarios", "simulate"]) document.getElementById("assist-msgs-" + t).innerHTML = ""; window.__argus.setAssistOpen(false); window.__argus.scenarios.reset(); return true })()`);
  await click("#intro-close");
  await click("#intro-open");
  await tab("draft");
  await click("#d-reset");
  check("set up for the next part", (await ev(`window.__argus.S.draft.step`)) === 0);

  // The demo asks before it replaces a draft, then fills everything.
  await tab("draft");
  await click("#d-apply-top");
  asked.length = 0;
  accept = false;
  await click("#intro-demo");
  check("the demo asks before replacing a draft in progress", !!(await until(`!document.getElementById("intro-demo").disabled`)) && asked.length === 1);
  accept = true;
  check("declined: the draft is kept and no plans appear", (await ev(`window.__argus.S.draft.step`)) === 1 && (await ev(`window.__argus.scenarios.lib.length`)) === 0);
  await ev(`(() => { const s = document.getElementById("g-them"); s.value = [...s.options].find(o => o.value && !["Team Azure", "Red Lynx"].includes(o.value)).value; s.onchange(); return true })()`);
  await click("#intro-demo");
  check("the demo fills all four steps", !!(await until(`window.__argus.S.draft.complete && window.__argus.scenarios.lib.length === 3 && window.__argus.scenarios.simOut && document.getElementById("intro-demo").hidden`, 30000)) && asked.length === 2);
  check("the replaced draft can be brought back", await ev(`!document.getElementById("d-restore").hidden`));
  check("the demo is about the sample matchup and starts at step 1", await ev(`window.__argus.S.team === "Red Lynx" && document.getElementById("tab-macro").classList.contains("on")`));
  const guides = [];
  for (const name of ["macro", "draft", "scenarios", "simulate"]) {
    await tab(name);
    guides.push(await text("intro-body"));
  }
  check("every step says what to look at", new Set(guides).size === 4 && guides.every((g) => g.length > 60 && !/[{}]|demo_/.test(g)));
  await shot("public-demo.png");

  // The example answers say what the demo shows. Their numbers are compared with the analysis itself.
  const ctx = await ev(`Object.fromEntries(["macro", "draft", "scenarios", "simulate"].map(t => [t, window.__argus.assistContext(t)]))`);
  const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;
  const signed = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x)}`;
  const time = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const m = ctx.macro, j = m.jungle, f = m.late_game_formation, [us, them] = [ctx.draft.compositions.blue, ctx.draft.compositions.red];
  const opp = ctx.scenarios.simulator_inputs.opponent, plans = ctx.simulate.results;
  const fitted = /\+(\d\.\d)%p/.exec(ctx.scenarios.scenarios[0].evidence.find((e) => e.startsWith("Fitted")))?.[1] ?? "nothing was fitted";
  const KO_NAMES = { Gnar: "나르", Poppy: "뽀삐", Irelia: "이렐리아", Sylas: "사일러스", Ziggs: "직스" };
  const row = (values) => `| ${values.join(" | ")} |`;
  const facts = {
    game_plan: [pct(f.one_three_one), f.snapshots.toLocaleString("en"), pct(f.grouped), m.dragon_vision.wards_per_window, m.dragon_vision.windows, m.dragon_vision.average_of_loaded_teams_wards_per_window, pct(m.bot_laner.mid_after_14_rate), j.start_side.botside, j.first_gank_counts.top, time(j.mean_first_gank_s.top), j.level1_invades, m.games],
    early_counter: [j.first_gank_counts.top, j.level1_invades, j.start_side.botside, time(j.mean_first_gank_s.top), j.first_gank_counts.mid, m.dragon_vision.wards_per_window],
    win_cons: [...["cc", "tank", "side", "early"].map((k) => row([us.totals[k], them.totals[k]])), pct(us.physical_share), pct(f.one_three_one), ...["Gnar", "Poppy", "Irelia", "Sylas", "Ziggs"].map((c) => ({ en: ctx.draft.picks.blue.includes(c) ? c : `${c} is not in the draft`, ko: KO_NAMES[c] }))],
    best_fit: [pct(opp.gank_share[0]), us.totals.cc + us.totals.tank, them.totals.cc + them.totals.tank, fitted, pct(opp.formation[0] + opp.formation[1])],
    compare: [...["level1", "ganks", "objectives", "late_game"].map((p) => row(plans.slice(0, 3).map((r) => signed(r.gold_contribution_by_phase[p])))), row(plans.slice(0, 3).map((r) => pct(r.win_rate, 1))), pct(plans[3].win_rate, 1), (plans[0].tuning_suggestions[0].delta_win * 100).toFixed(1)],
  };
  for (const [key, values] of Object.entries(facts)) {
    for (const lang of ["en", "ko"]) {
      const missing = values.map((v) => v?.[lang] ?? v).filter((v) => !EXAMPLES[key][lang].includes(String(v)));
      check(`example “${key}” (${lang}) quotes the demo's numbers`, missing.length === 0, missing.join(", "));
    }
  }
  check("every example is checked", Object.keys(EXAMPLES).every((k) => facts[k]));
  const [punish, split, trade] = plans, p = ctx.scenarios.scenarios.map((s) => s.plan);
  check("the claims behind the advice hold", j.first_gank_counts.mid === j.first_gank_counts.bot && m.bot_laner.lane_swap_rate === 0 && them.roles.some((r) => r.role === "top" && r.champion === "Camille")
    && p[0].first_gank === "top" && p[0].jungle_start === "botside" && p[0].late_formation === "one_three_one" && p[1].late_formation === "grouped" && Math.max(punish.win_rate, trade.win_rate, split.win_rate) - Math.min(punish.win_rate, trade.win_rate, split.win_rate) < 0.016
    && punish.tuning_suggestions[0].field === "objective_focus" && punish.tuning_suggestions[0].value === "dragon" && split.tuning_suggestions[0].field === "late_formation" && split.tuning_suggestions[0].value === "one_three_one");
  check("every plan of the demo beats the default plan", plans.slice(0, 3).every((r) => r.delta_vs_baseline >= 0.015), plans.slice(0, 3).map((r) => signed(+(r.delta_vs_baseline * 100).toFixed(1))).join(", "));
  check("evidence is in words", ctx.scenarios.scenarios.every((s) => s.evidence.every((e) => !/ev_|undefined|NaN|[{}]/.test(e))) && ctx.scenarios.scenarios[1].evidence.some((e) => e.startsWith("We have more crowd control")));

  // The AI panel shows them, marked as examples, and never an error.
  await ev(`(window.__argus.setAssistOpen(true), true)`);
  for (const name of ["macro", "draft", "scenarios", "simulate"]) {
    await tab(name);
    const n = await ev(`document.querySelectorAll("#assist-quick [data-q]").length`);
    await click("#assist-quick [data-q]");
    check(`AI panel (${name}): ${n} example question(s), answered and marked`, n > 0 && await ev(`(() => { const a = document.querySelector("#assist-msgs-${name} .msg.ai"); return a.querySelector(".badge").textContent === "Example answer" && /Not a live AI answer/.test(a.textContent) && a.querySelector(".body").textContent.length > 200 })()`));
  }
  check("AI panel: own questions are off, with the reason", await ev(`document.getElementById("assist-input").disabled && document.getElementById("assist-send").disabled && /own computer/.test(document.getElementById("assist-input").placeholder)`));
  check("AI panel: no error anywhere", (await ev(`document.querySelectorAll(".msg.error, #error:not([hidden])").length`)) === 0);
  check("examples do not enter a conversation", await ev(`Object.values(window.__argus.assist.conv).every(c => c.history.length === 0)`));
  await ev(`(window.__argus.setAssistOpen(false), true)`);

  // Korean, a repeated demo, and the next visit.
  await click("#lang");
  check("Korean: the team lists, too", (await text("g-us")).includes("16경기") && !(await text("g-them")).includes("games"));
  check("Korean: introduction, footer and guide", /[가-힣]/.test(await text("intro-body")) && /승인을 받지 않았으며/.test(await ev(`document.querySelector(".foot").textContent`)));
  await click("#intro-open");
  check("“About” brings the introduction back", (await visible("intro-demo")) && /피어리스/.test(await text("intro-body")));
  await click("#intro-demo");
  await until(`document.getElementById("intro-demo").hidden`, 30000);
  check("a second demo does not pile up plans", (await ev(`window.__argus.scenarios.lib.length`)) === 3);
  await click("#intro-close");
  await send("Page.reload");
  await until(`document.body.dataset.ready === "1" && !document.getElementById("intro-demo").disabled`, 30000);
  check("closed stays closed on the next visit", !(await visible("intro")));
  check("the demo's draft and plans are still there", await ev(`window.__argus.S.draft.complete && window.__argus.scenarios.lib.length === 3`));

  // Phone.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await click("#intro-open");
  check("phone: introduction and footer fit", await ev(`document.documentElement.scrollWidth <= 390 && [...document.querySelectorAll("#intro, .foot")].every(e => e.getBoundingClientRect().right <= 391)`));
  // 11.5 px at 640 px of width; on a phone the text must not shrink with the map.
  const size = () => ev(`(() => { const c = document.getElementById("map"); return parseFloat(getComputedStyle(c).width) / c.width * window.__argus.map.k * 11.5 })()`);
  check("phone: names on the map stay readable", (await until(`window.__argus.map.builtFor === window.__argus.map.k`)) && (await size()) >= 9, `${(await size()).toFixed(1)} px`);
  await shot("public-phone.png");
  // A Korean browser gets Korean on its first visit; the choice of the visitor counts after that.
  await browser.unpinLanguage();
  await send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36", acceptLanguage: "ko-KR,ko;q=0.9" });
  await ev(`(localStorage.removeItem("argus.lang"), true)`);
  await open(url);
  check("a Korean browser starts in Korean", (await ev(`document.documentElement.lang`)) === "ko" && /스카우팅/.test(await ev(`document.querySelector('[data-tab="macro"]').textContent`)));
  await click("#lang");
  await open(url);
  check("... until the visitor chooses English", (await ev(`document.documentElement.lang`)) === "en");
  await send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36", acceptLanguage: "en-US,ko;q=0.5" });
  await ev(`(localStorage.removeItem("argus.lang"), true)`);
  await open(url);
  check("Korean as a second language does not count", (await ev(`document.documentElement.lang`)) === "en");
  // A plan stored by 1.0.1: a data plan changed in step 4 on the Korean page kept Korean words. It follows the language again,
  // without an AI. From a clean start: with loaded files the demo would ask first.
  await ev(`(localStorage.clear(), localStorage.setItem("argus.lang", "en"), true)`);
  await open(url);
  await ev(`(document.getElementById("intro-demo").click(), true)`);
  await until(`window.__argus.scenarios.simOut`, 60000);
  await browser.call(() => {
    const L = window.__argus.scenarios.lib, s = L.find((x) => x.template === "punish_gank");
    const old = { ...structuredClone(s), id: "sc-old-1", source: "custom", title: "상대 첫 갱 응징 · 첫 갱: 미드", summary: "상대가 먼저 갱킹하는 라인 쪽으로 정글을 돌고 카운터 갱킹합니다.", evidence: ["상대 첫 갱 탑 63%"], plan: { ...s.plan, first_gank: "mid" }, selected: false };
    delete old.demo;
    localStorage.setItem("argus.scenarios.v1", JSON.stringify([...L, old]));
  });
  await open(url);
  await ev(`(window.__argus.switchTab("simulate"), true)`);
  const legacy = await browser.call(() => ({ title: [...document.querySelectorAll("#sim-pick .sim-opt span")].at(-1).textContent, stored: JSON.parse(localStorage.getItem("argus.scenarios.v1")).find((s) => s.id === "sc-old-1") }));
  check("a plan changed in Korean by 1.0.1 is said in English, with its change", /^\d+\. Punish their first gank · First gank: Mid$/.test(legacy.title) && legacy.stored.base?.template === "punish_gank" && legacy.stored.title === undefined, JSON.stringify(legacy).slice(0, 300));
  check("no console errors", browser.consoleErrors.length === 0, browser.consoleErrors.join(" | "));
} catch (e) {
  check("test ran to the end", false, e.stack);
} finally {
  browser?.close();
  site.close();
}
console.log(C.failures ? `${C.failures} FAILED` : "ALL PASSED");
process.exit(C.failures ? 1 : 0);
