// What goes wrong in real use: changed inputs under old results, quick clicks, blocked or damaged storage, slow loads, the Back button.
//   node tests/web/robust_e2e.mjs
import { checker, launchEdge, sleep, startServer } from "./cdp.mjs";

const PORT = 18796, CDP_PORT = 9342;
const C = checker();
const check = C.check;
const app = await startServer(PORT);
const URL0 = `http://127.0.0.1:${PORT}/`;
let browser;

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-robust" });
  const { send, ev, call, until, open } = browser;
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  let accept = true;
  browser.on((m) => { if (m.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept }); });
  const click = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}).click(), true)`);
  const tab = (name) => ev(`(window.__argus.switchTab("${name}"), true)`);
  const choose = (id, value) => call((id, value) => { const e = document.getElementById(id); e.value = value; e.dispatchEvent(new Event("change", { bubbles: true })); return true; }, id, value);
  const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`);
  const visible = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})?.getClientRects().length`);
  const step = () => ev(`window.__argus.S.draft.step`);
  const demo = async () => {
    await click("#intro-open");
    await click("#intro-demo");
    return until(`document.getElementById("intro-demo").hidden && window.__argus.S.draft.complete`, 30000);
  };
  /** A script that runs before the page's own; removed again by the returned function. */
  const before = async (source) => {
    const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", { source });
    return () => send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  };
  check("app boots", !!(await open(URL0)));

  // ---- results belong to what they were made from
  await demo();
  await tab("simulate");
  const shown = () => ev(`document.getElementById("sim-results").hidden ? "" : [...document.querySelectorAll(".sim-card .big")].map(e => e.textContent).join(" ")`);
  const first = await shown();
  check("simulation is shown after the demo", first.split(" ").length === 4, first);
  await choose("g-them", "Stormbreak");
  check("another opponent: the old results are not shown as theirs", (await shown()) === "" && /out of date/.test(await text("#sim-empty")));
  check("... nor in the report or to the AI", await ev(`(() => { try { window.__argus.assistContext("simulate"); return false } catch { return true } })()`));
  await choose("g-them", "Red Lynx");
  check("back to the first opponent: the results hold again", (await shown()) === first);
  await tab("draft");
  await click("#d-undo");
  await tab("simulate");
  check("a changed draft: out of date", (await shown()) === "");
  await click("#sim-empty [data-fill=again]");
  const again = await shown();
  check("one click simulates again", again.split(" ").length === 4 && again !== first, again);
  await tab("scenarios");
  await click(".sc-card [data-act=edit]");
  await ev(`(() => { const s = document.querySelector('.sc-card select[data-field="tempo"]'); s.value = "scaling"; s.dispatchEvent(new Event("change", { bubbles: true })); return true })()`);
  await tab("simulate");
  check("an edited plan: out of date", (await shown()) === "");
  await click("#sim-empty [data-fill=again]");
  for (const [typed, used] of [["-7", "7"], ["1.5", "1"], ["0", "0"], ["", "2026"], ["1e400", "2026"]]) {
    await ev(`(document.getElementById("sim-seed").value = "${typed}", document.getElementById("sim-run").click(), true)`);
    check(`seed “${typed}” is used as ${used}`, (await ev(`document.getElementById("sim-seed").value`)) === used && (await ev(`window.__argus.scenarios.simOut.seed`)) === Number(used) && !(await visible("#error")));
  }
  const english = await text(".sim-card .name");
  await click("#lang");
  const names = await ev(`[...document.querySelectorAll(".sim-card .name")].map(e => e.textContent)`);
  check("result names follow the language", /[가-힣]/.test(names[1]) && /[가-힣]/.test(names[2]), `${english} -> ${names.join(", ")}`);
  await click("#lang");

  // ---- draft: order, surprises, automatic opponent
  await tab("draft");
  await click("#d-new");
  await choose("d-first", "them");
  check("first pick to the opponent counts at once in an untouched series", await ev(`window.__argus.S.draft.first === "red" && window.__argus.S.draft.current.us === false && window.__argus.S.draft.steps[6].side === "red"`));
  for (let i = 0; i < 6; i++) await click("#d-skip");
  const pick = (name) => ev(`(window.__argus.A.champions && (() => { const c = JSON.parse(window.__argus.A.champions()).champions.find(c => c.name === "${name}"); document.querySelector('#d-pool .champ[data-id="' + c.id + '"]').click(); return true })())`);
  for (const name of ["Annie", "Ornn", "Vi", "Aphelios", "Jinx"]) await pick(name);
  check("a surprising pick is accepted", (await step()) === 11, await text("#error"));
  await pick("Nautilus");
  check("... and named as unusual, with a role for everybody", await ev(`(() => { const c = window.__argus.S.draft.comps.red; return c.roles.length === 3 && new Set(c.roles.map(r => r[0])).size === 3 })()`));
  await send("Page.reload");
  await until(`document.body.dataset.ready === "1"`, 30000);
  check("order and picks survive a reload", (await step()) === 12 && (await ev(`window.__argus.S.draft.first`)) === "red" && (await ev(`document.getElementById("d-first").value`)) === "them");
  await tab("draft");
  await click("#d-new");
  await choose("d-first", "us");
  await click("#d-auto");
  await click("#d-apply-top");
  await until(`window.__argus.S.draft.step === 2`);
  check("automatic opponent: answers our move", (await step()) === 2);
  await click("#d-undo");
  await sleep(700);
  check("Undo goes back to our own decision and stays there", (await step()) === 0);
  await click("#d-apply-top");
  await click("#d-undo");
  await sleep(700);
  check("Undo before the opponent has moved: nobody moves for us", (await step()) === 0);
  await click("#d-apply-top");
  await click("#d-link");
  await click("#d-link");
  await sleep(1200);
  check("changing a setting during their turn does not add moves", (await step()) === 2);
  await click("#d-auto");

  // ---- keyboard
  await ev(`(document.querySelector("#d-pool .champ:not(.off)").focus(), window.__id = document.activeElement.dataset.id, document.activeElement.click(), true)`);
  check("focus stays on the champion that was taken", await ev(`document.activeElement.dataset.id === window.__id && document.activeElement.getAttribute("aria-disabled") === "true"`));
  await ev(`(document.querySelector('#d-roles [data-role="mid"]').focus(), document.activeElement.click(), true)`);
  check("focus stays on the role filter, which says that it is on", await ev(`document.activeElement.dataset.role === "mid" && document.activeElement.getAttribute("aria-pressed") === "true"`));
  await tab("scenarios");
  await ev(`(document.querySelector(".sc-card [data-act=edit]").focus(), document.activeElement.click(), true)`);
  check("focus stays on the plan's button", await ev(`document.activeElement.dataset.act === "edit" && !!document.activeElement.closest(".sc-card")`));
  check("the draft's turn is announced", (await ev(`document.getElementById("d-turn").getAttribute("role")`)) === "status");

  // ---- Back button
  await tab("macro");
  await tab("draft");
  await ev(`(history.back(), true)`);
  check("Back shows the step before", !!(await until(`document.getElementById("tab-macro").classList.contains("on")`)));

  // ---- AI plans that arrive after the coach moved on
  await ev(`(() => {
    const plan = window.__argus.scenarios.lib[0].plan, real = window.fetch;
    const one = { title: "For the first one", summary: "s", plan, phases: [], win_conditions: [], risks: [], opponent_response: "", evidence: [] };
    window.fetch = (u, o) => String(u).includes("/api/scenarios") ? new Promise((r) => { window.__answer = () => { window.fetch = real; r(new Response("event: scenario\\ndata: " + JSON.stringify({ index: 0, scenario: one }) + "\\n\\nevent: done\\ndata: " + JSON.stringify({ scenarios: [one], model: "m", usage: {} }) + "\\n\\n", { headers: { "content-type": "text/event-stream" } })); }; }) : real(u, o);
    return true })()`);
  await tab("scenarios");
  await click("#sc-ai");
  await choose("g-them", "Stormbreak");
  await ev(`(window.__answer(), true)`);
  await until(`window.__argus.scenarios.lib[0].title === "For the first one"`);
  check("AI plans stay with the opponent they were asked for", await ev(`window.__argus.scenarios.lib[0].matchup.them === "Red Lynx" && !window.__argus.scenarios.lib[0].selected && /vs Red Lynx/.test(document.querySelector(".sc-card").textContent)`));
  await choose("g-them", "Red Lynx");

  // ---- storage
  await ev(`(() => { const l = JSON.parse(localStorage.getItem("argus.scenarios.v1")); localStorage.setItem("argus.scenarios.v1", JSON.stringify([{ ...l[0], id: "bad1", win_conditions: "no list" }, { ...l[0], id: "bad2", phases: [{ window: "x", goal: "y" }] }, { id: "bad3", plan: {} }, null, ...l])); window.__n = l.length; sessionStorage.setItem("n", l.length); return true })()`);
  await send("Page.reload");
  check("damaged plans are skipped, the others stay", !!(await until(`document.body.dataset.ready === "1"`, 30000)) && (await ev(`window.__argus.scenarios.lib.length === Number(sessionStorage.getItem("n"))`)));
  let undo = await before(`Object.defineProperty(window, "localStorage", { get() { throw new DOMException("denied", "SecurityError") } }); Object.defineProperty(window, "indexedDB", { get() { return undefined } });`);
  check("storage denied: the app starts", !!(await open(URL0)) && !(await visible("#error")), await text("#error"));
  check("storage denied: the demo runs through", !!(await demo()) && (await ev(`window.__argus.scenarios.lib.length`)) === 3);
  await choose("g-them", "Stormbreak");
  check("storage denied: every step follows the matchup", await ev(`window.__argus.S.team === "Stormbreak" && window.__argus.S.draft.them_team === "Stormbreak"`));
  // Without storage the page starts in the browser's language, which Edge widens after Korean pages: the switch is what counts.
  const was = await ev(`document.documentElement.lang`);
  await click("#lang");
  const hint = await text("#tab-hint");
  check("storage denied: the language can be changed", (await ev(`document.documentElement.lang`)) !== was && /[가-힣]/.test(hint) === (was === "en"), `${was} -> ${hint}`);
  await undo();
  undo = await before(`Storage.prototype.setItem = function () { throw new DOMException("full", "QuotaExceededError") };`);
  check("storage full: the app starts and works", !!(await open(URL0)) && !!(await demo()) && !(await visible("#error")), await text("#error"));
  await choose("g-them", "Stormbreak");
  check("storage full: every step follows the matchup", await ev(`window.__argus.S.team === "Stormbreak" && window.__argus.S.draft.them_team === "Stormbreak"`));
  await undo();

  // ---- slow first samples
  undo = await before(`if (location.protocol !== "about:") { localStorage.clear(); localStorage.setItem("argus.lang", "en"); const real = window.fetch; window.fetch = (u, o) => String(u).startsWith("samples/ARGUS") || /samples\\/.*G\\d/.test(String(u)) ? new Promise((r) => (window.__go ??= []).push(() => r(real(u, o)))) : real(u, o); }`);
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: URL0 });
  await until(`(window.__go?.length ?? 0) >= 8`);
  await call(async () => {
    const man = await (await fetch("samples/manifest.json")).json();
    const req = new XMLHttpRequest();
    req.open("GET", `samples/${man.files[0]}`, false);
    req.send();
    const dt = new DataTransfer();
    dt.items.add(new File([req.responseText], "mine.json", { type: "application/json" }));
    const i = document.getElementById("m-files");
    i.files = dt.files;
    i.dispatchEvent(new Event("change"));
    return true;
  });
  await until(`document.getElementById("data-label").textContent.startsWith("1 ")`);
  await ev(`(window.__go.forEach(f => f()), true)`);
  await until(`document.body.dataset.ready === "1"`, 30000);
  check("matches loaded before the samples arrive are kept", /^1 match/.test(await text("#data-label")), await text("#data-label"));
  await undo();
  check("no console errors", browser.consoleErrors.length === 0, browser.consoleErrors.join(" | ").slice(0, 400));
} catch (e) {
  check("test ran to the end", false, e.stack);
} finally {
  browser?.close();
  app.kill();
}
console.log(C.failures ? `${C.failures} FAILED` : "ALL PASSED");
process.exit(C.failures ? 1 : 0);
