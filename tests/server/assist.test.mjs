// node --test tests/server/assist.test.mjs
// Runs the real ARGUS server against the local mock API: no network, no API spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock_anthropic.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
const LOCAL = path.join(ROOT, "target/test-argus-local.json");
let mock, proc;

before(async () => {
  mock = await startMock();
  rmSync(LOCAL, { force: true });
  const env = { ...process.env, PORT: String(PORT), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "test-key", ARGUS_LOCAL_CONFIG: LOCAL };
  // Never let tests pick up a real credential, proxy or injected header from the shell
  // (an IDE agent shell can carry ANTHROPIC_AUTH_TOKEN / ANTHROPIC_CUSTOM_HEADERS).
  for (const k of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE"]) delete env[k];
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
  // Cache layout: static prompt and on-screen context each end with a breakpoint; the language line
  // comes after them so EN/KO share the cached prefix.
  assert.equal(b.system.length, 3);
  assert.match(b.system[0].text, /ARGUS Assist/);
  assert.match(b.system[0].text, /Length: about 120-250 words/);
  assert.deepEqual(b.system[0].cache_control, { type: "ephemeral" });
  assert.match(b.system[1].text, /<argus_context tab="macro">/);
  assert.ok(b.system[1].text.includes(JSON.stringify(ctx)));
  assert.deepEqual(b.system[1].cache_control, { type: "ephemeral" });
  assert.equal(b.system[2].text, "Reply in Korean.");
  assert.equal(b.system[2].cache_control, undefined);
  assert.deepEqual(b.messages, [{ role: "user", content: "상대 게임 플랜 요약" }]);
  assert.ok(!("betas" in b), "betas travel as a header, not in the body");
});

test("multi-turn replays the earlier assistant content blocks unchanged", async () => {
  const first = await sse(ask([{ role: "user", content: "q1" }]));
  const content = first.events.at(-1).data.content;
  const before = mock.requests.length;
  const second = await sse(ask([{ role: "user", content: "q1" }, { role: "assistant", content }, { role: "user", content: "q2" }], { effort: "high" }));
  assert.match(textOf(second.events), /messages received: 3/);
  const sent = mock.requests[before].body;
  assert.deepEqual(sent.messages[1].content, content, "thinking block (with signature) and text echoed as received");
  assert.ok(sent.messages[1].content[0].signature.startsWith("sig-"));
  assert.deepEqual(sent.output_config, { effort: "high" });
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
  // DNS rebinding: a foreign hostname resolving to 127.0.0.1 arrives with its own Host header.
  const rebind = await new Promise((resolve) => {
    const r = require_http().request({ host: "127.0.0.1", port: PORT, path: "/api/assist", method: "POST", headers: { host: `evil.example:${PORT}`, "content-type": "application/json" } }, (res) => resolve(res.statusCode));
    r.on("error", () => resolve("socket error"));
    r.end(body);
  });
  assert.equal(rebind, 403);
  assert.equal((await post(json, JSON.stringify({ ...ask([{ role: "user", content: "x" }]), context: { blob: "x".repeat(600 * 1024) } }))).status, 413);
  assert.equal((await fetch(`${BASE}/api/assist`)).status, 405);
});

test("validates tabs, roles and sizes", async () => {
  const bad = async (b) => (await sse(b)).status;
  assert.equal(await bad(ask([{ role: "user", content: "x" }], { tab: "shop" })), 400);
  assert.equal(await bad(ask([{ role: "assistant", content: [{ type: "text", text: "x" }] }])), 400);
  assert.equal(await bad(ask([{ role: "user", content: "x" }, { role: "assistant", content: "plain string" }, { role: "user", content: "y" }])), 400);
  assert.equal(await bad(ask([{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "text", text: "a" }] }])), 400, "must end with user");
  assert.equal(await bad(ask([{ role: "user", content: "x".repeat(8001) }])), 400);
  assert.equal(await bad(ask([{ role: "user", content: "x" }], { effort: "max" })), 400);
  assert.equal(await bad(ask(Array.from({ length: 41 }, (_, i) => (i % 2 ? { role: "assistant", content: [{ type: "text", text: "a" }] } : { role: "user", content: "q" })))), 400);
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
  assert.equal(b.system[2].text, "Write all text in Korean.");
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
  for (const body of [{ api_key: "short" }, { api_key: "has spaces in the key 0123456789" }, { api_key: 42 }, { model: "gpt-4" }, { remember: "yes" }, []]) {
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
  assert.notEqual(sent.stream, true);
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
