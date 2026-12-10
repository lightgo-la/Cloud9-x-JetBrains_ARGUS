// ARGUS local server: serves web/ and the ARGUS Assist endpoint.
//
//   cd server && npm install && node server.mjs        -> http://127.0.0.1:8765
//
// AI services: Claude, OpenAI and Gemini (providers.mjs). Keys come from the environment (ANTHROPIC_API_KEY, OPENAI_API_KEY,
// GEMINI_API_KEY; for Claude also ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile) or are entered in the app's
// Settings dialog; they never go back to the browser, and each goes to its own provider only.
// A key entered in Settings lives in this process only, unless "remember" is ticked: then it is saved
// to the settings folder of this user (config.mjs), outside the project. The server only listens on 127.0.0.1 and
// only answers same-origin JSON requests, so other websites cannot spend the key.
import { spawn } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic, { AnthropicError, CredentialsError } from "@anthropic-ai/sdk";
import { packed, page } from "./assets.mjs";
import { SYSTEM, userTurn, withContextBreakpoint } from "./assist-prompt.mjs";
import { checkTranslation, SCENARIO_SCHEMA, scenarioRequest, TRANSLATION_SCHEMA, translationRequest, validateScenarios, validateTranslation } from "./scenario-prompt.mjs";
import { brokenEnvKey, claudeProfile, envKey, forget, load, save } from "./config.mjs";
import * as importer from "./import.mjs";
import { billed, costUsd, ScenarioStream, UsageMeter } from "./pricing.mjs";
import { findModel, forClaude, knownModel, knownProvider, MODELS, modelsOf, openStream, ProviderError, PROVIDERS, roughTokens } from "./providers.mjs";

const HOST = "127.0.0.1";
let port = Number(process.env.PORT ?? 8765);
const DEFAULT_MODEL = knownModel(process.env.ARGUS_MODEL) ? process.env.ARGUS_MODEL : "claude-opus-5-5";
// Written by `argus import` or the import of the data menu (import.mjs) from licensed data: served to this computer only, never part of web/.
const LIBRARY = path.resolve(process.env.ARGUS_LIBRARY ?? path.join(os.homedir(), ".argus-lol", "library"));
const MAX_BODY = 2 * 1024 * 1024; // a conversation replays every context it was asked about
const MAX_CONTEXT = 200 * 1024;
const MAX_MESSAGES = 200; // the size of the body is the real limit
const MAX_USER_CHARS = 8000;
const TABS = new Set(["macro", "draft", "scenarios", "simulate"]);
const LANGS = new Set(["en", "ko"]);
const EFFORTS = new Set(["low", "medium", "high"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// ------------------------------------------------------------------ settings (key + model)

const settings = { keys: { anthropic: null, openai: null, gemini: null }, model: DEFAULT_MODEL, remembered: false, budgetUsd: null };
// Estimated spend since this server started (all AI calls), checked against the optional budget.
// `reserved`: what the answers being written right now will roughly cost, so that several at once cannot pass the budget together.
const spend = { usd: 0, requests: 0, reserved: 0 };
const EXPECTED_OUTPUT = 4000; // tokens of a typical answer with its reasoning

function record(cost) {
  spend.usd = Math.round((spend.usd + cost) * 1e5) / 1e5;
  spend.requests++;
  return cost;
}
const overBudget = () => settings.budgetUsd != null && spend.usd + spend.reserved >= settings.budgetUsd;
const budgetError = () => ({ error: `session AI budget of $${settings.budgetUsd} reached ($${spend.usd.toFixed(2)} spent) — raise it or reset the counter in Settings`, kind: "budget" });

function loadLocal() {
  const j = load();
  if (!j) return;
  for (const [id, p] of Object.entries(PROVIDERS)) if (validKey(j[p.localKey])) settings.keys[id] = j[p.localKey];
  if (knownModel(j.model)) settings.model = j.model;
  if (validBudget(j.budget_usd)) settings.budgetUsd = j.budget_usd;
  settings.remembered = true;
}

/** Printable ASCII, no spaces, a sane length. The API decides whether it is actually valid. */
function validKey(k) {
  return typeof k === "string" && k.length >= 20 && k.length <= 400 && /^[\x21-\x7e]+$/.test(k);
}

const validBudget = (b) => typeof b === "number" && Number.isFinite(b) && b >= 0.01 && b <= 10000;

const keyHint = (k) => (k ? `${k.slice(0, 7)}…${k.slice(-4)}` : null);

const provider = () => MODELS[settings.model].provider;

function credentialSource(id = provider()) {
  if (settings.keys[id]) return "settings";
  if (brokenEnvKey(id)) return null;
  return envKey(id)?.name ?? (id === "anthropic" && claudeProfile() ? "ant profile" : null);
}

/** The key for OpenAI or Gemini; the Claude SDK finds its own. */
const keyOf = (id) => settings.keys[id] ?? envKey(id)?.value ?? null;

/** No message to the browser or the console may carry a key, whoever wrote it. */
function redact(text) {
  let out = String(text);
  const env = Object.values(PROVIDERS).flatMap((p) => p.env.map((n) => process.env[n]));
  for (const k of [...Object.values(settings.keys), ...env]) if (k && k.trim().length >= 8) for (const part of k.split(/\s+/)) if (part.length >= 8) out = out.replaceAll(part, "[key]");
  return out;
}
const messageOf = (e) => redact(e instanceof Error ? e.message : e);

/** Why the chosen provider cannot be asked, or null. */
function unavailable() {
  const id = provider();
  if (!settings.keys[id] && brokenEnvKey(id)) return `${brokenEnvKey(id)} is set but is no API key: it contains spaces, line breaks or other characters that cannot be sent`;
  if (id === "anthropic" && !client) return `AI client unavailable: ${clientError}`;
  // Nothing to authenticate with: answer clearly instead of failing mid-stream.
  if (credentialSource(id) || (id === "anthropic" && process.env.ANTHROPIC_BASE_URL)) return null;
  return `no ${PROVIDERS[id].name} API credential on the server (enter an API key in Settings, or set ${PROVIDERS[id].env[0]})`;
}

let client = null;
let clientError = null;
function buildClient() {
  try {
    // A key from Settings wins over the environment; otherwise the SDK resolves credentials itself.
    client = new Anthropic({ maxRetries: 2, ...(settings.keys.anthropic ? { apiKey: settings.keys.anthropic } : {}) });
    clientError = null;
  } catch (e) {
    client = null;
    clientError = messageOf(e);
  }
}

/** Model + the refusal fallback where the model supports it. */
function modelParams() {
  const m = settings.model;
  return MODELS[m]?.fallback ? { model: m, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : { model: m };
}

/** One answer as a stream of Messages events, whoever writes it. `schema`: structured output. */
function generate({ effort, system, messages, schema = null, cacheTail = false }) {
  const id = provider();
  if (id !== "anthropic") return openStream({ key: keyOf(id), model: settings.model, effort, system, messages, schema });
  return client.beta.messages.stream({
    ...modelParams(), // a safety-classifier decline is retried server-side on a suitable model
    max_tokens: 64000,
    thinking: { type: "adaptive", display: "summarized" }, // summaries are shown while the coach waits
    output_config: { effort, ...(schema ? { format: { type: "json_schema", schema } } : {}) },
    ...(cacheTail ? { cache_control: { type: "ephemeral" } } : {}), // conversation tail; system + context carry explicit breakpoints
    system,
    messages: forClaude(messages),
  });
}
const isAbort = (e) => e instanceof Anthropic.APIUserAbortError || e?.name === "AbortError";

// ------------------------------------------------------------------ helpers

function sendJson(res, status, obj) {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (status === 413) headers.connection = "close";
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}

/** Blocks cross-site requests and DNS rebinding: Host must be this server, Origin (if sent) must match it. */
function sameOrigin(req) {
  const host = req.headers.host ?? "";
  const allowedHosts = [`${HOST}:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes(host)) return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooBig = false;
    req.on("data", (c) => {
      if (tooBig) return; // keep draining so the 413 response can still be delivered
      size += c.length;
      if (size > MAX_BODY) {
        tooBig = true;
        chunks.length = 0;
        reject(Object.assign(new Error("request body too large"), { status: 413, kind: "too_long" }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Validates the browser's request. The last message is the new question (a string). Earlier turns carry
 *  the content blocks returned with each answer — `user_content` and `content`, thinking blocks
 *  included — and are forwarded unchanged, as multi-turn requires. */
export function validateAssist(body) {
  const fail = (m) => ({ error: m });
  if (!body || typeof body !== "object") return fail("body must be a JSON object");
  const { tab, lang = "en", effort = "medium", context, messages } = body;
  if (!TABS.has(tab)) return fail(`tab must be one of ${[...TABS].join(", ")}`);
  if (!LANGS.has(lang)) return fail("lang must be 'en' or 'ko'");
  if (!EFFORTS.has(effort)) return fail("effort must be low, medium or high");
  if (!context || typeof context !== "object" || Array.isArray(context)) return fail("context must be an object");
  if (JSON.stringify(context).length > MAX_CONTEXT) return fail("context too large");
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return { ...fail(`messages must have 1-${MAX_MESSAGES} entries`), ...(messages?.length > MAX_MESSAGES ? { kind: "too_long" } : {}) };
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const want = i % 2 === 0 ? "user" : "assistant";
    if (!m || m.role !== want) return fail(`message ${i} must have role '${want}'`);
    if (want === "user" && i < messages.length - 1) {
      if (!Array.isArray(m.content) || m.content.length < 1 || m.content.length > 3 || m.content.some((b) => b?.type !== "text" || typeof b.text !== "string" || !b.text || b.text.length > MAX_CONTEXT + 200)) return fail(`message ${i}: earlier user content must be the user_content returned earlier`);
    } else if (want === "user") {
      if (typeof m.content !== "string" || !m.content.trim() || m.content.length > MAX_USER_CHARS) return fail(`message ${i}: user content must be 1-${MAX_USER_CHARS} characters`);
    } else if (!Array.isArray(m.content) || m.content.length === 0 || m.content.some((b) => !b || typeof b.type !== "string")) {
      return fail(`message ${i}: assistant content must be the content blocks returned earlier`);
    }
  }
  if (messages.at(-1).role !== "user") return fail("last message must be from the user");
  const history = messages.slice(0, -1).map((m) => ({ role: m.role, content: m.role === "user" ? m.content.map((b) => ({ type: "text", text: b.text })) : m.content }));
  return { tab, lang, effort, context, history, question: messages.at(-1).content };
}

function errorKind(e) {
  if (e instanceof ProviderError) return e.kind;
  if (e instanceof CredentialsError) return "auth"; // no credential could be resolved (not an HTTP error)
  if (e instanceof Anthropic.AuthenticationError) return "auth";
  if (e instanceof Anthropic.PermissionDeniedError) return "permission";
  if (e instanceof Anthropic.RateLimitError) return "rate_limit";
  if (e instanceof Anthropic.BadRequestError) return "bad_request";
  if (e instanceof Anthropic.APIConnectionError) return "network";
  if (e instanceof Anthropic.APIError) {
    // An error in the middle of an answer comes without a status, but with its type.
    const type = e.type ?? e.error?.error?.type;
    if (e.status >= 500 || type === "overloaded_error" || type === "api_error" || type === "timeout_error") return "server";
    return type === "rate_limit_error" ? "rate_limit" : "api";
  }
  // The connection broke off, or half an event arrived.
  if (e instanceof AnthropicError || e instanceof SyntaxError || (e instanceof TypeError && /terminated|fetch failed/.test(e.message))) return "network";
  return "internal";
}

// ------------------------------------------------------------------ answers

/** The JSON body of a request, or undefined after the refusal was sent. */
async function readJson(req, res) {
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return req.resume(), sendJson(res, 415, { error: "content-type must be application/json" }), undefined;
  try {
    return JSON.parse(await readBody(req));
  } catch (e) {
    sendJson(res, e.status ?? 400, { error: e.status ? e.message : "invalid JSON", ...(e.kind ? { kind: e.kind } : {}) });
    return undefined;
  }
}

/**
 * Runs one generation: follows the stream, counts its cost (also if it is stopped or breaks off: it is billed up to there), and stops
 * it when the browser goes away. Returns `{ final, usage }`; `onEvent` sees every event.
 */
async function generation(res, request, onEvent = () => {}) {
  const model = settings.model;
  const meter = new UsageMeter(model);
  const expected = costUsd({ input_tokens: roughTokens(JSON.stringify([request.system, request.messages])), output_tokens: EXPECTED_OUTPUT }, model);
  spend.reserved += expected;
  let stream = null;
  let settled = false;
  const stop = () => stream?.abort();
  res.on("close", stop);
  try {
    stream = generate(request);
    for await (const event of stream) {
      meter.add(event);
      onEvent(event);
    }
    const final = await stream.finalMessage();
    const { cost, ...usage } = billed(final.usage, final.model);
    record(cost);
    settled = true;
    return { final, usage: { ...usage, cost_usd: cost, session_usd: spend.usd } };
  } finally {
    res.off("close", stop);
    spend.reserved = Math.max(0, spend.reserved - expected);
    if (!settled && meter.started) record(costUsd(meter.partial(), meter.model));
  }
}

/** Answers a checked request with server-sent events: what every generation shows, then what `work(send)` adds. */
async function answer(res, label, work) {
  const why = unavailable();
  if (why) return sendJson(res, 503, { error: why, kind: "auth" });
  if (overBudget()) return sendJson(res, 402, budgetError());
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let announced = false;
  const show = (event) => {
    if (event.type === "content_block_start" && event.content_block.type === "thinking" && !announced) {
      announced = true;
      send("status", { phase: "thinking" });
    } else if (event.type === "content_block_start" && event.content_block.type === "fallback") {
      send("notice", { kind: "fallback", from: event.content_block.from?.model ?? null, to: event.content_block.to?.model ?? null });
    } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta" && event.delta.thinking) {
      send("thinking", { text: event.delta.thinking });
    }
  };
  try {
    await work(send, show);
  } catch (e) {
    if (!isAbort(e)) {
      const kind = errorKind(e);
      console[kind === "internal" ? "error" : "warn"](`${label} ${kind}: ${kind === "internal" ? redact(e?.stack ?? e) : messageOf(e)}`);
      send("error", { kind, status: e?.status ?? null, message: messageOf(e) });
    }
  } finally {
    res.end();
  }
}

async function assist(req, res) {
  const body = await readJson(req, res);
  if (body === undefined) return;
  const v = validateAssist(body);
  if (v.error) return sendJson(res, 400, v);
  const userContent = userTurn(v);
  await answer(res, "assist", async (send, show) => {
    const { final, usage } = await generation(res, { effort: v.effort, system: SYSTEM, messages: [...v.history, { role: "user", content: withContextBreakpoint(userContent) }], cacheTail: true }, (event) => {
      show(event);
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") send("delta", { text: event.delta.text });
    });
    // The whole fallback chain declined: the partial answer must not enter the history.
    if (final.stop_reason === "refusal") send("refusal", { category: final.stop_details?.category ?? null, model: final.model, usage });
    // Both sides of the turn are returned raw (context, thinking blocks, fallback markers) so the browser can send them again.
    else send("done", { stop_reason: final.stop_reason, model: final.model, usage, user_content: userContent, content: final.content });
  });
}

// ------------------------------------------------------------------ scenarios (structured output)

function validateScenarioBody(body) {
  const fail = (m) => ({ error: m });
  if (!body || typeof body !== "object") return fail("body must be a JSON object");
  const { lang = "en", effort = "medium", count = 3, intent = "", context } = body;
  if (!LANGS.has(lang)) return fail("lang must be 'en' or 'ko'");
  if (!EFFORTS.has(effort)) return fail("effort must be low, medium or high");
  if (!Number.isInteger(count) || count < 1 || count > 5) return fail("count must be 1-5");
  if (typeof intent !== "string" || intent.length > 1000) return fail("intent must be at most 1000 characters");
  if (!context || typeof context !== "object" || Array.isArray(context)) return fail("context must be an object");
  if (JSON.stringify(context).length > MAX_CONTEXT) return fail("context too large");
  return { lang, effort, count, intent: intent.trim(), context };
}

/** The scenario list of an answer: `{ list }` or `{ error }`. */
function readScenarios(text) {
  try {
    const checked = validateScenarios(JSON.parse(text));
    return checked.error ? checked : { list: checked.scenarios };
  } catch {
    return { error: "the model output was not valid JSON" };
  }
}

async function scenarios(req, res) {
  const body = await readJson(req, res);
  if (body === undefined) return;
  const v = validateScenarioBody(body);
  if (v.error) return sendJson(res, 400, { error: v.error });
  await answer(res, "scenarios", async (send, show) => {
    let chars = 0;
    let lastSent = 0;
    let index = 0;
    // Each scenario is sent as soon as its JSON object closes. A fallback model in mid-answer writes on where the first one stopped.
    const partial = new ScenarioStream();
    const { final, usage } = await generation(res, { effort: v.effort, ...scenarioRequest(v), schema: SCENARIO_SCHEMA }, (event) => {
      show(event);
      if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") return;
      chars += event.delta.text.length;
      if (chars - lastSent >= 400) {
        lastSent = chars;
        send("progress", { chars });
      }
      for (const raw of partial.push(event.delta.text)) {
        const one = readScenarios(`{"scenarios":[${raw}]}`);
        if (one.list) send("scenario", { index: index++, scenario: one.list[0] }); // otherwise the final check reports it
      }
    });
    if (final.stop_reason === "refusal") return send("refusal", { category: final.stop_details?.category ?? null, model: final.model, usage });
    if (final.stop_reason === "max_tokens") return send("error", { kind: "truncated", message: "the answer hit the output limit before the JSON was complete" });
    const text = (blocks) => blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
    let out = readScenarios(text(final.content));
    const lastFallback = final.content.map((b) => b.type).lastIndexOf("fallback");
    if (out.error && lastFallback > 0) {
      // Should the second model have started over after all, its own text is the answer, and what was shown before is not.
      const own = readScenarios(text(final.content.slice(lastFallback + 1)));
      if (own.list) {
        out = own;
        send("reset", {});
      }
    }
    if (out.error) send("error", { kind: "invalid_output", message: out.error });
    else send("done", { scenarios: out.list, model: final.model, usage });
  });
}

/** Plans written in the other language, translated after a language switch: a short answer with no streaming of its own. */
async function translate(req, res) {
  const body = await readJson(req, res);
  if (body === undefined) return;
  if (JSON.stringify(body).length > MAX_CONTEXT) return sendJson(res, 400, { error: "too much text" });
  const v = checkTranslation(body, LANGS);
  if (v.error) return sendJson(res, 400, { error: v.error });
  await answer(res, "translate", async (send) => {
    const { final, usage } = await generation(res, { effort: "low", ...translationRequest(v), schema: TRANSLATION_SCHEMA });
    if (final.stop_reason === "refusal") return send("refusal", { category: final.stop_details?.category ?? null, model: final.model, usage });
    if (final.stop_reason === "max_tokens") return send("error", { kind: "truncated", message: "the answer hit the output limit before the JSON was complete" });
    let out;
    try {
      out = validateTranslation(JSON.parse(final.content.filter((b) => b.type === "text").map((b) => b.text).join("")), v.scenarios);
    } catch {
      out = { error: "the model output was not valid JSON" };
    }
    if (out.error) send("error", { kind: "invalid_output", message: out.error });
    else send("done", { scenarios: out.scenarios, model: final.model, usage });
  });
}

// ------------------------------------------------------------------ settings endpoints

const hostOf = (url) => (url ? URL.parse(url)?.host ?? url : null);

function settingsView() {
  return {
    provider: provider(),
    model: settings.model,
    models: modelsOf(provider()),
    credentials: credentialSource(),
    key_hint: keyHint(settings.keys[provider()]),
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({
      id, name: p.name, models: modelsOf(id), credentials: credentialSource(id), key_hint: keyHint(settings.keys[id]),
      base_url: hostOf(process.env[p.baseEnv]), base_env: p.baseEnv,
    })),
    remembered: settings.remembered,
    budget_usd: settings.budgetUsd,
    spend_usd: spend.usd,
    spend_requests: spend.requests,
    error: provider() === "anthropic" ? clientError : null,
  };
}

function validateSettings(body) {
  const fail = (m) => ({ error: m });
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("body must be a JSON object");
  const out = {};
  if ("provider" in body) {
    if (!knownProvider(body.provider)) return fail(`provider must be one of ${Object.keys(PROVIDERS).join(", ")}`);
    out.provider = body.provider;
  }
  if ("api_key" in body) {
    if (body.api_key === null) out.apiKey = null;
    else if (typeof body.api_key === "string" && validKey(body.api_key.trim())) out.apiKey = body.api_key.trim();
    else return fail("api_key must be 20-400 printable characters without spaces, or null to remove it");
  }
  if ("model" in body) {
    if (!knownModel(body.model)) return fail(`model must be one of ${Object.keys(MODELS).join(", ")}`);
    out.model = body.model;
    // A key must never reach another provider than its own.
    if (out.provider && out.provider !== MODELS[body.model].provider) return fail(`${body.model} is not a model of ${out.provider}`);
  }
  if ("remember" in body) {
    if (typeof body.remember !== "boolean") return fail("remember must be true or false");
    out.remember = body.remember;
  }
  if ("budget_usd" in body) {
    if (body.budget_usd !== null && !validBudget(body.budget_usd)) return fail("budget_usd must be null or a number from 0.01 to 10000");
    out.budgetUsd = body.budget_usd;
  }
  if ("reset_spend" in body) {
    if (body.reset_spend !== true) return fail("reset_spend must be true");
    out.resetSpend = true;
  }
  return out;
}

function persist() {
  if (!settings.remembered) return forget();
  const keys = Object.fromEntries(Object.entries(PROVIDERS).filter(([id]) => id === "anthropic" || settings.keys[id]).map(([id, p]) => [p.localKey, settings.keys[id]]));
  save({ ...keys, model: settings.model, budget_usd: settings.budgetUsd });
}

async function updateSettings(req, res) {
  const body = await readJson(req, res);
  if (body === undefined) return;
  const v = validateSettings(body);
  if (v.error) return sendJson(res, 400, { error: v.error });
  if ("model" in v) settings.model = v.model;
  // The key belongs to the named provider, otherwise to that of the (new) model.
  if ("apiKey" in v) settings.keys[v.provider ?? provider()] = v.apiKey;
  if ("remember" in v) settings.remembered = v.remember;
  if ("budgetUsd" in v) settings.budgetUsd = v.budgetUsd;
  if (v.resetSpend) Object.assign(spend, { usd: 0, requests: 0 });
  if ("apiKey" in v) buildClient();
  try {
    persist();
  } catch (e) {
    console.warn(`could not save settings: ${e?.code ?? messageOf(e)}`);
    return sendJson(res, 500, { error: "settings applied but could not be saved to disk", settings: settingsView() });
  }
  console.log(`settings: model ${settings.model}; credentials ${credentialSource() ?? "none"}${settings.remembered ? " (remembered)" : ""}`);
  return sendJson(res, 200, settingsView());
}

const PROBE_SCHEMA = { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };

/**
 * Quick test: the Models API checks the key and model access without generating anything (free).
 * Deep test (`{"deep": true}`): one tiny real request with the features ARGUS relies on — adaptive
 * thinking, effort and structured outputs — so an account where e.g. structured outputs are not
 * available fails here instead of in the middle of scenario generation. Costs well under a cent.
 */
async function testSettings(req, res) {
  // A plain form could post here from another site; only the page's own JSON request may start a paid test.
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return req.resume(), sendJson(res, 415, { error: "content-type must be application/json" });
  let deep = false;
  try {
    const raw = await readBody(req);
    deep = raw ? JSON.parse(raw).deep === true : false;
  } catch {
    deep = false;
  }
  const why = unavailable();
  if (why) return sendJson(res, 200, { ok: false, kind: "auth", message: why });
  const claude = provider() === "anthropic";
  try {
    const m = claude ? await client.models.retrieve(settings.model) : await findModel(settings.model, keyOf(provider()));
    const out = { ok: true, model: m.id, display_name: m.display_name ?? m.id };
    if (!deep) return sendJson(res, 200, out);
    if (overBudget()) return sendJson(res, 200, { ok: false, ...budgetError(), message: budgetError().error });
    const t0 = Date.now();
    // The same way as a real answer, so that what fails there fails here.
    const { final: r, usage } = await generation(res, { effort: "low", system: "Answer connection tests.", messages: [{ role: "user", content: "Connection test: answer with ok = true." }], schema: PROBE_SCHEMA });
    const text = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const structured = parsed?.ok === true;
    return sendJson(res, 200, { ...out, ok: structured, deep: true, structured, stop_reason: r.stop_reason, ms: Date.now() - t0, cost_usd: usage.cost_usd, ...(structured ? {} : { kind: "structured", message: `unexpected output (${r.stop_reason}): ${text.slice(0, 120)}` }) });
  } catch (e) {
    const kind = errorKind(e);
    const msg = messageOf(e);
    // A 400 that names the output format means structured outputs are not available on this account.
    return sendJson(res, 200, { ok: false, kind: kind === "bad_request" && /output_config|format|schema|structured/i.test(msg) ? "structured" : kind, status: e?.status ?? null, message: msg, deep });
  }
}

// ------------------------------------------------------------------ local match library

/** GET /api/library (index), /api/library/meta, /api/library/games/<id>: files of the library folder. */
async function library(req, res, rest) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });
  const game = /^\/games\/([A-Za-z0-9_-]{1,80})$/.exec(rest)?.[1];
  const file = rest === "" ? "index.json" : rest === "/meta" ? "meta.json" : game ? path.join("games", `${game}.json`) : null;
  if (!file) return sendJson(res, 404, { error: "not found" });
  try {
    const data = await readFile(path.join(LIBRARY, file));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(data);
  } catch {
    // No library is the normal case for everyone without the data.
    if (file === "index.json") return sendJson(res, 200, { available: false });
    sendJson(res, 404, { error: "not found" });
  }
}

/** /api/import: GET tells what can be imported and how it goes; POST `{"dir"}` starts, `{"cancel": true}` stops. */
async function importGames(req, res) {
  if (!(await importer.available())) return sendJson(res, 200, { available: false });
  // Looking for copies of the data takes a moment: only when asked, not with every look at the progress.
  const view = async (search) => ({ available: true, source: importer.SOURCE, ...importer.status(), library: await importer.libraryInfo(LIBRARY), ...(search ? { folders: await importer.findData() } : {}) });
  if (req.method === "GET") return sendJson(res, 200, await view(new URL(req.url, "http://x").searchParams.has("search")));
  if (req.method !== "POST") return sendJson(res, 405, { error: "GET or POST only" });
  const body = await readJson(req, res);
  if (body === undefined) return;
  if (body?.cancel === true) {
    importer.cancel();
    return sendJson(res, 200, await view());
  }
  const dir = typeof body?.dir === "string" && body.dir.length <= 1000 && !body.dir.includes("\0") ? importer.cleanPath(body.dir) : "";
  if (!dir) return sendJson(res, 400, { error: "dir must name a folder", kind: "not_found" });
  try {
    await importer.begin(dir, LIBRARY);
  } catch (e) {
    return sendJson(res, e.kind === "busy" ? 409 : 400, { error: e.message, kind: e.kind ?? "disk" });
  }
  console.log(`import: reading ${dir}`);
  return sendJson(res, 202, await view());
}

// ------------------------------------------------------------------ static files

const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".wasm", ".svg"]);
const zip = promisify(gzip);
const zipped = new Map(); // name -> { version, data }

async function body(file, accept) {
  if (!COMPRESSIBLE.has(path.extname(file.name).toLowerCase()) || file.size < 1024 || !/\bgzip\b/.test(accept ?? "")) return { data: await file.read() };
  const hit = zipped.get(file.name);
  if (hit?.version === file.version) return { data: hit.data, encoding: "gzip" };
  const data = await zip(await file.read());
  zipped.set(file.name, { version: file.version, data });
  return { data, encoding: "gzip" };
}

async function serveStatic(req, res) {
  let rel;
  try {
    rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    return sendJson(res, 400, { error: "bad path" });
  }
  if (rel.endsWith("/")) rel += "index.html";
  const file = await page(rel);
  if (file === false) return sendJson(res, 403, { error: "forbidden" });
  if (!file) return sendJson(res, 404, { error: "not found" });
  try {
    const { data, encoding } = await body(file, req.headers["accept-encoding"]);
    res.writeHead(200, {
      "content-type": MIME[path.extname(file.name).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-cache", vary: "accept-encoding",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", // the rest of the policy is in index.html
      ...(encoding ? { "content-encoding": encoding } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    sendJson(res, 404, { error: "not found" });
  }
}

export const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    // One check for everything that can read settings or spend money, also for what will be added. The unread body is drained, so
    // that the connection closes cleanly.
    if (url.pathname.startsWith("/api/") && !sameOrigin(req)) return req.resume(), sendJson(res, 403, { error: "cross-origin requests are not allowed" });
    if (url.pathname === "/api/assist/status") {
      return sendJson(res, 200, { app: "argus", available: provider() !== "anthropic" || !!client, provider: PROVIDERS[provider()].name, model: settings.model, credentials: credentialSource(), error: provider() === "anthropic" ? clientError : null });
    }
    if (url.pathname === "/api/settings") {
      if (req.method === "GET") return sendJson(res, 200, settingsView());
      if (req.method === "POST") return await updateSettings(req, res);
      return sendJson(res, 405, { error: "GET or POST only" });
    }
    if (url.pathname === "/api/settings/test") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      return await testSettings(req, res);
    }
    if (url.pathname === "/api/scenarios") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      return await scenarios(req, res);
    }
    if (url.pathname === "/api/translate") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      return await translate(req, res);
    }
    if (url.pathname === "/api/import") return await importGames(req, res);
    if (url.pathname === "/api/library" || url.pathname.startsWith("/api/library/")) return await library(req, res, url.pathname.slice("/api/library".length));
    if (url.pathname === "/api/assist") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      return await assist(req, res);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
    return await serveStatic(req, res);
  } catch (e) {
    console.error(redact(e?.stack ?? e));
    if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    else res.end();
  }
});

// ------------------------------------------------------------------ start

const listen = (p) => new Promise((resolve, reject) => server.once("error", reject).listen(p, HOST, () => resolve(server.off("error", reject))));

/** Is the program that has this port an ARGUS? */
async function argusOn(p) {
  try {
    const r = await fetch(`http://${HOST}:${p}/api/assist/status`, { signal: AbortSignal.timeout(2000) });
    return (await r.json()).app === "argus";
  } catch {
    return false;
  }
}

function openBrowser(url) {
  if (process.env.ARGUS_NO_OPEN) return;
  const [command, ...args] = process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : [process.platform === "darwin" ? "open" : "xdg-open", url];
  spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); // the address is in the window, too
}

/** `program`: started with a double click, so it opens the browser and looks for a free port itself. Returns false if it need not stay. */
export async function start({ program = false } = {}) {
  // Here and not on import: a test that only borrows a validator must not read or move this computer's settings.
  loadLocal();
  buildClient();
  await importer.recover(LIBRARY).catch(() => {});
  const wanted = port;
  for (;;) {
    try {
      await listen(port);
      break;
    } catch (e) {
      if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
      const url = `http://${HOST}:${port}`;
      if (program && (await argusOn(port))) {
        console.log(`ARGUS is running already: ${url}`);
        openBrowser(url);
        return false;
      }
      if (!program || process.env.PORT || port === wanted + 9) throw new Error(e.code === "EACCES" ? `Port ${port} may not be used on this computer (a reserved range). Choose another one, e.g. PORT=${port + 1}.` : `Port ${port} is already in use: ARGUS may be running already (${url}). Otherwise choose another one, e.g. PORT=${port + 1}.`);
      port++;
    }
  }
  const cred = credentialSource();
  console.log(`ARGUS on http://${HOST}:${port}  (model ${settings.model}; credentials: ${cred ?? "none found — enter an API key in Settings (⚙)"})`);
  if (port !== wanted) console.log(`  note: another program uses port ${wanted}. Work saved under that address is not shown under this one.`);
  // The SDK honours these from the environment; say so, so a proxy or injected header is never a surprise.
  for (const id of Object.keys(PROVIDERS)) if (brokenEnvKey(id)) console.log(`  note: ${brokenEnvKey(id)} is ignored — it contains characters that no API key has`);
  for (const p of Object.values(PROVIDERS)) if (process.env[p.baseEnv]) console.log(`  note: ${p.baseEnv} is set — ${p.name} requests go to ${hostOf(process.env[p.baseEnv])}`);
  if (process.env.ANTHROPIC_CUSTOM_HEADERS) console.log("  note: ANTHROPIC_CUSTOM_HEADERS is set — extra headers are added to every API request");
  if (program) openBrowser(`http://${HOST}:${port}`);
  return true;
}

if (!packed && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
