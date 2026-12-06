// Background presets and custom-image requirements. Pure data + functions (no DOM),
// so they can be unit-tested in Node: `node --test tests/web/bg.test.mjs`.

/** 20 built-in designs: CSS `background` values, all dark enough for the dark UI. */
export const PRESETS = [
  { id: "default", en: "Default", ko: "기본", css: "#0b0b0b" },
  { id: "graphite", en: "Graphite", ko: "그래파이트", css: "linear-gradient(160deg,#1a1a1a 0%,#0b0b0b 60%,#050505 100%)" },
  { id: "midnight", en: "Midnight", ko: "미드나잇", css: "radial-gradient(1200px 800px at 15% 0%,#14284a 0%,transparent 60%),linear-gradient(180deg,#0a1020,#05070d)" },
  { id: "rift", en: "Rift Teal", ko: "협곡 청록", css: "radial-gradient(900px 700px at 80% 20%,rgba(0,168,136,.28),transparent 60%),radial-gradient(800px 600px at 10% 90%,rgba(51,140,237,.22),transparent 60%),#070b0c" },
  { id: "ember", en: "Ember", ko: "잉걸불", css: "radial-gradient(1000px 700px at 50% 110%,rgba(231,102,36,.35),transparent 60%),#0d0806" },
  { id: "aurora", en: "Aurora", ko: "오로라", css: "radial-gradient(800px 500px at 20% 10%,rgba(0,168,136,.30),transparent 60%),radial-gradient(700px 500px at 70% 0%,rgba(106,76,226,.30),transparent 60%),radial-gradient(900px 600px at 90% 80%,rgba(51,140,237,.20),transparent 60%),#06080c" },
  { id: "carbon", en: "Carbon", ko: "카본", css: "repeating-linear-gradient(45deg,#151515 0 6px,#0f0f0f 6px 12px)" },
  { id: "grid", en: "Grid", ko: "격자", css: "linear-gradient(rgba(255,255,255,.04) 1px,transparent 1px) 0 0/40px 40px,linear-gradient(90deg,rgba(255,255,255,.04) 1px,transparent 1px) 0 0/40px 40px,#0b0b0b" },
  { id: "dots", en: "Dot Matrix", ko: "도트", css: "radial-gradient(rgba(255,255,255,.08) 1px,transparent 1.5px) 0 0/22px 22px,#0c0c0c" },
  { id: "stripes", en: "Stripes", ko: "사선", css: "repeating-linear-gradient(135deg,rgba(255,255,255,.03) 0 2px,transparent 2px 18px),linear-gradient(180deg,#121212,#080808)" },
  { id: "nebula", en: "Nebula", ko: "성운", css: "radial-gradient(700px 500px at 30% 30%,rgba(152,135,239,.28),transparent 60%),radial-gradient(600px 400px at 75% 65%,rgba(226,77,139,.20),transparent 60%),#07050d" },
  { id: "forest", en: "Deep Forest", ko: "깊은 숲", css: "radial-gradient(1000px 700px at 0% 100%,rgba(10,172,35,.22),transparent 60%),linear-gradient(180deg,#07100a,#040805)" },
  { id: "crimson", en: "Crimson Dusk", ko: "진홍 황혼", css: "radial-gradient(1100px 700px at 100% 0%,rgba(235,98,99,.28),transparent 60%),linear-gradient(200deg,#140808,#070404)" },
  { id: "steel", en: "Steel", ko: "스틸", css: "linear-gradient(135deg,#1c2229 0%,#0e1115 50%,#07090b 100%)" },
  { id: "ocean", en: "Ocean Depth", ko: "심해", css: "radial-gradient(1200px 500px at 50% -10%,rgba(51,140,237,.25),transparent 70%),linear-gradient(180deg,#04121c,#01050a)" },
  { id: "sunset", en: "Sunset Haze", ko: "노을", css: "radial-gradient(1200px 600px at 50% 120%,rgba(242,166,0,.20),transparent 60%),linear-gradient(180deg,#1a0d14,#07060a)" },
  { id: "blueprint", en: "Blueprint", ko: "청사진", css: "linear-gradient(rgba(120,170,255,.07) 1px,transparent 1px) 0 0/24px 24px,linear-gradient(90deg,rgba(120,170,255,.07) 1px,transparent 1px) 0 0/24px 24px,linear-gradient(rgba(120,170,255,.12) 1px,transparent 1px) 0 0/120px 120px,linear-gradient(90deg,rgba(120,170,255,.12) 1px,transparent 1px) 0 0/120px 120px,#071226" },
  { id: "topo", en: "Contours", ko: "등고선", css: "repeating-radial-gradient(circle at 30% 40%,rgba(255,255,255,.04) 0 1px,transparent 1px 28px),#0a0a0a" },
  { id: "scanlines", en: "Scanlines", ko: "주사선", css: "repeating-linear-gradient(0deg,rgba(255,255,255,.03) 0 1px,transparent 1px 3px),linear-gradient(180deg,#0f0f12,#08080a)" },
  { id: "versus", en: "Blue vs Red", ko: "블루 vs 레드", css: "linear-gradient(90deg,rgba(51,140,237,.20) 0%,transparent 35%,transparent 65%,rgba(235,98,99,.20) 100%),#08090b" },
];

export const CUSTOM_ID = "custom";

/** Size requirements a custom background must meet. */
export const REQ = {
  types: ["image/png", "image/jpeg", "image/webp"],
  maxBytes: 8 * 1024 * 1024,
  minW: 1920,
  minH: 1080,
  maxW: 7680,
  maxH: 4320,
  minAspect: 1.5, // 3:2 … wider than 16:10
  maxAspect: 2.4, // … up to 21:9
};

export const DIM_DEFAULT = 50;
export const DIM_MAX = 85;

export function presetById(id) {
  return PRESETS.find((p) => p.id === id) ?? null;
}

/** Clamp a stored dim value (percent) to the allowed range. */
export function clampDim(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DIM_DEFAULT;
  return Math.min(DIM_MAX, Math.max(0, Math.round(n)));
}

/**
 * Checks a file description against REQ. `width`/`height` may be null when the
 * image could not be decoded (or was not decoded because type/size already failed).
 * Returns `{ ok, checks: [{ key, ok, actual, required }] }` — every requirement is
 * reported, so the UI can show exactly what to fix.
 */
export function validateBackground({ type, size, width = null, height = null, decoded = width != null && height != null }) {
  const mb = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
  const checks = [];
  checks.push({ key: "type", ok: REQ.types.includes(String(type).toLowerCase()), actual: type || "?", required: "PNG / JPEG / WebP" });
  checks.push({ key: "size", ok: Number.isFinite(size) && size > 0 && size <= REQ.maxBytes, actual: Number.isFinite(size) ? mb(size) : "?", required: `≤ ${mb(REQ.maxBytes)}` });
  checks.push({ key: "decode", ok: !!decoded, actual: decoded ? "ok" : "—", required: "readable image" });
  const w = Number(width), h = Number(height);
  const dimsKnown = decoded && w > 0 && h > 0;
  checks.push({ key: "width", ok: dimsKnown && w >= REQ.minW && w <= REQ.maxW, actual: dimsKnown ? `${w}px` : "?", required: `${REQ.minW}–${REQ.maxW}px` });
  checks.push({ key: "height", ok: dimsKnown && h >= REQ.minH && h <= REQ.maxH, actual: dimsKnown ? `${h}px` : "?", required: `${REQ.minH}–${REQ.maxH}px` });
  const aspect = dimsKnown ? w / h : NaN;
  checks.push({ key: "aspect", ok: dimsKnown && aspect >= REQ.minAspect - 1e-9 && aspect <= REQ.maxAspect + 1e-9, actual: dimsKnown ? `${aspect.toFixed(2)}:1` : "?", required: `${REQ.minAspect}–${REQ.maxAspect}:1` });
  return { ok: checks.every((c) => c.ok), checks };
}
