// The coach's work survives a reload, and can be handed to the team: stored matches and draft, the way
// back to the samples, storage that fails, and the report. Headless Edge, no API, no network.
//   node tests/web/session_e2e.mjs
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, checker, launchEdge, sleep, startServer } from "./cdp.mjs";

const APP_PORT = 18773, CDP_PORT = 9338;
const URL_ = `http://127.0.0.1:${APP_PORT}/`;
const DIR = path.join(ROOT, "target/session-e2e");
const C = checker();
const check = C.check;
mkdirSync(DIR, { recursive: true });
const samples = path.join(ROOT, "web/samples");
const manifest = JSON.parse(readFileSync(path.join(samples, "manifest.json"), "utf8"));
copyFileSync(path.join(samples, manifest.files[0]), path.join(DIR, "a.json"));
copyFileSync(path.join(samples, manifest.files[1]), path.join(DIR, "b.json"));
// A file whose names try to become markup in the report.
const evil = JSON.parse(readFileSync(path.join(samples, manifest.riot_sample), "utf8"));
evil.teamNames = { 100: `<img src=x onerror="parent.__hacked=1">`, 200: "Red Lynx" };
writeFileSync(path.join(DIR, "evil.json"), JSON.stringify(evil));

const app = await startServer(APP_PORT);
let browser;
const state = () => browser.call(() => {
  const { S, A } = window.__argus;
  const v = (id) => document.getElementById(id);
  return { matches: JSON.parse(A.matches()).map((m) => m.match_id).sort().join(), synthetic: S.synthetic, series: A.series_save(), step: S.draft.step, game: S.draft.game, locks: S.draft.lock_info.length, controls: [v("d-mode").value, v("d-bo").value, v("d-side").value, v("d-link").checked].join(), link: S.draft.link, error: v("error").hidden, unsaved: !v("m-unsaved").hidden };
});
async function reload(hash = "") {
  await browser.send("Page.navigate", { url: "about:blank" }); // a changed #hash alone would not reload
  await browser.open(URL_ + hash);
  return state();
}
async function upload(...files) {
  const { root } = await browser.send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#m-files" });
  await browser.send("DOM.setFileInputFiles", { nodeId, files: files.map((f) => path.join(DIR, f)) });
  await sleep(900);
}

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-session" });
  const { ev, call, until, shot } = browser;
  check("app boots", !!(await browser.open(URL_)));

  // ---- matches and draft
  await upload("a.json", "b.json");
  await call(() => {
    const v = (id) => document.getElementById(id);
    v("d-mode").value = "soft";
    v("d-bo").value = "5";
    v("d-side").value = "red";
    v("d-new").click();
    for (let k = 0; k < 20; k++) v("d-apply-top").click();
    v("d-next-side").value = "red";
    v("d-next").click();
    v("d-skip").click();
    for (let k = 0; k < 4; k++) v("d-apply-top").click();
    v("d-link").click();
  });
  const before = await state();
  check("setup: two real files, game 2, five moves, scouting link off", !before.synthetic && before.matches.split(",").length === 2 && before.game === 2 && before.step === 5 && before.link === false, JSON.stringify(before).slice(0, 200));
  const after = await reload();
  check("reload keeps the loaded matches", after.matches === before.matches && !after.synthetic);
  check("reload keeps the series: finished game, locks, current draft", after.series === before.series && after.locks === 10 && after.step === 5);
  check("reload keeps the series settings", after.controls === before.controls && after.controls === "soft,5,red,false" && after.link === false, after.controls);
  await ev(`document.getElementById("d-undo").click(); true`);
  check("undo works after a reload and is stored, too", (await state()).step === 4 && (await reload()).step === 4);

  // ---- the demo link must not eat the stored draft
  const demo = await reload("#draft&auto=12");
  check("demo link plays 12 steps from an empty draft", demo.step === 12 && demo.game === 1);
  check("demo link leaves the stored draft alone", (await reload()).step === 4);

  // ---- back to the samples
  await call(() => { window.confirm = () => false; document.getElementById("m-reset").click(); });
  await sleep(300);
  check("declining the question keeps the files", (await state()).matches === before.matches);
  await call(() => { window.confirm = (q) => { window.__asked = q; return true; }; document.getElementById("m-reset").click(); });
  await until(`window.__argus.S.synthetic`);
  await sleep(300);
  check("the question names the number of matches", /\b2\b/.test(await ev(`window.__asked`)));
  check("samples stay after a reload", (await reload()).synthetic === true);

  // ---- nothing is thrown away without a question
  const answer = (yes, id) => call((yes, id) => { window.__q = []; window.confirm = (q) => (window.__q.push(q), yes); document.getElementById(id).click(); return window.__q.length; }, yes, id);
  const game2 = await state();
  for (const id of ["d-new", "d-reset"]) check(`${id}: declining keeps the draft`, (await answer(false, id)) === 1 && (await state()).series === game2.series);
  check("resetting the game keeps the finished one", (await answer(true, "d-reset")) === 1 && (await state()).step === 0 && (await state()).game === 2);
  check("an empty game is reset without a question", (await answer(false, "d-reset")) === 0);
  check("a new series still asks for the finished game", (await answer(false, "d-new")) === 1 && (await state()).game === 2);
  check("accepting starts a new series", (await answer(true, "d-new")) === 1 && (await state()).game === 1);
  check("an empty series is replaced without a question", (await answer(false, "d-new")) === 0);

  // ---- a draft made with the professional roles opens without them
  const pro = { mode: "off", best_of: 1, us_side: "blue", games: [], moves: [null, null, null, null, null, null, "Brand", "Ornn", "Vi", "Syndra", "Alistar"] };
  await ev(`localStorage.setItem("argus.series.v1", ${JSON.stringify(JSON.stringify({ series: JSON.stringify(pro), link: true }))}); true`);
  const restored = await reload();
  check("a draft survives a role table that does not allow it", restored.step === 11 && restored.error, String(restored.step));

  // ---- keyboard
  const key = await call(() => {
    window.confirm = () => true;
    document.getElementById("d-new").click();
    window.__argus.switchTab("draft"); // only what is shown can have the focus
    const list = document.getElementById("d-recs");
    const first = list.querySelector("li");
    first.focus();
    const focused = document.activeElement === first;
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const one = window.__argus.S.draft.step, again = document.activeElement === list.querySelector("li");
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    return { focused, one, again, two: window.__argus.S.draft.step, alert: document.getElementById("error").getAttribute("role") };
  });
  check("recommendations work with the keyboard, and the focus stays in the list", key.focused && key.one === 1 && key.again && key.two === 2 && key.alert === "alert", JSON.stringify(key));

  // ---- a team does not play itself
  const self = await call(() => {
    const us = document.getElementById("g-us"), them = document.getElementById("g-them");
    const before = [us.value, them.value];
    them.value = us.value;
    them.dispatchEvent(new Event("change"));
    return { before, after: [us.value, them.value] };
  });
  check("choosing our own team as opponent swaps the two", self.before[0] && self.before[0] !== self.before[1] && self.after.join() === [self.before[1], self.before[0]].join(), JSON.stringify(self));

  // ---- from the scouting report to the draft
  const go = await call(() => {
    window.__argus.switchTab("macro");
    const link = document.getElementById("d-link");
    link.checked = false;
    document.getElementById("m-to-draft").click();
    return { tab: document.querySelector(".tab.on").id, link: link.checked, on: window.__argus.S.draft.link };
  });
  check("the scouting step leads to the draft and switches the link on", go.tab === "tab-draft" && go.link, JSON.stringify(go));

  // ---- the widest search does not freeze the page
  const wide = await call(() => {
    for (const [id, v] of [["d-depth", 8], ["d-beam", 16], ["d-width", 30]]) document.getElementById(id).value = v;
    const t0 = performance.now();
    document.getElementById("d-depth").dispatchEvent(new Event("change", { bubbles: true }));
    document.getElementById("d-apply-top").click();
    const ms = performance.now() - t0, text = document.getElementById("d-stats").textContent;
    for (const [id, v] of [["d-depth", 4], ["d-beam", 6], ["d-width", 10]]) document.getElementById(id).value = v;
    return { ms, text };
  });
  check("the widest search settings answer in time and say how deep they went", wide.ms < 8000 && /depth \d of 8/.test(wide.text), JSON.stringify(wide));

  // ---- damaged or missing storage
  await ev(`localStorage.setItem("argus.series.v1", JSON.stringify({ series: '{"mode":"hard","best_of":3,"us_side":"blue","games":[],"moves":["Nobody"]}', link: true })); true`);
  const damaged = await reload();
  check("a damaged stored draft starts a new one without an error", damaged.step === 0 && damaged.error);
  check("the unreadable draft is kept aside", (await ev(`localStorage.getItem("argus.series.unreadable") ?? ""`)).includes("Nobody"));
  await ev(`IDBFactory.prototype.open = () => { throw new Error("storage disabled"); }; true`);
  await upload("a.json");
  const noStore = await state();
  check("without storage the files still load, and the menu says they are not saved", noStore.matches.split(",").length === 1 && !noStore.synthetic && noStore.unsaved && noStore.error);

  // ---- report
  await reload();
  await upload("a.json", "b.json");
  await call(() => {
    for (let k = 0; k < 20; k++) document.getElementById("d-apply-top").click();
    window.__argus.scenarios.generateFromData();
    document.getElementById("sc-simulate").click();
    window.__argus.switchTab("macro");
    document.querySelector('#m-layer [data-value="wards"]').click();
  });
  const map = () => ev(`document.getElementById("map").toDataURL()`);
  const shownBefore = await map();
  await ev(`document.getElementById("report-open").click(); true`);
  check("report opens", !!(await until(`document.getElementById("report-dialog").open && !!document.getElementById("report-frame").contentDocument?.querySelector("h1")`)));
  await sleep(300);
  const r = await call(() => {
    const d = document.getElementById("report-frame").contentDocument;
    const { S } = window.__argus;
    return {
      h1: d.querySelector("h1").textContent, h2: d.querySelectorAll("h2").length, imgs: [...d.images].map((i) => i.naturalWidth), text: d.body.textContent, plans: d.querySelectorAll(".plan").length, scripts: d.querySelectorAll("script").length, wide: d.documentElement.scrollWidth - d.documentElement.clientWidth,
      us: S.draft.us_team, them: S.draft.them_team, name: window.__argus.report.current.name, pick: JSON.parse(window.__argus.A.champions()).champions[S.draft.picked.blue[0]].name, external: /(?:src|href)="(?!data:)/.test(window.__argus.report.current.html),
    };
  });
  check("report names the matchup and has four sections", r.h1 === `${r.us} vs ${r.them}` && r.h2 === 4, r.h1);
  check("report has both maps, the picks, three plans and the simulation", r.imgs.length === 2 && r.imgs.every((w) => w === 720) && r.text.includes(r.pick) && r.plans === 3 && /95|–/.test(r.text) && r.text.includes("2000"), JSON.stringify({ ...r, text: r.text.length }));
  check("report stands on its own: no scripts, nothing loaded from elsewhere", r.scripts === 0 && !r.external);
  check("report fits its frame", r.wide <= 0, String(r.wide));
  check("the map on screen is unchanged", (await map()) === shownBefore);
  await shot("report.png");
  const dl = await call(() => new Promise((resolve) => {
    const click = HTMLAnchorElement.prototype.click;
    const create = URL.createObjectURL; // the page's policy does not let anybody fetch a blob: address
    let saved;
    URL.createObjectURL = (b) => { URL.createObjectURL = create; saved = b; return create.call(URL, b); };
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = click; saved.text().then((text) => resolve({ name: this.download, ok: text === window.__argus.report.current.html && text.startsWith("<!doctype html>") })); };
    document.getElementById("report-save").click();
  }));
  check("download hands over the same page under a telling name", dl.ok && /^argus-[\w-]+-vs-[\w-]+-\d{4}-\d\d-\d\d\.html$/.test(dl.name), dl.name);
  check("print prints the report, not the app", await call(() => { const w = document.getElementById("report-frame").contentWindow; let n = 0; w.print = () => n++; document.getElementById("report-print").click(); return n === 1; }));
  await ev(`document.getElementById("report-close").click(); document.getElementById("lang").click(); document.getElementById("report-open").click(); true`);
  await sleep(400);
  check("report follows the language", /게임 플랜/.test(await ev(`document.getElementById("report-frame").contentDocument.body.textContent`)));
  await ev(`document.getElementById("report-close").click(); document.getElementById("lang").click(); true`);

  // ---- hostile names, low-resolution data
  await call(() => { window.confirm = () => true; document.getElementById("m-reset").click(); });
  await until(`window.__argus.S.synthetic`);
  await sleep(300);
  await upload("evil.json");
  await call(() => { const s = document.getElementById("g-them"); s.value = [...s.options].find((o) => o.value.startsWith("<img")).value; s.dispatchEvent(new Event("change")); document.getElementById("report-open").click(); });
  await sleep(500);
  const x = await call(() => { const d = document.getElementById("report-frame").contentDocument; return { hacked: !!window.__hacked, imgs: d.images.length, shown: d.querySelector("h1").textContent.includes("<img"), low: d.body.textContent.includes("not visible in this data"), name: window.__argus.report.current.name }; });
  check("names from a file stay text in the report", !x.hacked && x.imgs === 2 && x.shown && !/[<>"=]/.test(x.name), JSON.stringify(x));
  check("60 s data: the report says what it cannot show", x.low);
  const y = await call(() => { const c = window.__argus.assistContext("macro").jungle; return { cards: [...document.querySelectorAll("#m-insights .card")].filter((e) => /not visible/.test(e.textContent)).length, ai: typeof c.first_ganks === "string" && typeof c.level1_invades === "string" && !("first_gank_counts" in c) && c.per_game.every((g) => g.first_gank === null && !("invaded" in g)) }; });
  check("60 s data: neither the cards nor the AI get made-up ganks and invades", y.cards === 2 && y.ai, JSON.stringify(y));
  check("no uncaught errors in the page", browser.consoleErrors.length === 0, browser.consoleErrors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.kill();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall session e2e checks passed");
process.exit(C.failures ? 1 : 0);
