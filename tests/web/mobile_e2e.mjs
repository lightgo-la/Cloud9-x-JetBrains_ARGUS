// Layout on phones, tablets and small laptops in headless Edge: nothing sticks out sideways on any step,
// in either language, and the controls a coach needs on a phone can be reached and tapped.
//   node tests/web/mobile_e2e.mjs
import { checker, launchEdge, sleep, startServer } from "./cdp.mjs";

const APP_PORT = 18772, CDP_PORT = 9337;
const C = checker();
const check = C.check;
const app = await startServer(APP_PORT);
const STEPS = ["macro", "draft", "scenarios", "simulate"];
const DEVICES = [["phone", 390, 844, true], ["small phone", 360, 640, true], ["tablet", 768, 1024, true], ["tablet landscape", 1024, 768, true], ["laptop", 1366, 768, false]];
let browser;

// What is wider than the window, ignoring content inside its own scroll area.
const overflow = () => browser.call(() => {
  const w = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth <= w) return "";
  return [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > w + 1 && !e.closest("#assist, dialog, .chart, #m-table, #sim-table")).slice(0, 4).map((e) => `${e.tagName}#${e.id}.${String(e.className).slice(0, 30)}`).join(" ") || "page";
});

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-mobile" });
  const { send, ev, call, shot } = browser;
  for (const [name, width, height, mobile] of DEVICES) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
    await send("Page.navigate", { url: "about:blank" });
    check(`${name}: app boots`, !!(await browser.open(`http://127.0.0.1:${APP_PORT}/`)));
    await call(() => {
      const A = window.__argus;
      A.scenarios.reset();
      for (let k = 0; k < 9; k++) document.getElementById("d-apply-top").click();
      A.scenarios.generateFromData();
      document.getElementById("sc-simulate").click();
    });
    for (const lang of ["en", "ko"]) {
      const bad = [];
      for (const step of STEPS) {
        await ev(`window.__argus.switchTab("${step}"); true`);
        await sleep(60);
        const o = await overflow();
        if (o) bad.push(`${step}: ${o}`);
        if (width === 390 && lang === "ko") await shot(`mobile-${step}.png`);
      }
      check(`${name} (${width}px), ${lang}: no step is wider than the screen`, bad.length === 0, bad.join(" | "));
      await ev(`document.getElementById("lang").click(); true`);
    }
    if (width > 760) continue;
    await ev(`window.__argus.switchTab("draft"); true`);
    const d = await call(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const small = [...document.querySelectorAll("#tab-draft button, .top button, .matchup button, .matchup select")].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 40).map((e) => e.id || e.textContent.trim()).slice(0, 5);
      return { order: r(".track-panel").top < r(".rec-panel").top && r(".rec-panel").top < r(".pool-panel").top, small };
    });
    check(`${name}: draft shows turn, recommendations, then the pool`, d.order);
    check(`${name}: controls are at least 40 px high`, d.small.length === 0, d.small.join(", "));
    // Menus and panels open inside the screen.
    const inside = (sel) => call((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= window.innerWidth + 1; }, sel);
    await ev(`document.getElementById("data-menu").open = true`);
    check(`${name}: data menu fits`, await inside(".menu-body"));
    await ev(`document.getElementById("data-menu").open = false; document.getElementById("assist-open").click(); true`);
    await sleep(350);
    check(`${name}: AI panel fits and can be closed`, (await inside("#assist")) && (await inside("#assist-close")));
    await ev(`document.getElementById("assist-close").click(); document.getElementById("settings-open").click(); true`);
    check(`${name}: settings fit`, await inside("#settings-dialog"));
    await ev(`document.getElementById("set-close").click(); window.__argus.switchTab("macro"); true`);
    // The map is scaled down: a tap must still hit the right place.
    const hit = await call(() => {
      const c = document.getElementById("map");
      document.querySelector('#m-layer [data-value="wards"]').click();
      const r = c.getBoundingClientRect();
      let seen = "";
      for (let y = 4; y < r.height && !seen; y += 6) for (let x = 4; x < r.width && !seen; x += 6) {
        c.dispatchEvent(new MouseEvent("mousemove", { clientX: r.left + x, clientY: r.top + y }));
        seen = document.getElementById("tooltip").hidden ? "" : document.getElementById("tooltip").textContent;
      }
      document.querySelector('#m-layer [data-value="paths"]').click();
      return { square: Math.abs(r.width - r.height) < 1, seen };
    });
    check(`${name}: map is square and answers taps`, hit.square && hit.seen.length > 3, JSON.stringify(hit));
  }
  check("no uncaught errors in the page", browser.consoleErrors.length === 0, browser.consoleErrors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.kill();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall mobile e2e checks passed");
process.exit(C.failures ? 1 : 0);
