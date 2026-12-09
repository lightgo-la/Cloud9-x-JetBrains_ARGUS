// Background picker: 20 presets + validated custom image (stored in IndexedDB).
import { PRESETS, REQ, CUSTOM_ID, validateBackground, presetById, clampDim, DIM_DEFAULT, DIM_MAX } from "./bg.js";
import { $, esc, keepFocus, local } from "./dom.js";
import { t, getLang } from "./i18n.js";

const KEY = "argus.bg";
const DIM_KEY = "argus.bg.dim";
const ASSET = "custom-bg";

let customUrl = null; // object URL of the stored custom image
let customMeta = null; // { name, width, height, size }
let lastResult = null; // last validation result shown in the dialog

// ------------------------------------------------------------ IndexedDB

function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("argus", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("assets");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("assets", mode);
    const req = fn(tx.objectStore("assets"));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = tx.onabort = () => { db.close(); reject(tx.error ?? new Error("storage aborted")); }; // a full disk aborts the transaction
  });
}
const idbGet = (k) => idb("readonly", (s) => s.get(k));
const idbPut = (k, v) => idb("readwrite", (s) => s.put(v, k));
const idbDel = (k) => idb("readwrite", (s) => s.delete(k));

// ------------------------------------------------------------ applying

function dim() { return clampDim(local.get(DIM_KEY) ?? DIM_DEFAULT); }

function paint(id) {
  const layer = $("bg-layer");
  const shade = $("bg-dim");
  if (id === CUSTOM_ID && customUrl) {
    layer.style.background = `url("${customUrl}") center / cover no-repeat, #0b0b0b`;
    shade.style.background = `rgba(0,0,0,${dim() / 100})`;
  } else {
    layer.style.background = (presetById(id) ?? PRESETS[0]).css;
    shade.style.background = "transparent";
  }
  layer.dataset.bg = id === CUSTOM_ID && customUrl ? CUSTOM_ID : (presetById(id) ?? PRESETS[0]).id;
  document.body.dataset.bg = layer.dataset.bg;
}

async function loadCustom() {
  try {
    const rec = await idbGet(ASSET);
    if (rec?.blob) {
      if (customUrl) URL.revokeObjectURL(customUrl);
      customUrl = URL.createObjectURL(rec.blob);
      customMeta = { name: rec.name, width: rec.width, height: rec.height, size: rec.size };
    } else {
      customUrl = null;
      customMeta = null;
    }
  } catch {
    customUrl = null; // IndexedDB unavailable (e.g. private mode): presets still work
    customMeta = null;
  }
}

export function select(id) {
  if (id === CUSTOM_ID && !customUrl) id = "default";
  if (id !== CUSTOM_ID && !presetById(id)) id = "default";
  local.set(KEY, id);
  paint(id);
  render();
}

/**
 * Paints the saved preset synchronously and loads a custom image in the background —
 * app start-up never waits for IndexedDB (a slow/blocked IndexedDB used to stall boot).
 * Resolves once the custom image (if any) has been applied.
 */
export function initBackground() {
  const saved = local.get(KEY) || "default";
  paint(saved === CUSTOM_ID ? "default" : saved);
  wire();
  customReady = loadCustom().then(() => {
    if (local.get(KEY) === CUSTOM_ID && customUrl) paint(CUSTOM_ID);
    render();
  });
  return customReady;
}

let customReady = Promise.resolve();

// ------------------------------------------------------------ custom image

async function decode(file) {
  try {
    const bmp = await createImageBitmap(file);
    const dims = { width: bmp.width, height: bmp.height };
    bmp.close?.();
    return dims;
  } catch {
    return null;
  }
}

/** Validates and, if every requirement passes, stores and applies the image. */
async function useCustomFile(file) {
  // Type and size are checked before decoding, so oversized files are never decoded.
  let r = validateBackground({ type: file.type, size: file.size, decoded: false });
  const preOk = r.checks.find((c) => c.key === "type").ok && r.checks.find((c) => c.key === "size").ok;
  if (preOk) {
    const dims = await decode(file);
    r = validateBackground({ type: file.type, size: file.size, width: dims?.width ?? null, height: dims?.height ?? null });
    if (r.ok) {
      try {
        await idbPut(ASSET, { blob: file, name: file.name, type: file.type, size: file.size, width: dims.width, height: dims.height });
        await loadCustom();
        local.set(KEY, CUSTOM_ID);
        paint(CUSTOM_ID);
      } catch (e) {
        console.warn("background not saved:", e);
        r = { ok: false, checks: [...r.checks, { key: "save", ok: false, actual: "—", required: t("req_save_hint") }] };
      }
    }
  }
  lastResult = { ...r, name: file.name };
  render();
  return lastResult;
}

async function removeCustom() {
  await idbDel(ASSET).catch(() => {});
  await loadCustom();
  lastResult = null;
  if (local.get(KEY) === CUSTOM_ID) select("default");
  else render();
}

// ------------------------------------------------------------ dialog

function render() {
  const dlg = $("bg-dialog");
  if (!dlg) return;
  const lang = getLang();
  const current = $("bg-layer").dataset.bg;
  const tiles = PRESETS.map((p, i) => `
    <button class="bg-tile${current === p.id ? " on" : ""}" aria-pressed="${current === p.id}" data-id="${p.id}" title="${esc(p[lang] ?? p.en)}">
      <span class="sw" style="background:${p.css}"></span><span class="nm">${i + 1}. ${esc(p[lang] ?? p.en)}</span>
    </button>`).join("");
  const customTile = `
    <button class="bg-tile${current === CUSTOM_ID ? " on" : ""}" aria-pressed="${current === CUSTOM_ID}" data-id="${CUSTOM_ID}" ${customUrl ? "" : "disabled"}>
      <span class="sw" style="background:${customUrl ? `url('${customUrl}') center/cover` : "repeating-linear-gradient(45deg,#1a1a1a 0 6px,#121212 6px 12px)"}"></span>
      <span class="nm">${esc(customUrl ? `${t("bg_custom")} · ${customMeta.width}×${customMeta.height}` : t("bg_no_custom"))}</span>
    </button>`;
  const req = [
    ["req_type", "PNG / JPEG / WebP"],
    ["req_size", `≤ ${REQ.maxBytes / 1024 / 1024} MB`],
    ["req_width", `${REQ.minW}–${REQ.maxW} px`],
    ["req_height", `${REQ.minH}–${REQ.maxH} px`],
    ["req_aspect", `${REQ.minAspect}:1 – ${REQ.maxAspect}:1 (${t("req_aspect_hint")})`],
  ].map(([k, v]) => `<li><span class="muted">${t(k)}</span> ${esc(v)}</li>`).join("");
  let result = "";
  if (lastResult) {
    const rows = lastResult.checks.map((c) => `<li class="${c.ok ? "pass" : "fail"}"><b>${c.ok ? "✓" : "✕"}</b> ${t("req_" + c.key)}: ${esc(c.actual)} <span class="muted">(${t("required")} ${esc(c.required)})</span></li>`).join("");
    const failedKeys = lastResult.checks.filter((c) => !c.ok).map((c) => c.key).join(",");
    result = `<div class="bg-result ${lastResult.ok ? "pass" : "fail"}" data-file="${esc(lastResult.name)}" data-failed="${failedKeys}"><div class="head">${lastResult.ok ? "✓ " + esc(t("bg_applied", { name: lastResult.name })) : "✕ " + esc(t("bg_rejected", { name: lastResult.name }))}</div><ul>${rows}</ul></div>`;
  }
  keepFocus($("bg-body"), () => ($("bg-body").innerHTML = `
    <h2>${t("bg_presets")}</h2>
    <div class="bg-grid">${tiles}${customTile}</div>
    <h2>${t("bg_custom_title")}</h2>
    <div class="bg-custom">
      <div>
        <ul class="req">${req}</ul>
        <div class="row">
          <label class="file"><span>${t("bg_upload")}</span><input id="bg-file" type="file" accept="image/png,image/jpeg,image/webp"></label>
          <button id="bg-remove" class="ghost" ${customUrl ? "" : "disabled"}>${t("bg_remove")}</button>
        </div>
        <label class="dim"><span>${t("bg_dim")}</span><input id="bg-dim-range" type="range" min="0" max="${DIM_MAX}" value="${dim()}"><span id="bg-dim-val">${dim()}%</span></label>
      </div>
      <div>${result}</div>
    </div>`));
  $("bg-body").querySelectorAll(".bg-tile").forEach((b) => (b.onclick = () => select(b.dataset.id)));
  $("bg-file").onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (f) await useCustomFile(f);
  };
  $("bg-remove").onclick = removeCustom;
  $("bg-dim-range").oninput = (e) => {
    local.set(DIM_KEY, clampDim(e.target.value));
    $("bg-dim-val").textContent = `${dim()}%`;
    paint($("bg-layer").dataset.bg);
  };
}

function wire() {
  const dlg = $("bg-dialog");
  $("bg-open").onclick = () => { render(); dlg.showModal(); };
  $("bg-close").onclick = () => dlg.close();
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); }; // click on backdrop
}

export function relabelBackground() {
  if ($("bg-dialog")?.open) render();
}

/** Dev/QA hooks driven by the URL hash (used by headless checks). */
export async function runHashHooks(hash) {
  if (hash.get("bg") === CUSTOM_ID) await customReady;
  if (hash.has("bg")) select(hash.get("bg"));
  if (hash.has("bgselftest")) {
    const res = PRESETS.map((p) => ({ id: p.id, supported: CSS.supports("background", p.css) }));
    document.body.dataset.bgSelftest = JSON.stringify(res);
  }
  if (hash.has("bgopen") && !$("bg-dialog").open) { render(); $("bg-dialog").showModal(); }
}
