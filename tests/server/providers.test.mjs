// node --test tests/server/providers.test.mjs
// OpenAI and Gemini through the real ARGUS server, against local stand-ins: no network, no keys, no cost.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { startServer, ROOT } from "../web/cdp.mjs";
import { startMock } from "./mock_anthropic.mjs";
import { startProviders } from "./mock_providers.mjs";
import { MODELS, openaiInput, providerError, sseJson } from "../../server/providers.mjs";
import { costUsd, PRICES } from "../../server/pricing.mjs";

const PORT = 18766;
const BASE = `http://127.0.0.1:${PORT}`;
const LOCAL = path.join(ROOT, "target/test-argus-providers.json");
const KEYS = { openai: "sk-proj-test-0123456789-open", gemini: "AIza-test-0123456789-gemi" };
const json = { "content-type": "application/json", origin: BASE };
let mock, claude, proc;

before(async () => {
  rmSync(LOCAL, { force: true });
  [mock, claude] = [await startProviders(), await startMock()];
  proc = await startServer(PORT, { ARGUS_LOCAL_CONFIG: LOCAL, OPENAI_BASE_URL: `http://127.0.0.1:${mock.port}/v1/`, GEMINI_BASE_URL: `http://127.0.0.1:${mock.port}/v1beta`, ANTHROPIC_BASE_URL: `http://127.0.0.1:${claude.port}`, ANTHROPIC_API_KEY: "claude-env-key-0123456789" });
  proc.removeAllListeners("exit");
});
after(() => {
  proc?.kill();
  mock?.server.close();
  claude?.server.close();
});

const set = async (body) => {
  const r = await fetch(`${BASE}/api/settings`, { method: "POST", headers: json, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
const check = async (body = {}) => (await fetch(`${BASE}/api/settings/test`, { method: "POST", headers: json, body: JSON.stringify(body) })).json();
async function call(url, body, signal) {
  const res = await fetch(`${BASE}${url}`, { method: "POST", headers: json, body: JSON.stringify(body), signal });
  if (!res.headers.get("content-type")?.startsWith("text/event-stream")) return { status: res.status, json: await res.json(), events: [] };
  const events = (await res.text()).split("\n\n").map((c) => /^event: (\w+)\ndata: (.*)$/s.exec(c.trim())).filter(Boolean).map((m) => ({ event: m[1], data: JSON.parse(m[2]) }));
  const of = (n) => events.filter((e) => e.event === n).map((e) => e.data);
  return { status: res.status, events, of, text: of("delta").map((d) => d.text).join(""), last: events.at(-1) };
}
const ask = (messages, extra = {}) => ({ tab: "macro", lang: "en", effort: "low", context: { team: "Red Lynx" }, messages, ...extra });
const q = (content) => ({ role: "user", content });
const turns = (r, question) => [{ role: "user", content: r.last.data.user_content }, { role: "assistant", content: r.last.data.content }, q(question)];
const FIRST = { openai: "gpt-6.2-sol", gemini: "gemini-4-hydrogen" };

test("every offered model has a price", () => {
  for (const m of Object.keys(MODELS)) assert.ok(PRICES[m], m);
});

test("without a key the provider is named", async () => {
  const s = await set({ model: FIRST.openai });
  assert.deepEqual([s.provider, s.credentials], ["openai", null]);
  const r = await call("/api/assist", ask([q("x")]));
  assert.deepEqual([r.status, r.json.kind], [503, "auth"]);
  assert.match(r.json.error, /OpenAI.*OPENAI_API_KEY/);
  assert.equal(mock.requests.length, 0);
});

test("keys belong to their provider", async () => {
  assert.equal((await set({ provider: "openai", model: FIRST.gemini, api_key: KEYS.openai })).status, 400, "a key must not go to another provider");
  assert.equal((await set({ provider: "toString", api_key: KEYS.openai })).status, 400);
  const s = await set({ provider: "openai", model: FIRST.openai, api_key: KEYS.openai, remember: true });
  assert.deepEqual([s.status, s.credentials, s.key_hint], [200, "settings", "sk-proj…open"]);
  const g = await set({ model: FIRST.gemini, api_key: KEYS.gemini });
  assert.deepEqual(g.providers.map((p) => [p.id, p.credentials]), [["anthropic", "ANTHROPIC_API_KEY"], ["openai", "settings"], ["gemini", "settings"]]);
  for (const k of Object.values(KEYS)) assert.ok(!JSON.stringify(g).includes(k), "keys never come back");
  assert.deepEqual(JSON.parse(readFileSync(LOCAL, "utf8")), { api_key: null, openai_api_key: KEYS.openai, gemini_api_key: KEYS.gemini, model: FIRST.gemini, budget_usd: null });
});

for (const id of ["openai", "gemini"]) {
  test(`${id}: answer, reasoning, cost`, async () => {
    await set({ model: FIRST[id] });
    const before = (await set({ reset_spend: true })).spend_usd;
    const r = await call("/api/assist", ask([q("Their plan?")], { lang: "ko", effort: "high" }));
    const sent = mock.requests.at(-1);
    assert.deepEqual([sent.provider, sent.key, sent.body.model], [id, KEYS[id], FIRST[id]]);
    assert.match(r.text, new RegExp(`### ${id} answer\\n- team: \\*\\*Red Lynx\\*\\*\\n- Korean 한국어`));
    assert.match(r.of("thinking").map((t) => t.text).join(""), id === "openai" ? /^Looking at wards\.\n\nChecking samples\.$/ : /^Looking at wards\.$/);
    assert.equal(r.of("status").length, 1);
    assert.match(id === "openai" ? sent.body.instructions : sent.body.system_instruction, /You are ARGUS Assist/);
    assert.equal(id === "openai" ? sent.body.reasoning.effort : sent.body.generation_config.thinking_level, "high");
    const u = r.last.data.usage;
    // Cached tokens are part of the reported input and cost less; reasoning is billed as output.
    assert.deepEqual([u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens], id === "openai" ? [1000, 4000, 7000, 500] : [8000, 4000, 0, 500]);
    const want = id === "openai" ? (1000 * 2 + 4000 * 0.1 + 7000 * 2.5 + 500 * 10) / 1e6 : (8000 * 1.5 + 4000 * 0.075 + 500 * 7.5) / 1e6;
    assert.ok(Math.abs(u.cost_usd - want) < 1e-5, `${u.cost_usd} vs ${want}`);
    assert.equal(before, 0);
  });

  test(`${id}: follow-ups replay the sealed reasoning, also after the screen changed`, async () => {
    const one = await call("/api/assist", ask([q("First?")]));
    const two = await call("/api/assist", ask(turns(one, "Second?"), { context: { team: "Stormbreak" }, lang: "ko" }));
    assert.equal(two.last.event, "done", JSON.stringify(two.last));
    assert.match(two.text, /Stormbreak/);
    assert.match(JSON.stringify(mock.requests.at(-1).body.input), new RegExp(`seal-${id}-`));
    const three = await call("/api/assist", ask([...turns(one, "x").slice(0, 2), ...turns(two, "Third?")], { context: { team: "Stormbreak" } }));
    assert.equal(three.last.event, "done", JSON.stringify(three.last));
  });

  test(`${id}: scenarios arrive one by one and validated`, async () => {
    const r = await call("/api/scenarios", { lang: "en", effort: "low", count: 3, intent: "", context: { opponent_team: "Red Lynx" } });
    assert.deepEqual(r.of("scenario").map((s) => [s.index, s.scenario.title]), [0, 1, 2].map((i) => [i, `${id} plan ${i + 1}`]));
    assert.equal(r.last.event, "done");
    assert.equal(r.last.data.scenarios.length, 3);
  });

  test(`${id}: refusals, limits and failures are told apart`, async () => {
    const kind = async (m) => {
      const r = await call("/api/assist", ask([q(`[[${m}]]`)]));
      return r.last.event === "error" ? r.last.data.kind : r.last.event;
    };
    assert.equal(await kind("refuse"), "refusal");
    assert.equal(await kind("block"), "refusal");
    assert.equal(await kind("error429"), "rate_limit");
    assert.equal(await kind("quota"), "quota");
    assert.equal(await kind("drop"), "network");
    assert.equal(await kind("busy"), "done", "a busy service is asked again");
    const cut = await call("/api/scenarios", { lang: "en", effort: "low", count: 1, intent: "[[cut]]", context: { a: 1 } });
    assert.equal(cut.last.data.kind, "truncated");
  });

  test(`${id}: stop ends the request and is paid for`, async () => {
    const spent = (await set({ reset_spend: true })).spend_usd;
    const ctl = new AbortController();
    const n = mock.requests.length;
    const p = call("/api/assist", ask([q("[[slow]]")]), ctl.signal).catch((e) => e.name);
    while (!mock.requests[n]) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 250));
    ctl.abort();
    assert.equal(await p, "AbortError");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(mock.requests[n].aborted, true);
    const s = await (await fetch(`${BASE}/api/settings`)).json();
    assert.ok(s.spend_usd > spent && s.spend_requests === 1, `${s.spend_usd}`);
  });

  test(`${id}: connection tests`, async () => {
    const quick = await check();
    assert.deepEqual([quick.ok, quick.model], [true, FIRST[id]]);
    const deep = await check({ deep: true });
    assert.deepEqual([deep.ok, deep.structured], [true, true], JSON.stringify(deep));
    await set({ api_key: "bad-key-0123456789-abcdef" });
    assert.deepEqual([(await check()).kind, (await call("/api/assist", ask([q("x")]))).last.data.kind], ["auth", "auth"]);
    await set({ api_key: KEYS[id] });
  });
}

test("openai: an organisation without reasoning summaries still gets answers", async () => {
  await set({ model: FIRST.openai });
  const r = await call("/api/assist", ask([q("[[unverified]]")]));
  assert.equal(r.last.event, "done", JSON.stringify(r.last));
  assert.equal("summary" in mock.requests.at(-1).body.reasoning, false);
});

test("a conversation moves between all three providers", async () => {
  let messages = [q("One?")];
  for (const model of ["claude-opus-5-5", FIRST.openai, FIRST.gemini, "claude-opus-5-5", FIRST.openai]) {
    await set({ model });
    const r = await call("/api/assist", ask(messages));
    assert.equal(r.last.event, "done", `${model}: ${JSON.stringify(r.last)}`);
    messages = [...messages.slice(0, -1), ...turns(r, "Next?")];
  }
  const seen = JSON.stringify(claude.requests.at(-1).body.messages);
  assert.doesNotMatch(seen, /replay|seal-/, "Claude gets no blocks of others");
  assert.match(seen, /openai answer/);
  assert.match(JSON.stringify(claude.requests.at(-1).headers), /claude-env-key-0123456789/);
  assert.ok(mock.requests.every((r) => r.key !== "claude-env-key-0123456789"));
});

test("removing a key removes only that one", async () => {
  const s = await set({ provider: "openai", api_key: null });
  assert.deepEqual(s.providers.map((p) => p.credentials), ["ANTHROPIC_API_KEY", null, "settings"]);
});

test("event streams may be split anywhere", async () => {
  const bytes = new TextEncoder().encode('event: a\r\ndata: {"t":"한"}\r\n\r\ndata: {"t":2}\n\ndata: [DONE]\n\n');
  for (let size = 1; size < 9; size++) {
    const body = (async function* () { for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size); })();
    const out = [];
    for await (const j of sseJson(body)) out.push(j.t);
    assert.deepEqual(out, ["한", 2], `chunks of ${size}`);
  }
});

test("prices: dated names, long prompts, unknown errors", () => {
  assert.equal(costUsd({ input_tokens: 1e5 }, "gpt-6.2-sol-2026-11-02"), 0.2);
  assert.equal(costUsd({ input_tokens: 3e5, output_tokens: 1e4 }, "gpt-6.2-sol"), 1.35, "above 272K tokens input doubles and output costs half more");
  assert.equal(providerError(500, {}).kind, "server");
  assert.equal(providerError(404, { code: "model_not_found", message: "x" }).kind, "permission");
  assert.deepEqual(openaiInput([{ role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "a" }] }]), [{ role: "assistant", content: "a" }]);
});
