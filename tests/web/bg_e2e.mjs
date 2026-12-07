// End-to-end check of the background picker in a real (headless) Edge via the DevTools protocol.
// Drives the UI like a user: opens the dialog, puts real files into the file input, reloads.
//
//   python tests/web/make_bg_assets.py target/bg-assets  (test images: valid + invalid)
//   node tests/web/bg_e2e.mjs [assetsDir] [baseUrl]      (without a URL it starts its own server)
import { existsSync } from "node:fs";
import path from "node:path";
import { ROOT, checker, launchEdge, startServer } from "./cdp.mjs";

const ASSETS = path.resolve(process.argv[2] ?? path.join(ROOT, "target/bg-assets"));
const APP_PORT = 18775;
const BASE = process.argv[3] ?? `http://127.0.0.1:${APP_PORT}/`;
const app = process.argv[3] ? null : await startServer(APP_PORT);
const PORT = 9333;
const C = checker();
const check = C.check;

let browser;
const evaluate = (expr) => browser.ev(expr);
const until = (expr, ms) => browser.until(expr, ms);
const send = (m, p) => browser.send(m, p);
const shot = (name) => browser.shot(name);
async function load(url = BASE) {
  await send("Page.navigate", { url });
  return until(`document.body.dataset.ready === "1"`, 30000);
}
async function upload(file) {
  await evaluate(`document.getElementById("bg-dialog").open || document.getElementById("bg-open").click(); true`);
  const { root } = await send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#bg-file" });
  await send("DOM.setFileInputFiles", { nodeId, files: [path.join(ASSETS, file)] });
  const res = await until(`(() => { const r = document.querySelector(".bg-result"); return r && r.dataset.file === ${JSON.stringify(file)} ? { ok: r.classList.contains("pass"), failed: r.dataset.failed } : null })()`);
  return res;
}

try {
  for (const f of ["ok_1920x1080.png", "fake.png"]) if (!existsSync(path.join(ASSETS, f))) throw new Error(`missing ${f} in ${ASSETS}`);
  browser = await launchEdge({ port: PORT, profile: "target/edge-e2e", size: "1500,950" });
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  console.log(`browser: ${version.Browser}`);

  check("app boots", !!(await load()));
  check("default background on a fresh profile", (await evaluate(`document.body.dataset.bg`)) === "default");

  // 20 presets: every tile applies its own design and survives a reload.
  await evaluate(`document.getElementById("bg-open").click(); true`);
  const ids = await evaluate(`[...document.querySelectorAll(".bg-tile")].map(b => b.dataset.id)`);
  check("dialog lists 20 presets + custom slot", ids.length === 21 && ids[20] === "custom", `${ids.length} tiles`);
  let applied = 0;
  for (const id of ids.slice(0, 20)) {
    await evaluate(`document.querySelector('.bg-tile[data-id="${id}"]').click(); true`);
    const ok = (await evaluate(`document.body.dataset.bg === "${id}" && getComputedStyle(document.getElementById("bg-layer")).backgroundImage + getComputedStyle(document.getElementById("bg-layer")).backgroundColor`)) && (await evaluate(`localStorage.getItem("argus.bg")`)) === id;
    applied += ok ? 1 : 0;
  }
  check("each of the 20 presets applies and is remembered", applied === 20, `${applied}/20`);
  check("custom tile disabled before any upload", await evaluate(`document.querySelector('.bg-tile[data-id="custom"]').disabled`));
  await evaluate(`document.querySelector('.bg-tile[data-id="aurora"]').click(); true`);
  await shot("bg-dialog-presets.png");
  await load();
  check("preset survives reload", (await evaluate(`document.body.dataset.bg`)) === "aurora");

  // Invalid images are rejected with the exact failing requirements, background unchanged.
  const cases = [
    ["small_1280x720.png", "width,height"],
    ["ratio_4x3.png", "aspect"],
    ["anim.gif", "type,decode,width,height,aspect"],
    ["heavy_noise.png", "size,decode,width,height,aspect"],
    ["fake.png", "decode,width,height,aspect"],
  ];
  for (const [file, want] of cases) {
    const r = await upload(file);
    check(`rejects ${file}`, r && !r.ok && r.failed === want, r ? `failed=[${r.failed}] want [${want}]` : "no result");
    check(`  …background unchanged`, (await evaluate(`document.body.dataset.bg`)) === "aurora");
  }
  await shot("bg-dialog-rejected.png");

  // Valid images are applied, stored and survive a reload.
  for (const file of ["ok_2560x1440.jpg", "ok_1920x1080.png"]) {
    const r = await upload(file);
    check(`accepts ${file}`, r && r.ok && r.failed === "", r ? `failed=[${r.failed}]` : "no result");
    check(`  …applied as custom background`, (await evaluate(`document.body.dataset.bg`)) === "custom" && (await evaluate(`getComputedStyle(document.getElementById("bg-layer")).backgroundImage.startsWith('url("blob:')`)));
  }
  await shot("bg-dialog-accepted.png");

  // Darken slider changes the overlay over a custom image.
  await evaluate(`(() => { const r = document.getElementById("bg-dim-range"); r.value = 70; r.dispatchEvent(new Event("input")); return true })()`);
  check("darken slider sets overlay to 70%", (await evaluate(`getComputedStyle(document.getElementById("bg-dim")).backgroundColor`)) === "rgba(0, 0, 0, 0.7)");

  await load();
  check("custom background survives reload (IndexedDB)", !!(await until(`document.body.dataset.bg === "custom"`, 10000)));
  check("custom tile shows stored size", (await evaluate(`document.getElementById("bg-open").click(); document.querySelector('.bg-tile[data-id="custom"] .nm').textContent`))?.includes("1920×1080"));
  await evaluate(`document.getElementById("bg-close").click(); true`);
  await shot("bg-custom-applied.png");

  await evaluate(`document.getElementById("bg-open").click(); document.getElementById("bg-remove").click(); true`);
  check("removing custom falls back to default", !!(await until(`document.body.dataset.bg === "default"`)));
  await load();
  check("removal persists", (await evaluate(`document.body.dataset.bg`)) === "default");
  check("no app error shown", await evaluate(`document.getElementById("error").hidden`));
} catch (e) {
  check("e2e run", false, e.message);
} finally {
  browser?.close();
  app?.kill();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall background e2e checks passed");
process.exit(C.failures ? 1 : 0);
