// node --test tests/server/assist.test.mjs
// Runs the real ARGUS server against the local mock API: no network, no API spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { startMock } from "./mock_anthropic.mjs";
import { billed, costUsd, UsageMeter } from "../../server/pricing.mjs";
import { forClaude } from "../../server/providers.mjs";
import { validateAssist } from "../../server/server.mjs";
import { cleanEnv } from "../web/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
const LOCAL = path.join(ROOT, "target/test-argus-local.json");
let mock, proc;

before(async () => {
  mock = await startMock();
  rmSync(LOCAL, { force: true });
  // Never a real credential, proxy, injected header, model or library from the shell (an IDE agent shell can carry them).
  const env = { ...cleanEnv(), PORT: String(PORT), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "test-key", ARGUS_LOCAL_CONFIG: LOCAL, APPDATA: path.join(ROOT, "target/empty-home"), XDG_CONFIG_HOME: path.join(ROOT, "target/empty-home") };
  proc = spawn(process.execPath, [path.join(ROOT, "server/server.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => String(d).includes("ARGUS on") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => {
  proc?.kill();
  mock?.server.close();
});

const json = { "content-type": "application/json", origin: BASE };
const ctx = { team: "Red Lynx", tendency: { early_aggression: 0.75 } };
const ask = (messages, extra = {}) => ({ tab: "macro", lang: "ko", effort: "medium", context: ctx, messages, ...extra });

async function sse(body, { signal, headers = json } = {}) {
  const res = await fetch(`${BASE}/api/assist`, { method: "POST", headers, body: JSON.stringify(body), signal });
  if (!res.headers.get("content-type")?.startsWith("text/event-stream")) return { status: res.status, json: await res.json(), events: [] };
  const events = [];
  const text = await res.text();
  for (const chunk of text.split("\n\n")) {
    const ev = /^event: (\w+)\ndata: (.*)$/s.exec(chunk.trim());
    if (ev) events.push({ event: ev[1], data: JSON.parse(ev[2]) });
  }
  return { status: res.status, events };
}
const textOf = (events) => events.filter((e) => e.event === "delta").map((e) => e.data.text).join("");

test("static files: index, wasm MIME, traversal blocked", async () => {
  const idx = await fetch(`${BASE}/`);
  assert.equal(idx.status, 200);
  assert.match(await idx.text(), /<title>ARGUS/);
  const wasm = await fetch(`${BASE}/pkg/argus_wasm_bg.wasm`, { method: "HEAD" });
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  for (const p of ["/../server/server.mjs", "/%2e%2e/server/server.mjs", "/..%2fCargo.toml"]) {
    const r = await fetch(`${BASE}${p}`);
    assert.ok([403, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.doesNotMatch(await r.text(), /Anthropic|\[workspace\]/);
  }
});

test("static files are compressed when the browser can, and carry the security headers", async () => {
  const get = (p, accept) => new Promise((resolve, reject) => require_http().get(`${BASE}${p}`, { headers: accept ? { "accept-encoding": accept } : {} }, (r) => { const c = []; r.on("data", (d) => c.push(d)); r.on("end", () => resolve({ h: r.headers, body: Buffer.concat(c) })); }).on("error", reject));
  for (const p of ["/app.js", "/pkg/argus_wasm_bg.wasm"]) {
    const [plain, packed] = [await get(p), await get(p, "gzip, br")];
    assert.equal(plain.h["content-encoding"], undefined);
    assert.equal(packed.h["content-encoding"], "gzip");
    assert.ok(packed.body.length < 0.6 * plain.body.length, `${p}: ${packed.body.length} of ${plain.body.length}`);
    assert.ok(gunzipSync(packed.body).equals(plain.body), "same content");
    assert.equal(packed.h["x-content-type-options"], "nosniff");
    assert.equal(packed.h["x-frame-options"], "DENY");
  }
  assert.match((await get("/")).body.toString(), /http-equiv="Content-Security-Policy"/);
});

test("a second server on the same port explains itself", async () => {
  const p = spawn(process.execPath, [path.join(ROOT, "server/server.mjs")], { env: { ...cleanEnv(), PORT: String(PORT), ANTHROPIC_API_KEY: "test-key", ARGUS_LOCAL_CONFIG: LOCAL }, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  assert.equal(await new Promise((r) => p.on("close", r)), 1);
  assert.match(err, /already in use/);
  assert.doesNotMatch(err, /at Server/);
});

test("status reports model and credential source without exposing it", async () => {
  const r = await (await fetch(`${BASE}/api/assist/status`)).json();
  assert.equal(r.available, true);
  assert.equal(r.model, "claude-opus-5-5");
  assert.equal(r.credentials, "ANTHROPIC_API_KEY");
  assert.ok(!JSON.stringify(r).includes("test-key"));
});

test("streams an answer and sends the documented request shape", async () => {
  const before = mock.requests.length;
  const r = await sse(ask([{ role: "user", content: "상대 게임 플랜 요약" }]));
  assert.equal(r.status, 200);
  assert.deepEqual(r.events.map((e) => e.event).filter((e, i, a) => a.indexOf(e) === i), ["status", "thinking", "delta", "done"]);
  assert.match(textOf(r.events), /team: \*\*Red Lynx\*\*/);
  assert.match(textOf(r.events), /language: Korean/);
  const done = r.events.at(-1).data;
  assert.equal(done.stop_reason, "end_turn");
  assert.deepEqual(done.content.map((b) => b.type), ["thinking", "text"]);
  assert.ok(done.usage.output_tokens > 0);

  const req = mock.requests[before];
  assert.equal(req.headers.authorization, "Bearer test-key", "SDK 1.x sends API keys as a bearer token");
  assert.ok(!Object.keys(req.headers).some((h) => h.startsWith("x-air") || h.includes("proxy")), "no injected headers reach the API");
  assert.match(req.headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  const b = req.body;
  assert.equal(b.model, "claude-opus-5-5");
  assert.equal(b.max_tokens, 64000);
  assert.equal(b.stream, true);
  assert.deepEqual(b.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(b.output_config, { effort: "medium" });
  assert.deepEqual(b.cache_control, { type: "ephemeral" });
  assert.equal(b.fallbacks, "default");
  // Cache layout: static prompt and on-screen context each end with a breakpoint; the question and the
  // language line come after them so every first question about a screen shares the cached prefix.
  assert.equal(b.system.length, 1);
  assert.match(b.system[0].text, /ARGUS Assist/);
  assert.match(b.system[0].text, /Length: at most 250 words/);
  assert.deepEqual(b.system[0].cache_control, { type: "ephemeral" });
  const blocks = [
    { type: "text", text: `<argus_context tab="macro">\n${JSON.stringify(ctx)}\n</argus_context>` },
    { type: "text", text: "상대 게임 플랜 요약" },
    { type: "text", text: "Reply in Korean, at most 700 characters unless asked for more." },
  ];
  assert.deepEqual(b.messages, [{ role: "user", content: [{ ...blocks[0], cache_control: { type: "ephemeral" } }, blocks[1], blocks[2]] }]);
  assert.deepEqual(done.user_content, blocks, "returned for replay, without the cache marker");
  assert.ok(!("betas" in b), "betas travel as a header, not in the body");
});

test("multi-turn replays the earlier assistant content blocks unchanged", async () => {
  const first = await sse(ask([{ role: "user", content: "q1" }]));
  const { content, user_content } = first.events.at(-1).data;
  const before = mock.requests.length;
  const second = await sse(ask([{ role: "user", content: user_content }, { role: "assistant", content }, { role: "user", content: "q2" }], { effort: "high" }));
  assert.match(textOf(second.events), /messages received: 3/);
  const sent = mock.requests[before].body;
  assert.deepEqual(sent.messages[1].content, content, "thinking block (with signature) and text echoed as received");
  assert.ok(sent.messages[1].content[0].signature.startsWith("sig-"));
  assert.deepEqual(sent.output_config, { effort: "high" });
});

test("follow-ups stay valid after the screen or the language changed (append-only history)", async () => {
  // The browser's bookkeeping: the sent user turn and the answer are replayed exactly as returned.
  const history = [];
  const turn = async (question, context, lang) => {
    const before = mock.requests.length;
    const r = await sse({ tab: "draft", lang, effort: "medium", context, messages: [...history, { role: "user", content: question }] });
    const last = r.events.at(-1);
    assert.equal(last?.event, "done", `${question}: ${JSON.stringify(last?.data ?? r.json)}`);
    history.push({ role: "user", content: last.data.user_content ?? question }, { role: "assistant", content: last.data.content });
    return { body: mock.requests[before].body, text: textOf(r.events) };
  };
  const a = await turn("q1", { team: "Red Lynx", step: 7 }, "en");
  const b = await turn("q2", { team: "Team Azure", step: 8 }, "en"); // a pick was made, another team on screen
  const c = await turn("q3", { team: "Team Azure", step: 8 }, "ko"); // only the language changed
  assert.match(b.text, /team: \*\*Team Azure\*\*/, "the model sees the new screen");
  assert.match(c.text, /language: Korean/);
  for (const [x, y] of [[a, b], [b, c]]) assert.deepEqual(y.body.system, x.body.system, "the system prompt never changes in a conversation");
  const sent = JSON.stringify(c.body.messages);
  assert.equal(sent.split("<argus_context").length - 1, 2, "an unchanged screen is not sent again");
});

test("refusal is reported and carries no content for the history", async () => {
  const r = await sse(ask([{ role: "user", content: "[[refuse]]" }]));
  const last = r.events.at(-1);
  assert.equal(last.event, "refusal");
  assert.equal(last.data.category, "cyber");
  assert.ok(!r.events.some((e) => e.event === "done"));
});

test("fallback block is surfaced as a notice", async () => {
  const r = await sse(ask([{ role: "user", content: "[[fallback]]" }]));
  const n = r.events.find((e) => e.event === "notice");
  assert.deepEqual(n.data, { kind: "fallback", from: "claude-opus-5-5", to: "claude-opus-4-8" });
  assert.equal(r.events.at(-1).data.model, "claude-opus-4-8");
  assert.deepEqual(r.events.at(-1).data.content.map((b) => b.type), ["fallback", "thinking", "text"]);
});

test("API errors map to typed kinds", async () => {
  const a = await sse(ask([{ role: "user", content: "[[error429]]" }]));
  assert.deepEqual([a.events.at(-1).event, a.events.at(-1).data.kind, a.events.at(-1).data.status], ["error", "rate_limit", 429]);
  const b = await sse(ask([{ role: "user", content: "[[error401]]" }]));
  assert.equal(b.events.at(-1).data.kind, "auth");
});

test("stopping in the browser aborts the upstream request", async () => {
  const before = mock.requests.length;
  const ctl = new AbortController();
  const res = await fetch(`${BASE}/api/assist`, { method: "POST", headers: json, body: JSON.stringify(ask([{ role: "user", content: "[[slow]]" }])), signal: ctl.signal });
  const reader = res.body.getReader();
  await reader.read(); // first event arrived
  ctl.abort();
  await new Promise((r) => setTimeout(r, 600));
  const rec = mock.requests[before];
  assert.equal(rec.aborted, true, "upstream stream was cut");
  assert.equal(rec.completed, false);
});

test("rejects cross-site, DNS-rebinding, non-JSON and oversized requests", async () => {
  const body = JSON.stringify(ask([{ role: "user", content: "hi" }]));
  const post = (headers, b = body) => fetch(`${BASE}/api/assist`, { method: "POST", headers, body: b });
  assert.equal((await post({ "content-type": "application/json", origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ "content-type": "application/json", "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post({ "content-type": "text/plain", origin: BASE })).status, 415, "simple (no-preflight) requests are refused");
  const test = await fetch(`${BASE}/api/settings/test`, { method: "POST", headers: { "content-type": "text/plain", origin: BASE }, body: '{"deep":true}' });
  assert.equal(test.status, 415, "nor may a form start a paid test of the key");
  // DNS rebinding: a foreign hostname resolving to 127.0.0.1 arrives with its own Host header.
  const rebind = await new Promise((resolve) => {
    const r = require_http().request({ host: "127.0.0.1", port: PORT, path: "/api/assist", method: "POST", headers: { host: `evil.example:${PORT}`, "content-type": "application/json" } }, (res) => resolve(res.statusCode));
    r.on("error", () => resolve("socket error"));
    r.end(body);
  });
  assert.equal(rebind, 403);
  const blob = (kb) => JSON.stringify({ ...ask([{ role: "user", content: "x" }]), context: { blob: "x".repeat(kb * 1024) } });
  const big = await post(json, blob(2100));
  assert.deepEqual([big.status, (await big.json()).kind], [413, "too_long"]);
  assert.equal((await post(json, blob(600))).status, 400, "one context is limited on its own");
  assert.equal((await fetch(`${BASE}/api/assist`)).status, 405);
});

test("validates tabs, roles and sizes", async () => {
  const bad = async (b) => (await sse(b)).status;
  assert.equal(await bad(ask([{ role: "user", content: "x" }], { tab: "shop" })), 400);
  assert.equal(await bad(ask([{ role: "assistant", content: [{ type: "text", text: "x" }] }])), 400);
  assert.equal(await bad(ask([{ role: "user", content: [{ type: "text", text: "x" }] }, { role: "assistant", content: "plain string" }, { role: "user", content: "y" }])), 400);
  assert.equal(await bad(ask([{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "text", text: "a" }] }])), 400, "must end with user");
  const answer = { role: "assistant", content: [{ type: "text", text: "a" }] };
  for (const content of ["rebuilt from text", [], [{ type: "image", source: {} }], [{ type: "text", text: "" }]]) {
    const r = await sse(ask([{ role: "user", content }, answer, { role: "user", content: "y" }]));
    assert.deepEqual([r.status, /user_content/.test(r.json?.error)], [400, true], `earlier user turns must be replayed as returned: ${JSON.stringify(content)}`);
  }
  assert.equal(await bad(ask([{ role: "user", content: "x".repeat(8001) }])), 400);
  assert.equal(await bad(ask([{ role: "user", content: "x" }], { effort: "max" })), 400);
  // Question 21 of a conversation (41 messages) used to fail; the end is announced as such.
  const talk = (n) => ask(Array.from({ length: n }, (_, i) => (i % 2 ? answer : { role: "user", content: i === n - 1 ? "q" : [{ type: "text", text: "q" }] })));
  assert.equal(validateAssist(talk(41)).question, "q");
  const long = await sse(talk(201));
  assert.deepEqual([long.status, long.json.kind], [400, "too_long"]);
});

// ------------------------------------------------------------------ scenarios

const scen = (extra = {}) => ({ lang: "en", effort: "medium", count: 3, intent: "", context: { opponent_team: "Red Lynx", opponent: { gank_share: [0.69, 0.13, 0.13] } }, ...extra });
async function sseAt(url, body, headers = json) {
  const res = await fetch(`${BASE}${url}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.headers.get("content-type")?.startsWith("text/event-stream")) return { status: res.status, json: await res.json(), events: [] };
  const events = [];
  for (const chunk of (await res.text()).split("\n\n")) {
    const ev = /^event: (\w+)\ndata: (.*)$/s.exec(chunk.trim());
    if (ev) events.push({ event: ev[1], data: JSON.parse(ev[2]) });
  }
  return { status: res.status, events };
}

test("scenarios: structured output request shape and validated result", async () => {
  const before = mock.requests.length;
  const r = await sseAt("/api/scenarios", scen({ lang: "ko", count: 2, intent: "봇 중심으로" }));
  const done = r.events.at(-1);
  assert.equal(done.event, "done", JSON.stringify(r.events.at(-1)));
  assert.equal(done.data.scenarios.length, 2);
  assert.match(done.data.scenarios[0].title, /시나리오 1 vs Red Lynx/);
  assert.match(done.data.scenarios[0].summary, /intent received/);
  assert.deepEqual(Object.keys(done.data.scenarios[0].plan).sort(), ["first_gank", "gank_timing", "jungle_focus", "jungle_start", "lane_swap", "late_formation", "level1", "objective_focus", "tempo", "vision"]);
  const b = mock.requests[before].body;
  assert.equal(b.model, "claude-opus-5-5");
  assert.equal(b.output_config.effort, "medium");
  assert.equal(b.output_config.format.type, "json_schema");
  const plan = b.output_config.format.schema.properties.scenarios.items.properties.plan;
  assert.equal(plan.additionalProperties, false);
  assert.deepEqual(plan.properties.late_formation.enum, ["one_three_one", "one_four", "grouped"]);
  assert.equal(b.fallbacks, "default");
  assert.equal(b.system[2].text, "Write all text in Korean, also when the coaches' intent is written in another language.");
  assert.deepEqual(b.system[1].cache_control, { type: "ephemeral" });
  assert.match(b.messages[0].content, /Generate 2 distinct scenarios[\s\S]*봇 중심으로/);
});

test("scenarios: broken JSON, truncation and bad input are reported", async () => {
  const bad = await sseAt("/api/scenarios", scen({ intent: "[[badjson]]" }));
  assert.deepEqual([bad.events.at(-1).event, bad.events.at(-1).data.kind], ["error", "invalid_output"]);
  const cut = await sseAt("/api/scenarios", scen({ intent: "[[truncate]]" }));
  assert.equal(cut.events.at(-1).data.kind, "truncated");
  assert.equal((await sseAt("/api/scenarios", scen({ count: 9 }))).status, 400);
  assert.equal((await sseAt("/api/scenarios", scen({ intent: "x".repeat(1001) }))).status, 400);
  assert.equal((await sseAt("/api/scenarios", scen(), { "content-type": "application/json", origin: "https://evil.example" })).status, 403);
});

const plan = (title) => ({ title, summary: "Punish their first gank.", phases: [{ goal: "Start", actions: ["ward river", "track Lee Sin"] }], win_conditions: ["early lead"], risks: [], opponent_response: "", evidence: ["10 of 16 games"] });

test("translate: plans written in the other language, the same structure back", async () => {
  const before = mock.requests.length;
  const r = await sseAt("/api/translate", { lang: "ko", scenarios: [plan("Punish the gank"), plan("Split")], names: { "Lee Sin": "리 신" } });
  const done = r.events.at(-1);
  assert.equal(done.event, "done");
  assert.equal(done.data.scenarios.length, 2);
  assert.equal(done.data.scenarios[0].title, "번역: Punish the gank");
  assert.deepEqual(done.data.scenarios[1].phases[0].actions, ["번역: ward river", "번역: track Lee Sin"]);
  assert.deepEqual([done.data.scenarios[0].risks, done.data.scenarios[0].opponent_response], [[], ""]);
  const b = mock.requests[before].body;
  assert.equal(b.output_config.effort, "low");
  assert.equal(b.output_config.format.type, "json_schema");
  assert.equal(b.system.at(-1).text, "Translate into Korean.");
  assert.match(b.messages[0].content, /"champion_names_ko":\{"Lee Sin":"리 신"\}/);
});

test("translate: a reply of another structure and bad input are refused", async () => {
  const bad = await sseAt("/api/translate", { lang: "en", scenarios: [plan("[[badjson]] a"), plan("b")] });
  assert.deepEqual([bad.events.at(-1).event, bad.events.at(-1).data.kind], ["error", "invalid_output"]);
  assert.equal((await sseAt("/api/translate", { lang: "fr", scenarios: [plan("a")] })).status, 400);
  assert.equal((await sseAt("/api/translate", { lang: "en", scenarios: [] })).status, 400);
  assert.equal((await sseAt("/api/translate", { lang: "en", scenarios: Array(11).fill(plan("a")) })).status, 400);
  assert.equal((await sseAt("/api/translate", { lang: "en", scenarios: [{ title: "a" }] })).status, 400);
  assert.equal((await sseAt("/api/translate", { lang: "en", scenarios: [plan("a")] }, { "content-type": "application/json", origin: "https://evil.example" })).status, 403);
});

test("assist accepts the new scenario and simulation tabs", async () => {
  for (const tab of ["scenarios", "simulate"]) {
    const r = await sse({ tab, lang: "en", effort: "low", context: { x: 1 }, messages: [{ role: "user", content: "explain" }] });
    assert.equal(r.events.at(-1).event, "done", tab);
  }
});

import { createRequire } from "node:module";
function require_http() {
  return createRequire(import.meta.url)("node:http");
}

// ------------------------------------------------------------------ settings (API key from the UI)

const getSettings = async () => (await fetch(`${BASE}/api/settings`, { headers: { origin: BASE } })).json();
const postSettings = (body, headers = json) => fetch(`${BASE}/api/settings`, { method: "POST", headers, body: JSON.stringify(body) });
const testKey = async () => (await fetch(`${BASE}/api/settings/test`, { method: "POST", headers: json, body: "{}" })).json();

test("settings: environment key reported, never echoed", async () => {
  const s = await getSettings();
  assert.equal(s.credentials, "ANTHROPIC_API_KEY");
  assert.equal(s.key_hint, null);
  assert.equal(s.model, "claude-opus-5-5");
  assert.deepEqual(s.models, ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.doesNotMatch(JSON.stringify(s), /test-key/);
});

test("settings: bad input and cross-origin are rejected", async () => {
  for (const body of [{ api_key: "short" }, { api_key: "has spaces in the key 0123456789" }, { api_key: 42 }, { model: "gpt-4" }, { model: "toString" }, { model: "__proto__" }, { remember: "yes" }, []]) {
    const r = await postSettings(body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  const x = await postSettings({ model: "claude-haiku-5-5" }, { "content-type": "application/json", origin: "http://evil.example" });
  assert.equal(x.status, 403);
  const t = await postSettings({ model: "claude-haiku-5-5" }, { "content-type": "text/plain", origin: BASE });
  assert.equal(t.status, 415);
  assert.equal((await getSettings()).model, "claude-opus-5-5", "nothing changed");
});

test("settings: a key from the UI is used, remembered on disk only when asked, and removable", async () => {
  const KEY = "sk-ant-ui-0123456789-abcd";
  let r = await postSettings({ api_key: `  ${KEY} `, model: "claude-haiku-5-5", remember: false });
  assert.equal(r.status, 200);
  let s = await r.json();
  assert.equal(s.credentials, "settings");
  assert.equal(s.key_hint, "sk-ant-…abcd");
  assert.doesNotMatch(JSON.stringify(s), /0123456789/);
  assert.equal(existsSync(LOCAL), false, "not written without remember");

  // The assist call now goes out with the UI key and the chosen model (no fallback for Haiku).
  const n0 = mock.requests.length;
  const a = await sse(ask([{ role: "user", content: "hello" }]));
  assert.ok(a.events.some((e) => e.event === "done"));
  const sent = mock.requests[n0];
  assert.equal(sent.body.model, "claude-haiku-5-5");
  assert.equal(sent.body.fallbacks, undefined);
  assert.ok(sent.headers["x-api-key"] === KEY || sent.headers.authorization === `Bearer ${KEY}`, "UI key used");

  // Connection test uses the Models API (no generation).
  const ok = await testKey();
  assert.deepEqual([ok.ok, ok.model], [true, "claude-haiku-5-5"]);
  assert.equal(mock.modelRequests.at(-1).key, KEY);

  r = await postSettings({ remember: true });
  s = await r.json();
  assert.equal(s.remembered, true);
  assert.deepEqual(JSON.parse(readFileSync(LOCAL, "utf8")), { api_key: KEY, model: "claude-haiku-5-5", budget_usd: null });

  // A rejected key is reported, not thrown.
  await postSettings({ api_key: "bad-key-0123456789abcdef" });
  const bad = await testKey();
  assert.equal(bad.ok, false);
  assert.equal(bad.kind, "auth");

  // Remove: back to the environment key, file deleted, Opus with fallback again.
  r = await postSettings({ api_key: null, remember: false, model: "claude-opus-5-5" });
  s = await r.json();
  assert.equal(s.credentials, "ANTHROPIC_API_KEY");
  assert.equal(s.key_hint, null);
  assert.equal(existsSync(LOCAL), false);
  const n1 = mock.requests.length;
  await sse(ask([{ role: "user", content: "again" }]));
  assert.equal(mock.requests[n1].body.model, "claude-opus-5-5");
  assert.equal(mock.requests[n1].body.fallbacks, "default");
  assert.equal(mock.requests[n1].headers["x-api-key"] ?? mock.requests[n1].headers.authorization?.replace("Bearer ", ""), "test-key");
});

// ------------------------------------------------------------------ cost, budget, streaming scenarios, deep test

test("answers carry an estimated cost and the session total", async () => {
  const r = await sse(ask([{ role: "user", content: "cost please" }]));
  const done = r.events.find((e) => e.event === "done");
  // mock usage: 1200 in + 87 out (+ cache tokens) at Opus 5.5 list prices
  assert.ok(done.data.usage.cost_usd > 0 && done.data.usage.cost_usd < 0.05, String(done.data.usage.cost_usd));
  assert.ok(done.data.usage.session_usd >= done.data.usage.cost_usd);
  const thinking = r.events.filter((e) => e.event === "thinking").map((e) => e.data.text).join("");
  assert.equal(thinking, "Weighing the scouting numbers. Checking sample sizes.");
});

test("budget: requests stop at the limit until it is raised or the counter is reset", async () => {
  let s = await (await postSettings({ budget_usd: 0.01 })).json();
  assert.equal(s.budget_usd, 0.01);
  assert.ok(s.spend_usd > 0.01, "earlier tests already spent more than a cent");
  const blocked = await sse(ask([{ role: "user", content: "over budget" }]));
  assert.equal(blocked.status, 402);
  assert.equal(blocked.json.kind, "budget");
  const n = mock.requests.length;
  const sc = await sseAt("/api/scenarios", scen({}));
  assert.equal(sc.status, 402);
  assert.equal(mock.requests.length, n, "nothing was sent upstream");
  s = await (await postSettings({ reset_spend: true })).json();
  assert.equal(s.spend_usd, 0);
  assert.equal(s.spend_requests, 0);
  const ok = await sse(ask([{ role: "user", content: "after reset" }]));
  assert.ok(ok.events.some((e) => e.event === "done"));
  for (const bad of [{ budget_usd: 0 }, { budget_usd: -1 }, { budget_usd: "5" }, { reset_spend: false }]) assert.equal((await postSettings(bad)).status, 400, JSON.stringify(bad));
  s = await (await postSettings({ budget_usd: null })).json();
  assert.equal(s.budget_usd, null);
});

test("budget: a stopped answer still counts (it is billed up to the stop)", async () => {
  for (const [url, body] of [["/api/assist", ask([{ role: "user", content: "[[slow]] stop me" }])], ["/api/scenarios", scen({ intent: "[[slow]]" })]]) {
    assert.equal((await postSettings({ reset_spend: true, budget_usd: 0.01 })).status, 200);
    // Each stopped answer costs at least its input: 1200 tokens on Opus 5.5 = $0.0048, so three pass one cent.
    for (let n = 1; n <= 3; n++) {
      if (n === 3) await postSettings({ budget_usd: 1 }); // two may already have reached the limit
      const ctl = new AbortController();
      const res = await fetch(`${BASE}${url}`, { method: "POST", headers: json, body: JSON.stringify(body), signal: ctl.signal });
      assert.equal(res.status, 200, `${url} #${n}`);
      await res.body.getReader().read();
      ctl.abort();
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(mock.requests.at(-1).aborted, true, `${url}: upstream cut`);
      const s = await getSettings();
      assert.equal(s.spend_requests, n, `${url}: counted`);
      assert.ok(s.spend_usd >= n * 0.0048 && s.spend_usd < n * 0.02, `${url}: $${s.spend_usd} after ${n}`);
    }
    await postSettings({ budget_usd: 0.01 });
    assert.equal((await sse(ask([{ role: "user", content: "next" }]))).status, 402, `${url}: stopping does not get around the budget`);
  }
  await postSettings({ reset_spend: true, budget_usd: null });
});

test("a request the API rejected costs nothing", async () => {
  await postSettings({ reset_spend: true });
  await sse(ask([{ role: "user", content: "[[error429]]" }]));
  const s = await getSettings();
  assert.deepEqual([s.spend_usd, s.spend_requests], [0, 0]);
});

test("usage meter: estimates only until the API reports the real output", () => {
  const m = new UsageMeter("claude-opus-5-5");
  assert.equal(m.started, false);
  m.add({ type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 1 } } });
  m.add({ type: "content_block_delta", delta: { type: "text_delta", text: "abcdef" } });
  m.add({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "한국어" } });
  m.add({ type: "content_block_delta", delta: { type: "signature_delta", signature: "x".repeat(900) } });
  assert.deepEqual(m.partial(), { input_tokens: 100, output_tokens: 5 });
  m.add({ type: "content_block_start", content_block: { type: "fallback", to: { model: "claude-opus-5" } } });
  assert.equal(m.model, "claude-opus-5", "priced as the model that answers");
  m.add({ type: "message_delta", usage: { output_tokens: 3, input_tokens: null } });
  assert.deepEqual(m.partial(), { input_tokens: 100, output_tokens: 3 });
});

test("scenarios stream one by one before the final validated list", async () => {
  const r = await sseAt("/api/scenarios", scen({ count: 3 }));
  const each = r.events.filter((e) => e.event === "scenario");
  const done = r.events.find((e) => e.event === "done");
  assert.deepEqual(each.map((e) => e.data.index), [0, 1, 2]);
  assert.deepEqual(each.map((e) => e.data.scenario), done.data.scenarios, "streamed scenarios equal the final ones");
  assert.ok(r.events.findIndex((e) => e.event === "scenario") < r.events.findIndex((e) => e.event === "done"));
  assert.ok(done.data.usage.cost_usd > 0);
});

test("settings deep test: a real tiny call, and structured outputs being unavailable is reported", async () => {
  const deep = async () => (await fetch(`${BASE}/api/settings/test`, { method: "POST", headers: json, body: JSON.stringify({ deep: true }) })).json();
  const n = mock.requests.length;
  const ok = await deep();
  assert.deepEqual([ok.ok, ok.deep, ok.structured], [true, true, true]);
  assert.ok(ok.cost_usd > 0);
  const sent = mock.requests[n].body;
  assert.equal(sent.output_config.format.type, "json_schema");
  assert.equal(sent.output_config.effort, "low");
  assert.deepEqual([sent.stream, sent.fallbacks, sent.thinking.display], [true, "default", "summarized"], "asked the same way as a real question");
  mock.flags.rejectStructured = true;
  try {
    const bad = await deep();
    assert.equal(bad.ok, false);
    assert.equal(bad.kind, "structured");
  } finally {
    mock.flags.rejectStructured = false;
  }
  const quick = await testKey();
  assert.equal(quick.deep, undefined, "the quick test still makes no generation call");
});

// ------------------------------------------------------------------ a fallback in mid-answer, broken streams, several at once

const scenariosOf = async (intent, count = 3) => {
  const res = await fetch(`${BASE}/api/scenarios`, { method: "POST", headers: json, body: JSON.stringify({ lang: "en", effort: "low", count, intent, context: { opponent_team: "Red Lynx" } }) });
  return (await res.text()).split("\n\n").map((c) => /^event: (\w+)\ndata: (.*)$/s.exec(c.trim())).filter(Boolean).map((m) => ({ event: m[1], data: JSON.parse(m[2]) }));
};
const spent = async () => (await (await fetch(`${BASE}/api/settings`, { headers: json })).json()).spend_usd;

test("scenarios: a fallback model writes on in mid-answer, and every attempt is paid for", async () => {
  const before = await spent();
  const events = await scenariosOf("[[midfallback]]");
  const done = events.find((e) => e.event === "done");
  assert.ok(done, JSON.stringify(events.at(-1)));
  assert.equal(done.data.scenarios.length, 3);
  assert.equal(events.filter((e) => e.event === "scenario").length, 3, "what was shown stays");
  assert.equal(events.some((e) => e.event === "reset"), false);
  const want = costUsd({ input_tokens: 1000, output_tokens: 500 }, "claude-opus-5-5") + costUsd({ input_tokens: 1000, output_tokens: 900 }, "claude-opus-4-8");
  assert.ok(Math.abs(done.data.usage.cost_usd - want) < 1e-9 && Math.abs((await spent()) - before - want) < 2e-5, `${done.data.usage.cost_usd} vs ${want}`);
  assert.deepEqual([done.data.usage.input_tokens, done.data.usage.output_tokens], [2000, 1400]);
});

test("scenarios: a fallback model that starts over is understood, too", async () => {
  const events = await scenariosOf("[[midfallback]] [[restart]]");
  assert.equal(events.at(-1).event, "done", JSON.stringify(events.at(-1)));
  assert.equal(events.at(-1).data.scenarios.length, 3);
  assert.equal(events.at(-2).event, "reset", "the half shown before is withdrawn");
});

test("a conversation goes on after a fallback in mid-answer", async () => {
  const first = await sse(ask([{ role: "user", content: "[[midfallback]]" }]));
  const done = first.events.at(-1);
  assert.deepEqual(done.data.content.map((b) => b.type), ["thinking", "text", "fallback", "thinking", "text"]);
  const next = await sse(ask([{ role: "user", content: done.data.user_content }, { role: "assistant", content: done.data.content }, { role: "user", content: "and then?" }]));
  assert.equal(next.events.at(-1).event, "done", JSON.stringify(next.events.at(-1)));
  assert.deepEqual(mock.requests.at(-1).body.messages[1].content.map((b) => b.type), ["text", "fallback", "thinking", "text"]);
});

test("earlier turns for Claude: no foreign blocks, no empty text", () => {
  const turn = (content) => forClaude([{ role: "assistant", content }])[0].content;
  assert.deepEqual(turn([{ type: "text", text: "a" }]), [{ type: "text", text: "a" }]);
  const cut = turn([{ type: "text", text: "" }, { type: "replay", provider: "openai", items: [] }]);
  assert.equal(cut.length, 1);
  assert.ok(cut[0].text.length > 0);
  const own = [{ type: "thinking", signature: "s" }, { type: "text", text: "a" }];
  assert.deepEqual(turn(own), own);
});

test("an answer that breaks in the middle is named for what it is", async () => {
  for (const [marker, kind] of [["[[overloaded]]", "server"], ["[[dropped]]", "network"]]) {
    const r = await sse(ask([{ role: "user", content: marker }]));
    assert.deepEqual([r.events.at(-1).event, r.events.at(-1).data.kind], ["error", kind], JSON.stringify(r.events.at(-1)));
    assert.ok(textOf(r.events).length > 0);
  }
});

test("budget: several questions at once cannot pass it together", async () => {
  await postSettings({ reset_spend: true, budget_usd: 0.01 });
  try {
    const all = await Promise.all(Array.from({ length: 8 }, () => sse(ask([{ role: "user", content: "[[slow]]" }]))));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 402, 402, 402, 402, 402, 402, 402]);
    await postSettings({ reset_spend: true, budget_usd: 5 });
    const two = await Promise.all([1, 2].map(() => sse(ask([{ role: "user", content: "hi" }]))));
    assert.deepEqual(two.map((r) => r.status), [200, 200], "a budget with room lets both through");
    await postSettings({ reset_spend: true, budget_usd: 0.1 });
    assert.equal((await sse(ask([{ role: "user", content: "hi" }]))).status, 200, "nothing stays reserved");
  } finally {
    await postSettings({ reset_spend: true, budget_usd: null });
  }
});

test("cost: one attempt or several", () => {
  const u = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  assert.equal(billed(u, "claude-opus-5-5").cost, costUsd(u, "claude-opus-5-5"));
  assert.equal(billed({ ...u, iterations: [{ type: "message", model: "claude-opus-5-5", ...u }] }, "claude-opus-5-5").cost, costUsd(u, "claude-opus-5-5"));
  assert.equal(billed(undefined, "claude-opus-5-5").cost, 0);
});

test("a JSON body that is no object is answered", async () => {
  for (const url of ["/api/assist", "/api/scenarios", "/api/settings"]) assert.equal((await fetch(`${BASE}${url}`, { method: "POST", headers: json, body: "null" })).status, 400);
});
