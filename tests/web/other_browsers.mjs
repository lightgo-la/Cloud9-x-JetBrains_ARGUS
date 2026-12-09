// The main path in Firefox and WebKit (the engine of Safari). Not part of the CI: it needs Playwright and its browsers, which the project does not ship.
//   npm install --prefix <dir> playwright && npx --prefix <dir> playwright install firefox webkit
//   PLAYWRIGHT=<dir> node tests/web/other_browsers.mjs [firefox] [webkit]
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checker, ROOT, SHOTS, startServer } from "./cdp.mjs";

const PORT = 18799;
const URL0 = `http://127.0.0.1:${PORT}/`;
const playwright = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT ?? "."), "x.js"))("playwright");
const names = process.argv.slice(2).length ? process.argv.slice(2) : ["firefox", "webkit"];
const C = checker();
const app = await startServer(PORT);

for (const name of names) {
  const browser = await playwright[name].launch();
  const check = (what, ok, detail) => C.check(`${name} ${browser.version()}: ${what}`, ok, detail);
  try {
    // English first, whatever the computer prefers: the page follows the browser's language.
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, acceptDownloads: true, locale: "en-US" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && !/404|Failed to load resource/.test(m.text()) && errors.push(m.text()));
    page.on("dialog", (d) => d.accept());
    const ready = () => page.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 40000 });
    const text = (sel) => page.locator(sel).first().textContent();
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    /** Share of pixels that are not the darkest ground: is the canvas painted at all? */
    const painted = (id) => page.evaluate((id) => { const c = document.getElementById(id), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) n += d[i] + d[i + 1] + d[i + 2] > 120; return n / (d.length / 4); }, id);

    await page.goto(URL0);
    await ready();
    check("starts, with introduction and scouting", (await page.locator("#intro-demo").isVisible()) && /13\/16/.test(await text("#m-insights")));
    check("draws the map with walls and paths", (await painted("map")) > 0.05 && (await page.evaluate(() => JSON.parse(window.__argus.A.map()).walls.length)) === 58);
    await page.click("#intro-demo");
    await page.waitForFunction(() => document.getElementById("intro-demo").hidden, null, { timeout: 30000 });
    check("the demo gives the same draft and the same numbers as in Edge", (await page.evaluate(() => [window.__argus.S.draft.picked.blue.length, ...window.__argus.scenarios.simOut.results.map((r) => (r.result.win_rate * 100).toFixed(1))].join())) === "5,53.4,52.4,53.9", await page.evaluate(() => window.__argus.scenarios.simOut.results.map((r) => r.result.win_rate).join()));

    for (const step of ["draft", "scenarios", "simulate"]) {
      await page.click(`#step-${step}`);
      check(`${step}: shown, nothing sticks out`, (await page.locator(`#tab-${step}`).isVisible()) && (await fits()) <= 0, String(await fits()));
    }
    // ---- watching a game
    await page.evaluate(() => scrollTo(0, 0));
    check("Play is on the first screen", (await page.locator("#rp-play").boundingBox()).y + 30 < 768);
    await page.click("#rp-play");
    await page.waitForTimeout(1500);
    const time = await page.evaluate(() => window.__argus.replay.time);
    await page.click("#rp-play");
    check("a game plays and pauses", time > 10 && !(await page.evaluate(() => window.__argus.replay.playing)), `${time.toFixed(0)} s`);
    await page.locator("#rp-range").fill("361");
    check("the time line jumps", (await text("#rp-time")) === "6:01" && /^6:00 /.test(await text("#rp-now-0")) && (await painted("rp-map-0")) > 0.05 && (await painted("rp-map-1")) > 0.05);
    await page.click("#rp-which [data-which=only_plan]");
    check("another game can be chosen", await page.evaluate(() => window.__argus.replay.show.plan.win && !window.__argus.replay.show.default.win));
    await page.locator("#rp-stage").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, `other-${name}.png`) });
    for (const v of ["gold", "why", "table"]) {
      await page.click(`#sim-tab-${v}`);
      check(`results: ${v}`, (await page.locator(`#sim-view-${v}`).isVisible()) && !(await page.locator("#sim-view-watch").isVisible()));
    }
    await page.click("#sim-tab-gold");
    await page.locator("#sim-chart .hit").hover();
    check("the gold chart answers to the mouse", (await page.locator("#sim-chart .tooltip div").count()) === 4);

    // ---- language, draft, files, report, reload
    await page.click("#lang");
    check("Korean", /스카우팅/.test(await text("#step-macro")) && /대비|기준/.test(await text("#sim-cards")));
    await page.click("#lang");
    await page.click("#step-draft");
    await page.click("#d-new");
    await page.selectOption("#d-first", "them");
    await page.click("#d-apply-top");
    check("a draft that the opponent opens", (await page.evaluate(() => [window.__argus.S.draft.step, window.__argus.S.draft.first].join())) === "1,red");
    await page.click("#report-open");
    await page.waitForTimeout(600);
    check("the report opens with its maps", (await page.locator("#report-dialog").isVisible()) && (await page.frameLocator("#report-frame").locator("img").count()) === 2);
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#report-save")]);
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "argus-report-")), "report.html");
    await download.saveAs(file);
    check("the report can be saved", /<html/.test(readFileSync(file, "utf8")) && /data:image\/png/.test(readFileSync(file, "utf8")));
    await page.click("#report-close");
    await page.reload();
    await ready();
    check("a reload brings the draft and the plans back", (await page.evaluate(() => [window.__argus.S.draft.step, window.__argus.S.draft.first, window.__argus.scenarios.lib.length].join())) === "1,red,3");
    const sample = JSON.parse(readFileSync(path.join(ROOT, "web/samples/manifest.json"), "utf8")).files[0];
    await page.locator("#data-menu > summary").click();
    await page.locator("#m-files").setInputFiles(path.join(ROOT, "web/samples", sample));
    await page.waitForFunction(() => /^1 match/.test(document.getElementById("data-label").textContent), null, { timeout: 15000 });
    await page.waitForTimeout(800); // it is written to the database after it is shown
    await page.reload();
    await ready();
    check("a loaded match is stored and comes back", /^1 match/.test(await text("#data-label")));

    // ---- phone
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: "en-US" });
    const small = await phone.newPage();
    small.on("pageerror", (e) => errors.push(`phone: ${e.message}`));
    await small.goto(URL0);
    await small.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 40000 });
    await small.tap("#intro-demo");
    await small.waitForFunction(() => document.getElementById("intro-demo").hidden, null, { timeout: 30000 });
    const wide = [];
    for (const step of ["macro", "draft", "scenarios", "simulate"]) {
      await small.tap(`#step-${step}`);
      const over = await small.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) wide.push(`${step} ${over}`);
    }
    check("phone: every step fits", !wide.length, wide.join());
    await small.locator("#rp-map-0").scrollIntoViewIfNeeded();
    await small.screenshot({ path: path.join(SHOTS, `other-${name}-phone.png`) });
    check("no errors in the page", !errors.length, errors.slice(0, 3).join(" | "));
  } catch (e) {
    check("ran to the end", false, e.stack.slice(0, 700));
  } finally {
    await browser.close();
  }
}
app.kill();
console.log(C.failures ? `${C.failures} FAILED` : "ALL PASSED");
process.exit(C.failures ? 1 : 0);
