// End-to-end check of "Load match JSON" in headless Edge: a file that cannot be read must never cost
// the coach the data that is already loaded. Needs no API and no network.
//   node tests/web/load_e2e.mjs
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, checker, launchEdge, startServer } from "./cdp.mjs";

const APP_PORT = 18770, CDP_PORT = 9336;
const DIR = path.join(ROOT, "target/load-e2e");
const C = checker();
const check = C.check;

mkdirSync(DIR, { recursive: true });
const samples = path.join(ROOT, "web/samples");
const names = JSON.parse(readFileSync(path.join(samples, "manifest.json"), "utf8")).files;
writeFileSync(path.join(DIR, "bad.json"), '{"hello": 1}');
writeFileSync(path.join(DIR, "broken.json"), "not json at all");
const players = Array.from({ length: 10 }, (_, i) => ({ participantId: i + 1, teamId: i < 5 ? 100 : 200, championName: "Ahri", teamPosition: "" }));
writeFileSync(path.join(DIR, "aram.json"), JSON.stringify({ match: { info: { mapId: 12, gameDuration: 1200, participants: players } }, timeline: { info: { frames: [{ timestamp: 0 }, { timestamp: 1200000 }] } } }));
copyFileSync(path.join(samples, names[0]), path.join(DIR, "good1.json"));
copyFileSync(path.join(samples, names[1]), path.join(DIR, "good2.json"));

const app = await startServer(APP_PORT);
let browser;
const state = () => browser.call(() => ({
  matches: JSON.parse(window.__argus.A.matches()).length,
  us: document.getElementById("g-us").value,
  them: document.getElementById("g-them").value,
  saved: localStorage.getItem("argus.us"),
  label: document.getElementById("data-label").textContent,
  synthetic: window.__argus.S.synthetic,
  error: document.getElementById("error").hidden ? "" : document.getElementById("error").textContent,
}));
async function upload(...files) {
  const { root } = await browser.send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#m-files" });
  await browser.send("DOM.setFileInputFiles", { nodeId, files: files.map((f) => path.join(DIR, f)) });
  await new Promise((r) => setTimeout(r, 800));
  return state();
}

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-load" });
  check("app boots", !!(await browser.open(`http://127.0.0.1:${APP_PORT}/`)));
  const start = await state();
  check("samples loaded", start.matches === names.length && start.synthetic, JSON.stringify(start));

  check("the introduction calls the samples samples", await browser.ev(`!document.getElementById("intro-data").hidden`));
  const bad = await upload("bad.json", "broken.json");
  check("unreadable files: samples, teams and label stay", bad.matches === start.matches && bad.us === start.us && bad.them === start.them && bad.saved === start.saved && bad.label === start.label && bad.synthetic, JSON.stringify(bad));
  check("every unreadable file is named in the error", bad.error.includes("bad.json") && bad.error.includes("broken.json"), bad.error);

  const aram = await upload("aram.json");
  check("a game on another map is refused with a reason", aram.matches === start.matches && aram.synthetic && /aram\.json: This game was not played on Summoner/.test(aram.error) && !/adapter/.test(aram.error), aram.error);

  const mixed = await upload("bad.json", "good1.json");
  check("a readable file replaces the samples, the unreadable one is reported", mixed.matches === 1 && !mixed.synthetic && mixed.us !== "" && mixed.error.includes("bad.json") && !mixed.error.includes("good1.json"), JSON.stringify(mixed));
  check("the introduction no longer speaks of samples", await browser.ev(`document.getElementById("intro-data").hidden`));

  const more = await upload("good2.json");
  check("later files are added and the old error is cleared", more.matches === 2 && more.error === "", JSON.stringify(more));

  const again = await upload("bad.json");
  check("an unreadable file keeps the loaded matches", again.matches === 2 && again.us === more.us && again.error.includes("bad.json"), JSON.stringify(again));
  check("no uncaught errors in the page", browser.consoleErrors.length === 0, browser.consoleErrors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.kill();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall load e2e checks passed");
process.exit(C.failures ? 1 : 0);
