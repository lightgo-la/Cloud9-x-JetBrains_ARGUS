// node --test tests/web/bg.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { PRESETS, REQ, validateBackground, presetById, clampDim, DIM_DEFAULT, DIM_MAX, CUSTOM_ID } from "../../web/bg.js";

test("exactly 20 presets with unique ids and both languages", () => {
  assert.equal(PRESETS.length, 20);
  assert.equal(new Set(PRESETS.map((p) => p.id)).size, 20);
  for (const p of PRESETS) {
    assert.ok(p.en && p.ko && p.css, p.id);
    assert.notEqual(p.id, CUSTOM_ID);
  }
  assert.equal(presetById("versus").en, "Blue vs Red");
  assert.equal(presetById("nope"), null);
});

const ok = { type: "image/png", size: 2_000_000, width: 1920, height: 1080 };
const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.key);

test("a 1920x1080 PNG under the size limit passes every check", () => {
  const r = validateBackground(ok);
  assert.equal(r.ok, true);
  assert.equal(r.checks.length, 6);
});

test("boundaries are inclusive", () => {
  for (const [w, h] of [[REQ.minW, REQ.minH], [REQ.maxW, REQ.maxH], [2592, 1080 * 1.0], [7680, 3200]]) {
    const r = validateBackground({ ...ok, width: w, height: h, size: REQ.maxBytes });
    assert.equal(r.ok, w / h >= REQ.minAspect && w / h <= REQ.maxAspect, `${w}x${h}`);
  }
  assert.equal(validateBackground({ ...ok, size: REQ.maxBytes }).ok, true);
  assert.deepEqual(failed(validateBackground({ ...ok, size: REQ.maxBytes + 1 })), ["size"]);
});

test("each requirement fails on its own", () => {
  assert.deepEqual(failed(validateBackground({ ...ok, type: "image/gif" })), ["type"]);
  assert.deepEqual(failed(validateBackground({ ...ok, type: "image/svg+xml" })), ["type"]);
  assert.deepEqual(failed(validateBackground({ ...ok, width: 1280, height: 720 })), ["width", "height"]);
  assert.deepEqual(failed(validateBackground({ ...ok, width: 1919 })), ["width"]);
  assert.deepEqual(failed(validateBackground({ ...ok, width: 8000, height: 4320 })), ["width"]);
  assert.deepEqual(failed(validateBackground({ ...ok, width: 2000, height: 2000 })), ["aspect"]); // square
  assert.deepEqual(failed(validateBackground({ ...ok, width: 1920, height: 1440 })), ["aspect"]); // 4:3
  assert.deepEqual(failed(validateBackground({ ...ok, width: 7680, height: 1080 })), ["aspect"]); // 7.1:1
  assert.deepEqual(failed(validateBackground({ ...ok, width: 1080, height: 1920 })), ["width", "aspect"]); // portrait: 1920 tall is a legal height
});

test("undecodable or empty files report every dependent check", () => {
  assert.deepEqual(failed(validateBackground({ type: "image/png", size: 1000, width: null, height: null })), ["decode", "width", "height", "aspect"]);
  assert.deepEqual(failed(validateBackground({ type: "", size: 0 })), ["type", "size", "decode", "width", "height", "aspect"]);
  assert.equal(validateBackground({ type: "IMAGE/JPEG", size: 10, width: 2560, height: 1440 }).ok, true);
  assert.equal(validateBackground({ ...ok, size: NaN }).ok, false);
});

test("dim is clamped", () => {
  assert.equal(clampDim("abc"), DIM_DEFAULT);
  assert.equal(clampDim(-5), 0);
  assert.equal(clampDim(999), DIM_MAX);
  assert.equal(clampDim("42.4"), 42);
});
