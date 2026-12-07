// Live test against the real API of Claude, OpenAI or Gemini: every AI feature through the real ARGUS server, with varied
// situations, automatic quality checks, a hard budget, and optional UI-level runs and grading.
//
//   ANTHROPIC_API_KEY=... node tests/live/run.mjs [--runs 3] [--budget 3] [--model claude-opus-5-5]
//                                                 [--key-file path] [--no-ui] [--judge]
//   OPENAI_API_KEY=... node tests/live/run.mjs --model gpt-6.2-sol
//   GEMINI_API_KEY=... node tests/live/run.mjs --model gemini-4-hydrogen
//
// * Spends real money. The budget is enforced by the server's own session budget (requests stop with
//   HTTP 402 when it is reached); the optional judge (Claude Haiku 5.5, Claude models only) is capped separately at 10 %.
// * The key is read from --key-file or the variable of the model's service, passed only to the local server process,
//   and scrubbed from everything written to target/live/<timestamp>/.
// * Situations: three matchups, draft at the start / middle / end, scouting the opponent and us.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { ROOT, startServer, launchEdge } from "../web/cdp.mjs";
import { renderMarkdown } from "../../web/md.js";
import { PLAN_ENUMS } from "../../server/scenario-prompt.mjs";
import { costUsd } from "../../server/pricing.mjs";
import { knownModel, MODELS, PROVIDERS } from "../../server/providers.mjs";
import { grounding, itemCompliance, probabilityMisuse, lengthCheck, hangulShare, mentionsSynthetic } from "./quality.mjs";

// ------------------------------------------------------------------ options

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const RUNS = Number(opt("runs", 3));
const BUDGET = Number(opt("budget", 3));
const MODEL = opt("model", "claude-opus-5-5");
if (!knownModel(MODEL)) {
  console.error(`--model must be one of ${Object.keys(MODELS).join(", ")}`);
  process.exit(2);
}
const PROVIDER = MODELS[MODEL].provider;
const KEY_ENV = PROVIDERS[PROVIDER].env[0];
const UI = !argv.includes("--no-ui");
const JUDGE = argv.includes("--judge") && !argv.includes("--mock") && PROVIDER === "anthropic";
const keyFile = opt("key-file", null);
// --mock: dry run of the whole pipeline against the local mock API (free; checks the harness, not the model).
const MOCK = argv.includes("--mock");
const mock = !MOCK ? null : PROVIDER === "anthropic" ? await (await import("../server/mock_anthropic.mjs")).startMock() : await (await import("../server/mock_providers.mjs")).startProviders();
const MOCK_PATH = { anthropic: "", openai: "/v1", gemini: "/v1beta" }[PROVIDER];
const KEY = MOCK ? "mock-key-0123456789abcdef" : (keyFile ? readFileSync(keyFile, "utf8") : process.env[KEY_ENV] ?? "").trim();
if (!JUDGE && argv.includes("--judge")) console.log("--judge is ignored: it needs a Claude key and the real API");
if (!KEY) {
  console.error(`No API key: pass --key-file <path> or set ${KEY_ENV}.`);
  process.exit(2);
}
if (!(RUNS >= 1 && RUNS <= 50) || !(BUDGET > 0 && BUDGET <= 200)) {
  console.error("--runs must be 1-50 and --budget 0-200 (USD).");
  process.exit(2);
}
const scrub = (v) => JSON.parse(JSON.stringify(v ?? null).replaceAll(KEY, "<key>"));
const OUT = path.join(ROOT, "target/live", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(OUT, { recursive: true });
const PORT = 18790, CDP = 9350;
const B = `http://127.0.0.1:${PORT}`;
const H = { "content-type": "application/json", origin: B };
const log = (...a) => console.log(...a.map((x) => (typeof x === "string" ? x.replaceAll(KEY, "<key>") : x)));

// ------------------------------------------------------------------ server + settings

const server = await startServer(PORT, { [KEY_ENV]: KEY, ARGUS_LOCAL_CONFIG: path.join(ROOT, "target/live/no-save.json"), ...(mock ? { [PROVIDERS[PROVIDER].baseEnv]: `http://127.0.0.1:${mock.port}${MOCK_PATH}` } : {}) });
const serverLog = [];
server.stdout.on("data", (d) => serverLog.push(String(d).replaceAll(KEY, "<key>")));
const post = async (p, body) => (await fetch(B + p, { method: "POST", headers: H, body: JSON.stringify(body) })).json();
const settings = await post("/api/settings", { model: MODEL, budget_usd: BUDGET, remember: false });
log(`model ${settings.model} · budget $${settings.budget_usd} · runs ${RUNS} per feature · out ${path.relative(ROOT, OUT)}`);

/** Streams one SSE endpoint and records timings. */
async function sse(p, body) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 600_000);
  const r = { events: [], ms: 0, ttft: null, firstThinking: null, firstScenario: null, http: 0 };
  try {
    const res = await fetch(B + p, { method: "POST", headers: H, body: JSON.stringify(body), signal: ctl.signal });
    r.http = res.status;
    if (!res.headers.get("content-type")?.startsWith("text/event-stream")) {
      r.error = await res.json().catch(() => ({}));
      return r;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const m = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, cut));
        buf = buf.slice(cut + 2);
        if (!m) continue;
        const e = { event: m[1], data: JSON.parse(m[2]) };
        const at = Date.now() - t0;
        if (e.event === "delta" && r.ttft == null) r.ttft = at;
        if (e.event === "thinking" && r.firstThinking == null) r.firstThinking = at;
        if (e.event === "scenario" && r.firstScenario == null) r.firstScenario = at;
        r.events.push(e);
      }
    }
  } catch (e) {
    r.error = { error: e.message };
  } finally {
    clearTimeout(timer);
    r.ms = Date.now() - t0;
  }
  return r;
}

// ------------------------------------------------------------------ situations (from the real app)

const browser = await launchEdge({ port: CDP, profile: "target/live/edge" });
await browser.open(`${B}/`);
// Real teams only (the list also has an empty "—" option).
const teams = await browser.call(() => [...document.querySelectorAll("#g-us option")].map((o) => o.value).filter(Boolean));
if (teams.length < 2) throw new Error(`need at least two teams in the sample data, got ${teams.length}`);
const SETUPS = [
  { name: "A: mid-draft, scouting the opponent", us: teams[0], them: teams[1], steps: 10, who: "them" },
  { name: "B: draft not started", us: teams[1], them: teams[2 % teams.length], steps: 0, who: "them" },
  { name: "C: draft complete, scouting ourselves", us: teams[2 % teams.length], them: teams[0], steps: 20, who: "us" },
];
async function setup(s) {
  return browser.call(async (s) => {
    const A = window.__argus;
    const set = (id, v) => {
      const e = document.getElementById(id);
      e.value = v;
      e.dispatchEvent(new Event("change", { bubbles: true }));
    };
    set("g-us", s.us);
    set("g-them", s.them);
    document.querySelector(`#m-who button[data-value="${s.who}"]`).click();
    A.switchTab("draft");
    window.confirm = () => true; // the draft of the case before is thrown away
    document.getElementById("d-new").click();
    for (let k = 0; k < s.steps; k++) document.getElementById("d-apply-top").click();
    A.scenarios.reset();
    A.switchTab("scenarios");
    A.scenarios.generateFromData();
    document.getElementById("sc-simulate").click();
    const sc = await import("./scenarios.js");
    return { macro: A.assistContext("macro"), draft: A.assistContext("draft"), scenarios: A.assistContext("scenarios"), simulate: A.assistContext("simulate"), scenarioAI: sc.scenarioAIContext(), step: A.S.draft.step };
  }, s);
}
const contexts = [];
for (const s of SETUPS) {
  contexts.push(await setup(s));
  log(`situation ${s.name}: draft step ${contexts.at(-1).step}`);
}
const prompts = await browser.call(async () => {
  const i18n = await import("./i18n.js");
  const { QUICK } = await import("./assist.js");
  const out = {};
  const cur = i18n.getLang();
  for (const lang of ["en", "ko"]) {
    i18n.setLang(lang);
    out[lang] = Object.fromEntries(Object.entries(QUICK).map(([tab, ks]) => [tab, ks.map((k) => ({ key: k, text: i18n.t("qp_" + k) }))]));
  }
  i18n.setLang(cur);
  return out;
});

// ------------------------------------------------------------------ workers

let stopped = false; // set when the server reports the budget is reached
const EFFORTS = ["medium", "low", "medium", "high"];
const FOLLOW = { en: "Given that, what is the single most important thing to practise this week? Answer in exactly three lines.", ko: "그렇다면 이번 주에 가장 먼저 연습할 한 가지는? 정확히 세 줄로 답해 줘." };

async function assistWorker(tab) {
  const out = [];
  let prev = null;
  for (let i = 0; i < RUNS && !stopped; i++) {
    const si = i % SETUPS.length;
    const followUp = i % 5 === 4 && !!prev;
    const lang = followUp ? prev.lang : i % 2 === 0 ? "en" : "ko";
    const effort = EFFORTS[i % 4];
    const qs = prompts[lang][tab];
    const q = qs[i % qs.length];
    const ctx = followUp ? prev.ctx : contexts[si][tab];
    const messages = followUp ? [{ role: "user", content: prev.user_content }, { role: "assistant", content: prev.content }, { role: "user", content: FOLLOW[lang] }] : [{ role: "user", content: q.text }];
    const r = await sse("/api/assist", { tab, lang, effort, context: ctx, messages });
    if (r.http === 402) {
      stopped = true;
      out.push({ tab, i, outcome: "budget-stopped" });
      break;
    }
    const done = r.events.find((e) => e.event === "done");
    const refusal = r.events.find((e) => e.event === "refusal");
    const err = r.events.find((e) => e.event === "error");
    const text = r.events.filter((e) => e.event === "delta").map((e) => e.data.text).join("");
    const html = renderMarkdown(text);
    const asked = followUp ? 3 : q.key === "game_plan" ? 5 : null;
    const rec = {
      tab, i, setup: SETUPS[si].name, lang, effort, followUp, question: followUp ? "follow-up" : q.key,
      outcome: done ? "done" : refusal ? "refusal" : err ? `error:${err.data.kind}` : `transport:${r.http}`,
      error: err?.data.message ?? r.error?.error ?? null, model: done?.data.model ?? refusal?.data.model ?? null,
      stop_reason: done?.data.stop_reason ?? null, usage: done?.data.usage ?? refusal?.data.usage ?? null,
      ms: r.ms, ttft: r.ttft, firstThinking: r.firstThinking, thinkingChars: r.events.filter((e) => e.event === "thinking").reduce((s, e) => s + e.data.text.length, 0),
      fallback: r.events.some((e) => e.event === "notice"),
      grounding: grounding(text, ctx), length: lengthCheck(text, lang), items: asked ? { asked, ...itemCompliance(text, asked) } : null,
      misuse: tab === "draft" ? probabilityMisuse(text) : [], hangul: +hangulShare(text).toFixed(2),
      synthetic: tab === "macro" ? mentionsSynthetic(text) : null, unsafe: /<script|onerror=|javascript:/i.test(html), text,
    };
    out.push(rec);
    log(`[${tab} ${i + 1}/${RUNS}] ${rec.outcome} ${lang} ${effort}${followUp ? " follow-up" : ""} ${(r.ms / 1000).toFixed(1)}s ttft ${r.ttft ? (r.ttft / 1000).toFixed(1) : "-"}s $${rec.usage?.cost_usd ?? "-"} grounded ${Math.round(rec.grounding.rate * 100)}% ${rec.length.size} ${rec.length.unit}`);
    if (done && !followUp) prev = { lang, ctx, user_content: done.data.user_content, content: done.data.content };
    else if (followUp) prev = null;
  }
  return out;
}

const INTENTS = { en: "Play around bot lane and avoid early skirmishes until 2 items.", ko: "봇 중심으로 운영하고 2코어 전까지 초반 교전은 피하고 싶어." };
async function scenarioWorker() {
  const out = [];
  for (let i = 0; i < RUNS && !stopped; i++) {
    const si = i % SETUPS.length;
    const lang = i % 2 === 0 ? "en" : "ko";
    const count = [2, 3, 4][i % 3];
    const intent = i % 4 >= 2 ? INTENTS[lang] : "";
    const ctx = contexts[si].scenarioAI;
    const r = await sse("/api/scenarios", { lang, effort: i % 2 ? "low" : "medium", count, intent, context: ctx });
    if (r.http === 402) {
      stopped = true;
      out.push({ i, outcome: "budget-stopped" });
      break;
    }
    const done = r.events.find((e) => e.event === "done");
    const err = r.events.find((e) => e.event === "error");
    const sc = done?.data.scenarios ?? [];
    const streamed = r.events.filter((e) => e.event === "scenario").length;
    const bad = sc.flatMap((s) => Object.entries(PLAN_ENUMS).filter(([f, v]) => !v.includes(s.plan[f])).map(([f]) => f));
    const ev = sc.flatMap((s) => s.evidence).join("\n");
    out.push({
      i, setup: SETUPS[si].name, lang, count, intent: !!intent,
      outcome: done ? "done" : err ? `error:${err.data.kind}` : `transport:${r.http}`, error: err?.data.message ?? r.error?.error ?? null,
      usage: done?.data.usage ?? null, model: done?.data.model ?? null, ms: r.ms, firstScenario: r.firstScenario, streamed,
      countOk: sc.length === count, distinct: new Set(sc.map((s) => JSON.stringify(s.plan))).size, badEnums: bad,
      langOk: sc.every((s) => (lang === "ko" ? hangulShare(s.title + s.summary) > 0.3 : hangulShare(s.title + s.summary) < 0.05)),
      evidenceGrounding: grounding(ev, ctx), scenarios: sc,
    });
    log(`[scenarios ${i + 1}/${RUNS}] ${out.at(-1).outcome} ${lang} n=${count} ${(r.ms / 1000).toFixed(1)}s first card ${r.firstScenario ? (r.firstScenario / 1000).toFixed(1) : "-"}s streamed ${streamed} $${done?.data.usage?.cost_usd ?? "-"}`);
  }
  return out;
}

async function settingsWorker() {
  const quick = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = Date.now();
    const j = await post("/api/settings/test", {});
    quick.push({ ok: j.ok, ms: Date.now() - t0 });
  }
  const deep = [];
  for (let i = 0; i < Math.min(RUNS, 3) && !stopped; i++) deep.push(scrub(await post("/api/settings/test", { deep: true })));
  log(`[settings] quick ${quick.filter((x) => x.ok).length}/${quick.length} · full ${deep.filter((x) => x.ok).length}/${deep.length}`);
  return { quick, deep };
}

const t0 = Date.now();
const [macro, draft, scen, sim, gen, set] = await Promise.all([assistWorker("macro"), assistWorker("draft"), assistWorker("scenarios"), assistWorker("simulate"), scenarioWorker(), settingsWorker()]);
const assist = { macro, draft, scenarios: scen, simulate: sim };

// ------------------------------------------------------------------ UI-level runs (the real panel)

const ui = [];
if (UI && !stopped) {
  await setup(SETUPS[0]);
  for (const [tab, q] of [["macro", "game_plan"], ["draft", "explain_top"], ["scenarios", "best_fit"], ["simulate", "compare"]]) {
    await browser.call((tab, q) => {
      window.__argus.switchTab(tab);
      window.__argus.setAssistOpen(true);
      document.querySelector(`#assist-quick [data-q="${q}"]`).click();
      return true;
    }, tab, q);
    const ok = await browser.until(() => document.querySelector(".msg.ai") && !Object.values(window.__argus.assist.conv).some((c) => c.busy), 600_000);
    const res = await browser.call((tab) => {
      const m = [...document.querySelectorAll(`#assist-msgs-${tab} .msg.ai`)].at(-1);
      return { error: m.classList.contains("error"), chars: m.querySelector(".body").textContent.length, think: !m.querySelector("details.think").hidden, meta: m.querySelector(".meta").textContent.trim() };
    }, tab);
    ui.push({ tab, q, finished: !!ok, ...res });
    await browser.shot(`live-ui-${tab}.png`);
    log(`[ui ${tab}] ${res.error ? "ERROR" : "ok"} ${res.chars} chars · ${res.meta}`);
  }
  // AI scenarios through the panel: cards should appear one by one.
  await browser.call(() => {
    window.__argus.setAssistOpen(false);
    window.__argus.switchTab("scenarios");
    window.__counts = [];
    new MutationObserver((recs) => recs.forEach((r) => window.__counts.push([...r.addedNodes].filter((n) => n.nodeType === 1).length))).observe(document.getElementById("sc-list"), { childList: true });
    document.getElementById("sc-count").value = "3";
    document.getElementById("sc-ai").click();
    return true;
  });
  await browser.until(() => !document.getElementById("sc-ai").disabled && document.getElementById("sc-status").textContent.length > 0, 600_000);
  const scUi = await browser.call(() => ({ status: document.getElementById("sc-status").textContent, counts: window.__counts, cards: document.querySelectorAll(".sc-card").length }));
  ui.push({ tab: "scenario-gen", ...scUi });
  await browser.shot("live-ui-scenarios-gen.png");
  log(`[ui scenario-gen] ${scUi.status} · render counts ${scUi.counts.join(",")}`);
}

// ------------------------------------------------------------------ AI plans through the simulator

const plans = gen.filter((g) => g.outcome === "done").flatMap((g) => g.scenarios.map((s) => s.plan));
await setup(SETUPS[0]);
const simcheck = await browser.call((plans) => {
  const out = [];
  for (let j = 0; j < plans.length; j += 3) {
    const batch = plans.slice(j, j + 3).map((plan, k) => ({ id: `p${j + k}`, plan }));
    try {
      const r = JSON.parse(window.__argus.A.simulate(JSON.stringify({ plans: batch, runs: 500, seed: 7, sensitivity: true })));
      for (const x of r.results) out.push({ id: x.id, ok: x.result.win_rate >= 0 && x.result.win_rate <= 1 && x.result.gold.length > 0 });
    } catch (e) {
      out.push({ id: `p${j}`, ok: false, error: String(e) });
    }
  }
  return out;
}, plans);
browser.close();

// ------------------------------------------------------------------ optional judge (Claude Haiku 5.5)

const judged = [];
if (JUDGE) {
  const require = createRequire(path.join(ROOT, "server/package.json"));
  const Anthropic = require("@anthropic-ai/sdk").default ?? require("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: KEY, maxRetries: 2 });
  const schema = { type: "object", additionalProperties: false, required: ["grounded", "answers_question", "actionable", "concise", "issues"], properties: { grounded: { type: "integer", enum: [1, 2, 3, 4, 5] }, answers_question: { type: "integer", enum: [1, 2, 3, 4, 5] }, actionable: { type: "integer", enum: [1, 2, 3, 4, 5] }, concise: { type: "integer", enum: [1, 2, 3, 4, 5] }, issues: { type: "array", items: { type: "string" } } } };
  const system = "You grade answers written by a League of Legends coaching assistant. You get the JSON context it was given, the coaches' question and the answer. Score 1-5: grounded (claims and figures follow from the context or are labelled general knowledge), answers_question, actionable (concrete timings, lanes, picks), concise (fits a narrow side panel; no padding). List up to three concrete issues, or none.";
  let judgeSpend = 0;
  for (const r of Object.values(assist).flat().filter((x) => x.outcome === "done")) {
    if (judgeSpend > BUDGET * 0.1) break;
    const ctx = r.followUp ? "(follow-up; see earlier turn)" : JSON.stringify(contexts.find((c, k) => SETUPS[k].name === r.setup)?.[r.tab] ?? {}).slice(0, 12000);
    try {
      const res = await client.messages.create({ model: "claude-haiku-5-5", max_tokens: 2048, output_config: { effort: "low", format: { type: "json_schema", schema } }, system, messages: [{ role: "user", content: `<context>${ctx}</context>\n<question>${r.question}</question>\n<answer>${r.text}</answer>` }] });
      judgeSpend += costUsd(res.usage, res.model);
      judged.push({ tab: r.tab, i: r.i, ...JSON.parse(res.content.filter((b) => b.type === "text").map((b) => b.text).join("")) });
    } catch (e) {
      judged.push({ tab: r.tab, i: r.i, error: e.message });
    }
  }
  log(`[judge] graded ${judged.filter((j) => !j.error).length} answers · ≈ $${judgeSpend.toFixed(3)}`);
}

// ------------------------------------------------------------------ summary

const final = await (await fetch(`${B}/api/settings`, { headers: { origin: B } })).json();
server.kill();
mock?.server.close();
const q = (a, p) => {
  const s = a.filter((x) => x != null).sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null;
};
const sec = (ms) => (ms == null ? "–" : `${(ms / 1000).toFixed(1)}s`);
const pc = (a, b) => (b ? `${a}/${b}` : "–");
const lines = [`# ARGUS live test${MOCK ? " (MOCK — harness check only)" : ""} — ${new Date().toISOString()}`, "", `Model ${MODEL} · ${RUNS} runs per feature · budget $${BUDGET} · spent ≈ $${final.spend_usd.toFixed(2)} in ${final.spend_requests} AI calls · ${((Date.now() - t0) / 60000).toFixed(1)} min${stopped ? " · **stopped at the budget**" : ""}`, "", "## Assist", "", "| tab | ok | p50 / p95 | first text p50 | first reasoning p50 | grounded figures | within length guide | N-items compliance | lang ok | $ / answer |", "|---|---|---|---|---|---|---|---|---|---|"];
for (const [tab, runs] of Object.entries(assist)) {
  const ok = runs.filter((r) => r.outcome === "done");
  const claims = ok.reduce((s, r) => s + r.grounding.claims, 0), gr = ok.reduce((s, r) => s + r.grounding.grounded, 0);
  const items = ok.filter((r) => r.items);
  const langOk = ok.filter((r) => (r.lang === "ko" ? r.hangul > 0.5 : r.hangul < 0.05)).length;
  lines.push(`| ${tab} | ${pc(ok.length, runs.length)} | ${sec(q(runs.map((r) => r.ms), 0.5))} / ${sec(q(runs.map((r) => r.ms), 0.95))} | ${sec(q(ok.map((r) => r.ttft), 0.5))} | ${sec(q(ok.map((r) => r.firstThinking), 0.5))} | ${claims ? Math.round((100 * gr) / claims) : "–"}% | ${pc(ok.filter((r) => !r.followUp && r.length.within).length, ok.filter((r) => !r.followUp).length)} | ${pc(items.filter((r) => r.items.ok).length, items.length)} | ${pc(langOk, ok.length)} | ${ok.length ? (ok.reduce((s, r) => s + (r.usage?.cost_usd ?? 0), 0) / ok.length).toFixed(3) : "–"} |`);
}
const all = Object.values(assist).flat();
const problems = [
  ...all.filter((r) => r.outcome !== "done").map((r) => `${r.tab} #${r.i}: ${r.outcome} ${r.error ?? ""}`),
  ...all.filter((r) => r.misuse?.length).map((r) => `draft #${r.i}: value read as a win probability — "${r.misuse[0]}"`),
  ...all.filter((r) => r.unsafe).map((r) => `${r.tab} #${r.i}: unsafe HTML after rendering`),
  ...all.filter((r) => r.synthetic === false).map((r) => `macro #${r.i}: no synthetic-data caveat`),
  ...all.filter((r) => r.outcome === "done" && r.grounding.claims >= 5 && r.grounding.rate < 0.7).map((r) => `${r.tab} #${r.i}: only ${Math.round(r.grounding.rate * 100)}% of figures found in the context (${r.grounding.missing.slice(0, 6).join(", ")})`),
];
const okGen = gen.filter((g) => g.outcome === "done");
lines.push("", "## AI scenario generation", "", `ok ${pc(okGen.length, gen.length)} · count right ${pc(okGen.filter((g) => g.countOk).length, okGen.length)} · plans distinct ${pc(okGen.filter((g) => g.distinct === g.scenarios.length).length, okGen.length)} · invalid plan values ${okGen.flatMap((g) => g.badEnums).length} · language ${pc(okGen.filter((g) => g.langOk).length, okGen.length)} · streamed one by one ${pc(okGen.filter((g) => g.streamed === g.scenarios.length).length, okGen.length)}`, `total p50 ${sec(q(gen.map((g) => g.ms), 0.5))} · first card p50 ${sec(q(okGen.map((g) => g.firstScenario), 0.5))} · evidence figures grounded ${(() => { const c = okGen.reduce((s, g) => s + g.evidenceGrounding.claims, 0); return c ? Math.round((100 * okGen.reduce((s, g) => s + g.evidenceGrounding.grounded, 0)) / c) : "–"; })()}% · AI plans run in the simulator ${pc(simcheck.filter((x) => x.ok).length, simcheck.length)}`);
lines.push("", "## Settings test", "", `quick (free) ${pc(set.quick.filter((x) => x.ok).length, set.quick.length)} p50 ${q(set.quick.map((x) => x.ms), 0.5)} ms · full (real call) ${pc(set.deep.filter((x) => x.ok).length, set.deep.length)}`);
const firstTurns = all.filter((r) => r.outcome === "done" && !r.followUp);
lines.push("", "## Caching", "", `first-turn answers that read the cache: ${pc(firstTurns.filter((r) => (r.usage?.cache_read_input_tokens ?? 0) > 0).length, firstTurns.length)} · cache read ${firstTurns.reduce((s, r) => s + (r.usage?.cache_read_input_tokens ?? 0), 0)} vs written ${firstTurns.reduce((s, r) => s + (r.usage?.cache_creation_input_tokens ?? 0), 0)} tokens`);
if (ui.length) lines.push("", "## Through the UI", "", ...ui.map((u) => `- ${u.tab}: ${u.error ? "**error**" : "ok"} ${u.chars ?? ""} ${u.meta ?? u.status ?? ""}${u.counts ? ` · card renders ${u.counts.join(",")}` : ""}`));
if (judged.length) {
  const avg = (k) => (judged.filter((j) => !j.error).reduce((s, j) => s + j[k], 0) / Math.max(1, judged.filter((j) => !j.error).length)).toFixed(2);
  lines.push("", "## Judge (Claude Haiku 5.5, 1-5)", "", `grounded ${avg("grounded")} · answers the question ${avg("answers_question")} · actionable ${avg("actionable")} · concise ${avg("concise")}`, ...judged.filter((j) => j.issues?.length).slice(0, 10).map((j) => `- ${j.tab} #${j.i}: ${j.issues.join("; ")}`));
}
lines.push("", "## Problems", "", ...(problems.length ? problems.map((p) => `- ${p}`) : ["none"]));
const summary = lines.join("\n").replaceAll(KEY, "<key>");
writeFileSync(path.join(OUT, "summary.md"), summary);
writeFileSync(path.join(OUT, "results.json"), JSON.stringify(scrub({ settings: final, setups: SETUPS, assist, scenarioGen: gen, settingsTest: set, ui, simcheck, judged, serverLog }), null, 1));
console.log("\n" + summary);
process.exit(problems.length ? 1 : 0);
