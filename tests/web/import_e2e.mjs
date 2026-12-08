// Adding professional matches from the data menu in headless Edge, on made-up data in GRID's format; no licensed data is involved.
//   node tests/web/import_e2e.mjs            (needs cargo for the made-up data)
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, checker, launchEdge, sleep, startServer } from "./cdp.mjs";

const APP_PORT = 18776, CDP_PORT = 9342;
const C = checker();
const check = C.check;
const HOME = path.join(os.tmpdir(), `argus-import-e2e-${process.pid}`);
mkdirSync(path.join(HOME, ".git"), { recursive: true }); // a home folder under version control is no project
const DATA = path.join(HOME, "Downloads/stl-hackathon-2026-grid-starter-main");
const LIB = path.join(HOME, ".argus-lol/library");
let app, browser;

try {
  app = await startServer(APP_PORT, { HOME, USERPROFILE: HOME, OneDrive: "", STL_DATA_DIR: "", ARGUS_LIBRARY: LIB });
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-import" });
  const { ev, until, shot } = browser;
  const text = (id) => ev(`document.getElementById("${id}").textContent`);
  const shown = (id) => ev(`document.getElementById("${id}").getClientRects().length > 0`);
  await browser.open(`http://127.0.0.1:${APP_PORT}/`);
  await until(`!document.getElementById("imp").hidden`);
  await ev(`(document.querySelector("#data-menu summary").click(), true)`);
  await sleep(200);
  check("without a library the data menu explains how to get one", (await shown("imp-source")) && !(await shown("lib")) && /Add professional matches/.test(await text("imp-title")) && /^https:\/\/github\.com\/cloud9esports\//.test(await ev(`document.getElementById("imp-source").href`)));
  const found = () => ev(`[...document.querySelectorAll("#imp-found [data-dir]")].map((b) => b.dataset.dir)`);

  const type = (dir) => ev(`(() => { document.getElementById("imp-dir").value = ${JSON.stringify(dir)}; document.getElementById("imp-start").click(); return true; })()`);
  await type(path.join(HOME, "nowhere"));
  check("a wrong folder is explained", !!(await until(`/folders “lol” and “meta”/.test(document.getElementById("imp-status").textContent)`)), await text("imp-status"));

  // ---- the data arrives while the page is open
  execFileSync("cargo", ["run", "--quiet", "-p", "argus-grid", "--example", "made_up_data", "--", DATA, "40"], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  await ev(`(document.querySelector("#data-menu summary").click(), true)`);
  await ev(`(document.querySelector("#data-menu summary").click(), true)`);
  check("opening the menu again finds it", !!(await until(`document.querySelectorAll("#imp-found [data-dir]").length > 0`)) && (await found()).includes(DATA) && (await text("imp-status")) === "", (await found()).join());
  await shot("import-found.png");
  const click = (dir) => ev(`([...document.querySelectorAll("#imp-found [data-dir]")].find((b) => b.dataset.dir === ${JSON.stringify(dir)}).click(), true)`);
  await click(DATA);
  check("progress is shown and can be cancelled", !!(await until(`!document.getElementById("imp-stop").hidden && !document.getElementById("imp-bar").hidden && document.getElementById("imp-start").disabled`, 3000)));
  check("the import ends and says what it read", !!(await until(`/80 games of 2 teams/.test(document.getElementById("imp-result").textContent)`, 30000)), await text("imp-status"));
  check("the library appears without a reload", !!(await until(`!document.getElementById("lib").hidden && document.getElementById("lib-us").options.length === 2`)) && (await shown("lib-load")));
  check("the import folds away, its result stays and the choice of teams is next", !!(await until(`!document.getElementById("imp").open && document.activeElement.id === "lib-us"`)) && (await shown("imp-result")));
  check("... and the draft gets its statistics", !!(await until(`!document.getElementById("d-meta-label").hidden`)));
  await shot("import-done.png");
  await ev(`(document.getElementById("lib-load").click(), true)`);
  check("its games can be loaded", !!(await until(`__argus.S.grid && JSON.parse(__argus.A.matches()).length > 5`)) && /^Made-up /.test(await ev(`document.getElementById("g-us").value`)));
  check("... and the result of the import is gone", !(await shown("imp-result")));

  // ---- the whole menu can be reached on small screens, also with everything open
  for (const [width, height] of [[1366, 768], [1101, 620], [1024, 600], [768, 620], [761, 560]]) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await ev(`(document.getElementById("data-menu").open = document.getElementById("imp").open = true)`);
    await until(`document.querySelectorAll("#imp-found [data-dir]").length > 0`);
    const at = JSON.parse(await ev(`(() => {
      const menu = document.querySelector("#data-menu .menu-body"), box = menu.getBoundingClientRect();
      menu.scrollTop = 1e6;
      const last = document.getElementById("m-reset").getBoundingClientRect();
      const hit = document.elementFromPoint(last.left + last.width / 2, last.top + last.height / 2);
      return JSON.stringify({ left: box.left, bottom: box.bottom, content: menu.scrollHeight, hit: hit?.id ?? "" });
    })()`));
    check(`the menu fits into ${width} x ${height}`, at.left >= 0 && at.bottom <= height && at.hit === "m-reset", JSON.stringify(at));
    if (width === 1366) await shot("import-laptop.png");
  }
  await browser.send("Emulation.clearDeviceMetricsOverride");

  // ---- later visits, the other language, a phone
  await browser.open(`http://127.0.0.1:${APP_PORT}/`);
  await until(`!document.getElementById("imp").hidden`);
  check("with a library the import steps back", !(await ev(`document.getElementById("imp").open`)) && /Update.*80/.test(await text("imp-title")) && (await text("imp-status")) === "", await text("imp-title"));
  await ev(`(document.getElementById("lang").click(), true)`);
  check("Korean", /프로 경기 다시 가져오기/.test(await text("imp-title")));
  await browser.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await ev(`(document.getElementById("data-menu").open = document.getElementById("imp").open = true)`);
  await until(`document.querySelectorAll("#imp-found [data-dir]").length > 0`);
  check("fits on a phone", (await ev(`[...document.querySelectorAll("#imp *")].every((e) => e.getBoundingClientRect().right <= innerWidth + 1) && document.documentElement.scrollWidth <= innerWidth`)));
  await shot("import-phone.png");
  app.kill();
  await sleep(300);
  await ev(`(document.getElementById("imp-dir").value = "x", document.getElementById("imp-start").click(), true)`);
  check("a closed ARGUS is said, not swallowed", !!(await until(`/ARGUS 창이 열려 있나요/.test(document.getElementById("imp-status").textContent)`, 8000)), await text("imp-status"));
  check("no console errors", !browser.consoleErrors.length, browser.consoleErrors[0]);
} catch (e) {
  check("ran to the end", false, e.stack);
} finally {
  browser?.close();
  app?.kill();
  await sleep(300);
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5 });
}
console.log(C.failures ? `${C.failures} FAILED` : "ALL PASSED");
process.exit(C.failures ? 1 : 0);
