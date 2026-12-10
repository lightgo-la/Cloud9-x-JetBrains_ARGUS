// End-to-end check of the 4-step workflow (Scout → Draft → Scenarios → Simulate) and the Settings
// dialog, in headless Edge against the local mock API (no network, no API spend).
//   node tests/web/flow_e2e.mjs
import { rmSync, existsSync } from "node:fs";
import path from "node:path";
import { startMock } from "../server/mock_anthropic.mjs";
import { ROOT, checker, startServer, launchEdge, sleep } from "./cdp.mjs";

const APP_PORT = 18768, NOKEY_PORT = 18769, CDP_PORT = 9335;
const C = checker();
const check = C.check;
const mock = await startMock();
const LOCAL_A = path.join(ROOT, "target/e2e-flow-a.json");
const LOCAL_B = path.join(ROOT, "target/e2e-flow-b.json");
rmSync(LOCAL_A, { force: true });
rmSync(LOCAL_B, { force: true });
const app = await startServer(APP_PORT, { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ARGUS_LOCAL_CONFIG: LOCAL_A });
// No credential at all, but pointed at the mock so a key entered in Settings never reaches the real API.
const nokey = await startServer(NOKEY_PORT, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ARGUS_LOCAL_CONFIG: LOCAL_B });
let browser;
const tab = (name) => browser.ev(`document.querySelector('.tabs [data-tab="${name}"]').click(); true`);
// Nothing may stick out sideways.
const noOverflow = () => browser.ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
const visible = (sel) => browser.call((s) => { const e = document.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"; }, sel);

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-flow" });
  const { send, ev, until, shot, consoleErrors } = browser;
  await send("Page.navigate", { url: `http://127.0.0.1:${APP_PORT}/` });
  check("app boots", !!(await until(`document.body.dataset.ready === "1"`, 30000)));
  await ev(`localStorage.removeItem("argus.scenarios.v1"); true`);

  // ---- header / step chrome
  check("4 workflow steps in order", (await ev(`[...document.querySelectorAll(".tabs button")].map(b => b.dataset.tab).join()`)) === "macro,draft,scenarios,simulate");
  check("step 1 active with hint and a next-step button", await ev(`document.querySelector('.tabs [data-tab="macro"]').classList.contains("on") && document.getElementById("tab-hint").textContent.length > 10 && document.getElementById("next-step").textContent.includes("Draft")`));
  check("settings button is the right-most header control", await ev(`(() => { const r = [...document.querySelectorAll(".top .right > *")].filter(e => e.getBoundingClientRect().width > 0); return r.at(-1).id === "settings-open"; })()`));
  check("settings badge shows a working key (green)", !!(await until(`document.getElementById("settings-open").dataset.state === "ok"`)));
  check("scout: map + side panels visible, no sideways overflow", (await visible("#map")) && (await visible("#m-insights")) && (await noOverflow()));
  check("layer control hides irrelevant fields", await ev(`document.querySelector(".for-wards").hidden && !document.querySelector(".for-paths").hidden`));
  await shot("flow-1-scout.png");

  // ---- step 2
  await ev(`document.getElementById("next-step").click(); true`);
  check("next-step moves to Draft and marks Scout done", await ev(`document.getElementById("tab-draft").classList.contains("on") && document.querySelector('.tabs [data-tab="macro"]').classList.contains("done")`));
  await ev(`(() => { for (let k = 0; k < 10; k++) document.getElementById("d-apply-top").click(); return true })()`);
  await until(`window.__argus.S.draft.step === 10`);
  check("draft: board, pool and recommendations visible", (await visible("#d-blue")) && (await visible("#d-pool .champ")) && (await visible("#d-recs li")) && (await noOverflow()));
  await shot("flow-2-draft.png");

  // ---- who plays what, and champion names in Korean
  const played = await browser.call(() => {
    const S = window.__argus.S, d = S.draft, gone = new Set([...d.banned, ...d.picked.blue, ...d.picked.red]);
    const count = (who, id) => d.played[who].pool.filter((c) => c.champ === id).reduce((n, c) => n + c.games, 0);
    const top = S.recs.recs.map((r) => r.champ).find((id) => count("them", id));
    return {
      games: d.played.them.games, struck: document.querySelectorAll("#d-played-them-list s").length, gone: d.played.them.pool.filter((c) => gone.has(c.champ)).length,
      roles: document.querySelectorAll("#d-played-them-list .played:not(.bans)").length, players: d.played.them.roster.length, scout: document.querySelectorAll("#m-played .played:not(.bans) .list span").length, bans: document.querySelectorAll("#m-played .bans").length, pool: S.profile.champion_pool.length,
      why: top == null ? "" : document.querySelector(`#d-recs li[data-id="${top}"] .by`).textContent, n: count("them", top),
      badges: [...document.querySelectorAll("#d-pool .champ")].every((b) => (b.querySelector(".used .them")?.textContent ?? "0") === String(count("them", Number(b.dataset.id)))),
    };
  });
  check("scout lists every champion the team has played, and its bans", played.scout === played.pool && played.pool > 5 && played.bans === 2);
  check("draft lists them by role and strikes out what is gone", played.roles === played.players && played.players >= 5 && played.struck === played.gone && played.gone > 0, JSON.stringify(played));
  check("a recommendation says how often the opponent plays it", played.why.includes(`opponent ${played.n} of ${played.games}`), played.why);
  check("the champion list shows the same numbers", played.badges);
  const type = (q) => ev(`(() => { const i = document.getElementById("d-search"); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event("input")); return [...document.querySelectorAll("#d-pool .champ")].map((b) => b.firstChild.textContent.trim()).join(); })()`);
  check("Korean names can be searched on the English page", (await type("리신")) === "Lee Sin");
  await ev(`(document.getElementById("lang").click(), true)`);
  check("Korean: the search field is redrawn, by first consonants too", (await type("ㄹㅅㄷㄹ")) === "리산드라" && (await type("lee sin")) === "리 신");
  check("nothing found is said", (await type("없는 챔피언")) === "" && /없습니다/.test(await ev(`document.getElementById("d-pool").textContent`)));
  await type("");
  const english = await ev(`(() => { const names = new Set(JSON.parse(window.__argus.A.champions()).champions.map((c) => c.name)); const hit = []; for (const id of ["m-played", "d-blue", "d-red", "d-pool", "d-recs", "d-played-them", "d-comp-blue", "sc-inputs"]) { const w = document.createTreeWalker(document.getElementById(id), NodeFilter.SHOW_TEXT); while (w.nextNode()) for (const p of w.currentNode.textContent.split(/[,:→·]|\d+\.?/)) if (names.has(p.trim())) hit.push(id + ": " + p.trim()); } return hit.join(); })()`);
  check("Korean: no champion is left in English", english === "", english);
  const camps = await ev(`["m-clusters", "m-table", "map-legend"].map((i) => document.getElementById(i).textContent).join(" ").match(/Wolves|Gromp|Krugs|Raptors|enemy/g)?.join() ?? ""`);
  check("Korean: camps too", camps === "" && /두꺼비|칼날부리/.test(await ev(`document.getElementById("m-clusters").textContent`)), camps);
  check("the AI still gets English names, and the Korean ones beside them", await ev(`(() => { const c = window.__argus.assistContext("draft"); return c.picks.blue.every((n) => /^[A-Z]/.test(n) && /[가-힣]/.test(c.champion_names_ko[n])) && c.champions_played_in_loaded_games.opponent.pool.length > 5; })()`));
  await shot("flow-2-draft-ko.png");
  await ev(`(document.getElementById("lang").click(), true)`);

  // ---- step 3: data-driven scenarios
  await tab("scenarios");
  check("scenarios: empty state explains what to do", await ev(`!document.getElementById("sc-empty").hidden && document.getElementById("sc-empty").textContent.length > 20`));
  check("scenarios: inputs summarise opponent + picks", (await ev(`document.getElementById("sc-inputs").textContent`)).length > 40);
  await ev(`document.getElementById("sc-data").click(); true`);
  check("data suggestions add 3 cards, all selected", await until(`document.querySelectorAll(".sc-card").length === 3 && document.querySelectorAll(".sc-card.sel").length === 3`));
  check("card shows plan chips and evidence", await ev(`document.querySelectorAll(".sc-card")[0].querySelectorAll(".pchip").length === 10 && document.querySelectorAll(".sc-card")[0].textContent.length > 120`));
  // ---- AI scenarios through the mock (structured output)
  await ev(`(() => { window.__cardCounts = []; new MutationObserver((recs) => recs.forEach((r) => window.__cardCounts.push([...r.addedNodes].filter((n) => n.nodeType === 1).length))).observe(document.getElementById("sc-list"), { childList: true }); return true })()`);
  await ev(`document.getElementById("sc-count").value = "2"; document.getElementById("sc-intent").value = "bot focus"; document.getElementById("sc-ai").click(); true`);
  check("AI scenarios arrive (2 more cards)", !!(await until(`document.querySelectorAll(".sc-card").length === 5`, 20000)), await ev(`document.getElementById("sc-status").textContent`));
  check("AI cards badged and selected for simulation", await ev(`document.querySelectorAll(".sc-card .badge.ai").length === 2 && document.querySelectorAll(".sc-card.sel").length === 2`));
  const last = mock.requests.at(-1).body;
  check("AI request used structured output with the intent", last.output_config?.format?.type === "json_schema" && /bot focus/.test(JSON.stringify(last.messages)));
  check("scenarios appeared one at a time (4 → 5 cards) before the end", (await ev(`window.__cardCounts.includes(4) && window.__cardCounts.includes(5)`)));
  check("generation status shows the cost and session total", /≈ \$0\.\d+ \(session \$/.test(await ev(`document.getElementById("sc-status").textContent`)), await ev(`document.getElementById("sc-status").textContent`));
  // Edit a plan field inline.
  await ev(`document.querySelector('.sc-card [data-act="edit"]').click(); true`);
  check("edit mode shows 10 selects", (await ev(`document.querySelectorAll(".sc-card .pedit select").length`)) === 10);
  await ev(`(() => { const s = document.querySelector('.sc-card select[data-field="vision"]'); s.value = "high"; s.dispatchEvent(new Event("change", { bubbles: true })); return true })()`);
  check("edited value saved", (await ev(`window.__argus.scenarios.lib[0].plan.vision`)) === "high");
  check("scenarios: no sideways overflow", await noOverflow());
  await shot("flow-3-scenarios.png");

  // ---- step 4
  await ev(`document.getElementById("sc-simulate").click(); true`);
  check("simulate button runs and switches to step 4", !!(await until(`document.getElementById("tab-simulate").classList.contains("on") && !document.getElementById("sim-results").hidden`)));
  check("result cards: 2 plans + baseline", (await ev(`document.querySelectorAll(".sim-card").length`)) === 3);
  check("win estimates are percentages", await ev(`[...document.querySelectorAll(".sim-card .big")].every(e => /^\\d{1,3}\\.\\d%$/.test(e.textContent))`));
  check("gold chart drawn with bands and lines", await ev(`document.querySelectorAll("#sim-chart polygon").length === 1 && document.querySelectorAll("#sim-chart polyline").length === 6`));
  await ev(`(document.getElementById("sim-tab-gold").click(), true)`);
  await ev(`(() => { const h = document.querySelector("#sim-chart .hit"); const r = h.getBoundingClientRect(); h.dispatchEvent(new MouseEvent("mousemove", { clientX: r.left + r.width / 2, clientY: r.top + 20, bubbles: true })); return true })()`);
  check("chart crosshair tooltip lists every series", await ev(`!document.querySelector("#sim-chart .tooltip").hidden && document.querySelectorAll("#sim-chart .tooltip div").length === 3`));
  check("phase bars and tuning rendered", await ev(`document.querySelectorAll(".pb-row").length === 5 && document.querySelectorAll(".tune").length === 2`));
  const sim1 = await ev(`window.__argus.scenarios.simOut.results.map(r => r.result.win_rate).join()`);
  await ev(`document.getElementById("sim-run").click(); true`);
  check("same seed reproduces the same estimates", (await ev(`window.__argus.scenarios.simOut.results.map(r => r.result.win_rate).join()`)) === sim1);
  const tuneBtn = await ev(`!!document.querySelector("#sim-tuning [data-apply]")`);
  if (tuneBtn) {
    const n = await ev(`window.__argus.scenarios.lib.length`);
    await ev(`document.querySelector("#sim-tuning [data-apply]").click(); true`);
    check("applying a tuning suggestion adds a variant and compares it", (await ev(`window.__argus.scenarios.lib.length`)) === n + 1 && (await ev(`window.__argus.scenarios.simOut.results.length`)) === 2);
  }
  check("simulate: no sideways overflow", await noOverflow());
  await shot("flow-4-simulate.png");

  // ---- Korean UI on the new steps
  await ev(`document.getElementById("lang").click(); true`);
  check("Korean labels on steps and results", await ev(`document.querySelector('.tabs [data-tab="simulate"]').textContent.includes("시뮬레이션") && document.querySelector(".sim-card").textContent.includes("승률")`), await ev(`document.querySelector(".sim-card").textContent.slice(0, 60)`));
  await shot("flow-4-simulate-ko.png");
  await tab("scenarios");
  check("Korean scenario templates", await ev(`/[가-힣]/.test(document.querySelector(".sc-card:last-child h3").textContent)`));
  check("AI cards written in English are translated in the Korean UI, and say so", !!(await until(`(() => { const ai = [...document.querySelectorAll(".sc-card")].filter(c => c.querySelector(".badge.ai")); return ai.length > 0 && ai.every(c => c.querySelector(".badge.lang")?.textContent === "EN → KO" && c.querySelector("h3").textContent.includes("번역: ")) })()`)), await ev(`[...document.querySelectorAll(".sc-card h3")].map(h => h.textContent).join(" | ")`));
  check("... their phases and lists too", await ev(`(() => { const c = [...document.querySelectorAll(".sc-card")].find(c => c.querySelector(".badge.ai")); return [...c.querySelectorAll(".phase li, .sub li")].every(li => li.textContent.startsWith("번역: ")) })()`));
  check("... once: the translation is kept with the plan", await ev(`window.__argus.scenarios.lib.filter(s => s.source === "ai").every(s => s.tr?.ko?.title.startsWith("번역: "))`));
  check("step 4 names every plan in Korean, the changed ones too", await ev(`[...document.querySelectorAll("#sim-pick .sim-opt span")].every(s => /[가-힣]/.test(s.textContent)) && [...document.querySelectorAll("#sim-pick .sim-opt span")].some(s => s.textContent.includes(" · "))`), await ev(`document.getElementById("sim-pick").textContent`));
  check("scenario status line follows the language switch", /[가-힣]/.test(await ev(`document.getElementById("sc-status").textContent`)), await ev(`document.getElementById("sc-status").textContent`));
  await shot("flow-3-scenarios-ko.png");
  await ev(`(document.getElementById("sim-tuning").querySelector("[data-apply]") ?? document.createElement("i")).click(); true`); // a change made in Korean …
  await ev(`document.getElementById("lang").click(); true`);
  const hangul = `[...document.querySelectorAll("#sim-pick .sim-opt span, .sc-card h3, .sc-card p, .sc-card li, .sim-card")].map(e => e.textContent).filter(x => /[가-힣]/.test(x))`;
  check("back in English: no Korean left on the plans, also of a change made in Korean", (await ev(`${hangul}.length`)) === 0, (await ev(hangul)).join(" | "));

  // ---- Settings dialog with an environment key
  await ev(`document.getElementById("settings-open").click(); true`);
  check("settings dialog opens", await ev(`document.getElementById("settings-dialog").open`));
  check("env key reported, not shown", !!(await until(`document.getElementById("set-source").textContent.includes("ANTHROPIC_API_KEY")`)) && !(await ev(`document.getElementById("settings-dialog").textContent.includes("test-key")`)));
  check("3 models offered, Opus selected", (await ev(`[...document.querySelectorAll("#set-model option")].map(o => o.value).join()`)) === "claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5" && (await ev(`document.getElementById("set-model").value`)) === "claude-opus-5-5");
  await ev(`document.getElementById("set-test").click(); true`);
  check("connection test passes", !!(await until(`document.getElementById("set-result").textContent.includes("Connected")`)));
  check("session spend is shown", /This session: \$0\.\d+ · \d+ AI calls/.test(await ev(`document.getElementById("set-spend").textContent`)), await ev(`document.getElementById("set-spend").textContent`));
  await ev(`document.getElementById("set-deep").click(); true`);
  check("full test makes a real (mock) structured call", !!(await until(`document.getElementById("set-result").textContent.includes("Full test passed")`)), await ev(`document.getElementById("set-result").textContent`));
  // Budget below what was already spent: the next AI question is blocked with a way to fix it.
  await ev(`document.getElementById("set-budget").value = "0.01"; document.getElementById("set-form").requestSubmit(); true`);
  await until(`document.getElementById("set-spend").textContent.includes("/ $0.010")`);
  await ev(`document.getElementById("set-close").click(); window.__argus.setAssistOpen(true); window.__argus.switchTab("macro"); true`);
  await ev(`document.querySelector('#assist-quick [data-q="game_plan"]').click(); true`);
  await until(`!window.__argus.assist.conv.macro.busy && document.querySelectorAll("#assist-msgs-macro .msg.ai.error").length > 0`);
  check("over budget: the question is refused with a Settings shortcut", await ev(`(() => { const m = [...document.querySelectorAll("#assist-msgs-macro .msg.ai")].at(-1); return m.textContent.includes("budget") && !!m.querySelector("[data-open-settings]"); })()`));
  await ev(`[...document.querySelectorAll("#assist-msgs-macro [data-open-settings]")].at(-1).click(); true`);
  await until(`document.getElementById("settings-dialog").open`);
  await ev(`document.getElementById("set-reset").click(); true`);
  await until(`document.getElementById("set-spend").textContent.startsWith("This session: $0.000 · 0")`);
  await ev(`document.getElementById("set-budget").value = ""; document.getElementById("set-form").requestSubmit(); true`);
  await until(`!document.getElementById("set-spend").textContent.includes("/")`);
  await ev(`document.getElementById("set-close").click(); true`);
  // Waiting feedback: elapsed time + reasoning summary, then the answer with its cost.
  await ev(`document.querySelector('#assist-quick [data-q="game_plan"]').click(); true`);
  await until(`!window.__argus.assist.conv.macro.busy`);
  const answerMeta = await browser.call(() => {
    const m = [...document.querySelectorAll("#assist-msgs-macro .msg.ai")].at(-1);
    const d = m.querySelector("details.think");
    return { thinkShown: !d.hidden, think: d.textContent, meta: m.querySelector(".meta").textContent.trim() };
  });
  check("answer shows reasoning summary, cost and elapsed time", answerMeta.thinkShown && answerMeta.think.includes("Checking sample sizes") && /≈ \$0\.\d+ \(session \$/.test(answerMeta.meta) && /\d+ s$/.test(answerMeta.meta), JSON.stringify(answerMeta).slice(0, 200));
  await ev(`window.__argus.setAssistOpen(false); document.getElementById("settings-open").click(); true`);
  await shot("flow-settings-env.png");
  await ev(`document.getElementById("set-close").click(); true`);

  // ---- Settings on a server with no key: enter one from the UI
  await send("Page.navigate", { url: `http://127.0.0.1:${NOKEY_PORT}/` });
  await until(`document.body.dataset.ready === "1"`, 30000);
  check("no-key: settings badge warns", !!(await until(`document.getElementById("settings-open").dataset.state === "nokey"`)));
  await ev(`window.__argus.setAssistOpen(true); true`);
  check("no-key: AI panel offers a Settings shortcut", !!(await until(`!!document.querySelector("#assist-status button")`)));
  await ev(`document.querySelector("#assist-status button").click(); true`);
  check("shortcut opens Settings with the key field focused", !!(await until(`document.getElementById("settings-dialog").open && document.activeElement === document.getElementById("set-key")`)));
  await shot("flow-settings-nokey.png");
  await ev(`document.getElementById("set-key").value = "bad-key-0123456789abcdef"; document.getElementById("set-form").requestSubmit(); true`);
  check("a rejected key is explained", !!(await until(`document.getElementById("set-result").className.includes("err") && document.getElementById("set-result").textContent.includes("rejected")`)));
  check("key field cleared after saving", (await ev(`document.getElementById("set-key").value`)) === "");
  await ev(`document.getElementById("set-key").value = "sk-ant-e2e-0123456789-wxyz"; document.getElementById("set-model").value = "claude-sonnet-5-5"; document.getElementById("set-remember").checked = true; document.getElementById("set-form").requestSubmit(); true`);
  check("a good key connects", !!(await until(`document.getElementById("set-result").textContent.includes("Connected")`)));
  check("source shows the masked key only", await ev(`document.getElementById("set-source").textContent.includes("sk-ant-…wxyz") && !document.body.innerHTML.includes("0123456789-wxyz")`));
  check("remembered key saved to the local file", existsSync(LOCAL_B));
  check("badge turns green and AI panel becomes ready", !!(await until(`document.getElementById("settings-open").dataset.state === "ok" && document.getElementById("assist-status").textContent.includes("claude-sonnet-5-5")`)));
  await shot("flow-settings-saved.png");
  // The assist call now goes out with that key and model.
  await ev(`document.getElementById("set-close").click(); document.querySelector('#assist-quick [data-q]').click(); true`);
  await until(`document.querySelectorAll("#assist-msgs-macro .msg.ai").length >= 1 && !window.__argus.assist.conv.macro.busy`, 20000);
  const r = mock.requests.at(-1);
  check("AI question uses the UI key and model", r.body.model === "claude-sonnet-5-5" && (r.headers["x-api-key"] === "sk-ant-e2e-0123456789-wxyz" || r.headers.authorization === "Bearer sk-ant-e2e-0123456789-wxyz"));
  // Remove it again.
  await ev(`document.getElementById("settings-open").click(); true`);
  await until(`!document.getElementById("set-remove").hidden`);
  await ev(`document.getElementById("set-remove").click(); true`);
  check("remove key: back to no key, file deleted", !!(await until(`document.getElementById("settings-open").dataset.state === "nokey"`)) && !existsSync(LOCAL_B));
  check("no uncaught errors in the page", consoleErrors.length === 0, consoleErrors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.kill();
  nokey.kill();
  mock.server.close();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall flow e2e checks passed");
process.exit(C.failures ? 1 : 0);
