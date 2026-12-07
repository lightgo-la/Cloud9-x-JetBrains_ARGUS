// ARGUS local server: serves web/ and the ARGUS Assist endpoint.
//
//   cd server && npm install && node server.mjs        -> http://127.0.0.1:8765
//
// The Claude API credential is read here by the SDK (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an
// `ant auth login` profile) or entered in the app's Settings dialog; it never goes back to the browser.
// A key entered in Settings lives in this process only, unless "remember" is ticked: then it is saved
// to server/.argus-local.json (git-ignored) on this computer. The server only listens on 127.0.0.1 and
// only answers same-origin JSON requests, so other websites cannot spend the key.
import http from "node:http";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { readFile, stat, writeFile, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic, { CredentialsError } from "@anthropic-ai/sdk";
import { SYSTEM, userTurn, withContextBreakpoint } from "./assist-prompt.mjs";
import { SCENARIO_SCHEMA, scenarioRequest, validateScenarios } from "./scenario-prompt.mjs";
import { costUsd, ScenarioStream, UsageMeter } from "./pricing.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(process.env.ARGUS_WEB_ROOT ?? path.join(HERE, "..", "web"));
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8765);
// Models offered in Settings. `fallback`: supports the server-side refusal fallback (Haiku 5.5 does not).
export const MODELS = {
  "claude-opus-5-5": { fallback: true },
  "claude-sonnet-5-5": { fallback: true },
  "claude-haiku-5-5": { fallback: false },
};
const knownModel = (m) => typeof m === "string" && Object.hasOwn(MODELS, m);
const DEFAULT_MODEL = knownModel(process.env.ARGUS_MODEL) ? process.env.ARGUS_MODEL : "claude-opus-5-5";
const LOCAL_FILE = path.resolve(process.env.ARGUS_LOCAL_CONFIG ?? path.join(HERE, ".argus-local.json"));
// Written by `argus import` from licensed data: served to this computer only, never part of web/.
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

const settings = { apiKey: null, model: DEFAULT_MODEL, remembered: false, budgetUsd: null };
// Estimated spend since this server started (all AI calls), checked against the optional budget.
const spend = { usd: 0, requests: 0 };

function record(usage, model) {
  const c = costUsd(usage, model);
  spend.usd = Math.round((spend.usd + c) * 1e5) / 1e5;
  spend.requests++;
  return c;
}
/** A stream that was stopped or broke off is billed for what it produced: count it, or Stop would bypass the budget. */
function recordUnfinished(meter) {
  if (!meter.settled && meter.started) record(meter.partial(), meter.model);
}
const overBudget = () => settings.budgetUsd != null && spend.usd >= settings.budgetUsd;
const budgetError = () => ({ error: `session AI budget of $${settings.budgetUsd} reached ($${spend.usd.toFixed(2)} spent) — raise it or reset the counter in Settings`, kind: "budget" });

function loadLocal() {
  if (!existsSync(LOCAL_FILE)) return;
  try {
    const j = JSON.parse(readFileSync(LOCAL_FILE, "utf8"));
    if (typeof j.api_key === "string" && validKey(j.api_key)) settings.apiKey = j.api_key;
    if (knownModel(j.model)) settings.model = j.model;
    if (validBudget(j.budget_usd)) settings.budgetUsd = j.budget_usd;
    settings.remembered = true;
  } catch (e) {
    console.warn(`ignoring unreadable ${path.basename(LOCAL_FILE)}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Printable ASCII, no spaces, a sane length. The API decides whether it is actually valid. */
export function validKey(k) {
  return typeof k === "string" && k.length >= 20 && k.length <= 400 && /^[\x21-\x7e]+$/.test(k);
}

const validBudget = (b) => typeof b === "number" && Number.isFinite(b) && b >= 0.01 && b <= 10000;

const keyHint = (k) => (k ? `${k.slice(0, 7)}…${k.slice(-4)}` : null);

function credentialSource() {
  if (settings.apiKey) return "settings";
  if (process.env.ANTHROPIC_API_KEY) return "ANTHROPIC_API_KEY";
  if (process.env.ANTHROPIC_AUTH_TOKEN) return "ANTHROPIC_AUTH_TOKEN";
  if (existsSync(path.join(os.homedir(), ".config", "anthropic"))) return "ant profile";
  return null;
}

let client = null;
let clientError = null;
function buildClient() {
  try {
    // A key from Settings wins over the environment; otherwise the SDK resolves credentials itself.
    client = new Anthropic({ maxRetries: 2, ...(settings.apiKey ? { apiKey: settings.apiKey } : {}) });
    clientError = null;
  } catch (e) {
    client = null;
    clientError = e instanceof Error ? e.message : String(e);
  }
}
loadLocal();
buildClient();

/** Model + the refusal fallback where the model supports it. */
function modelParams() {
  const m = settings.model;
  return MODELS[m]?.fallback ? { model: m, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : { model: m };
}

const NO_KEY = "no Claude API credential on the server (enter an API key in Settings, or set ANTHROPIC_API_KEY)";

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
  const allowedHosts = [`${HOST}:${PORT}`, `localhost:${PORT}`];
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
  if (e instanceof CredentialsError) return "auth"; // no credential could be resolved (not an HTTP error)
  if (e instanceof Anthropic.AuthenticationError) return "auth";
  if (e instanceof Anthropic.PermissionDeniedError) return "permission";
  if (e instanceof Anthropic.RateLimitError) return "rate_limit";
  if (e instanceof Anthropic.BadRequestError) return "bad_request";
  if (e instanceof Anthropic.APIConnectionError) return "network";
  if (e instanceof Anthropic.APIError) return e.status && e.status >= 500 ? "server" : "api";
  return "internal";
}

// ------------------------------------------------------------------ assist

async function assist(req, res) {
  // Early rejections drain the unread body so the connection closes cleanly.
  if (!sameOrigin(req)) return req.resume(), sendJson(res, 403, { error: "cross-origin requests are not allowed" });
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return req.resume(), sendJson(res, 415, { error: "content-type must be application/json" });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return sendJson(res, e.status ?? 400, { error: e.status ? e.message : "invalid JSON", ...(e.kind ? { kind: e.kind } : {}) });
  }
  const v = validateAssist(body);
  if (v.error) return sendJson(res, 400, v);
  if (!client) return sendJson(res, 503, { error: `AI client unavailable: ${clientError}`, kind: "auth" });
  // Nothing to authenticate with: answer clearly instead of letting the SDK throw mid-stream.
  if (!credentialSource() && !process.env.ANTHROPIC_BASE_URL) return sendJson(res, 503, { error: NO_KEY, kind: "auth" });
  if (overBudget()) return sendJson(res, 402, budgetError());

  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let stream = null;
  let finished = false;
  res.on("close", () => {
    if (!finished) stream?.abort(); // browser pressed Stop or left: stop generating (and billing)
  });
  const meter = new UsageMeter(settings.model);
  const userContent = userTurn(v);

  try {
    stream = client.beta.messages.stream({
      ...modelParams(), // a safety-classifier decline is retried server-side on a suitable model
      max_tokens: 64000,
      thinking: { type: "adaptive", display: "summarized" }, // summaries are shown while the coach waits
      output_config: { effort: v.effort },
      cache_control: { type: "ephemeral" }, // conversation tail; system + context carry explicit breakpoints
      system: SYSTEM,
      messages: [...v.history, { role: "user", content: withContextBreakpoint(userContent) }],
    });
    let thinkingAnnounced = false;
    for await (const event of stream) {
      meter.add(event);
      if (event.type === "content_block_start") {
        const b = event.content_block;
        if (b.type === "thinking" && !thinkingAnnounced) {
          thinkingAnnounced = true;
          send("status", { phase: "thinking" });
        } else if (b.type === "fallback") {
          send("notice", { kind: "fallback", from: b.from?.model ?? null, to: b.to?.model ?? null });
        }
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        send("delta", { text: event.delta.text });
      } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta" && event.delta.thinking) {
        send("thinking", { text: event.delta.thinking });
      }
    }
    const final = await stream.finalMessage();
    const usage = {
      input_tokens: final.usage?.input_tokens ?? 0,
      output_tokens: final.usage?.output_tokens ?? 0,
      cache_read_input_tokens: final.usage?.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: final.usage?.cache_creation_input_tokens ?? 0,
    };
    usage.cost_usd = record(usage, final.model);
    meter.settled = true;
    usage.session_usd = spend.usd;
    if (final.stop_reason === "refusal") {
      // The whole fallback chain declined: the partial answer must not enter the history.
      send("refusal", { category: final.stop_details?.category ?? null, model: final.model, usage });
    } else {
      // Both sides of the turn are returned raw (context, thinking blocks, fallback markers) so the
      // browser can replay them unchanged.
      send("done", { stop_reason: final.stop_reason, model: final.model, usage, user_content: userContent, content: final.content });
    }
  } catch (e) {
    if (!(e instanceof Anthropic.APIUserAbortError)) {
      const kind = errorKind(e);
      if (kind === "internal") console.error("assist failed:", e);
      else console.warn(`assist ${kind}: ${e instanceof Error ? e.message : e}`);
      send("error", { kind, status: e?.status ?? null, message: e instanceof Error ? e.message : String(e) });
    }
  } finally {
    finished = true;
    recordUnfinished(meter);
    res.end();
  }
}

// ------------------------------------------------------------------ scenarios (structured output)

export function validateScenarioBody(body) {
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

async function scenarios(req, res) {
  if (!sameOrigin(req)) return req.resume(), sendJson(res, 403, { error: "cross-origin requests are not allowed" });
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return req.resume(), sendJson(res, 415, { error: "content-type must be application/json" });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return sendJson(res, e.status ?? 400, { error: e.status ? e.message : "invalid JSON", ...(e.kind ? { kind: e.kind } : {}) });
  }
  const v = validateScenarioBody(body);
  if (v.error) return sendJson(res, 400, { error: v.error });
  if (!client) return sendJson(res, 503, { error: `AI client unavailable: ${clientError}`, kind: "auth" });
  if (!credentialSource() && !process.env.ANTHROPIC_BASE_URL) return sendJson(res, 503, { error: NO_KEY, kind: "auth" });
  if (overBudget()) return sendJson(res, 402, budgetError());

  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let stream = null;
  let finished = false;
  res.on("close", () => {
    if (!finished) stream?.abort();
  });
  const meter = new UsageMeter(settings.model);
  try {
    const { system, messages } = scenarioRequest(v);
    stream = client.beta.messages.stream({
      ...modelParams(),
      max_tokens: 64000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: v.effort, format: { type: "json_schema", schema: SCENARIO_SCHEMA } },
      system,
      messages,
    });
    let chars = 0;
    let lastSent = 0;
    let index = 0;
    const partial = new ScenarioStream(); // each scenario is sent as soon as its JSON object closes
    for await (const event of stream) {
      meter.add(event);
      if (event.type === "content_block_start" && event.content_block.type === "thinking") send("status", { phase: "thinking" });
      else if (event.type === "content_block_start" && event.content_block.type === "fallback") {
        // Output restarts on the fallback model: drop what was streamed so far.
        partial.reset();
        index = 0;
        send("reset", {});
        send("notice", { kind: "fallback", from: event.content_block.from?.model ?? null, to: event.content_block.to?.model ?? null });
      } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta" && event.delta.thinking) {
        send("thinking", { text: event.delta.thinking });
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        chars += event.delta.text.length;
        if (chars - lastSent >= 400) {
          lastSent = chars;
          send("progress", { chars });
        }
        for (const raw of partial.push(event.delta.text)) {
          let one;
          try {
            one = validateScenarios({ scenarios: [JSON.parse(raw)] });
          } catch {
            continue; // the final check reports invalid output
          }
          if (one.scenarios) send("scenario", { index: index++, scenario: one.scenarios[0] });
        }
      }
    }
    const final = await stream.finalMessage();
    const usage = {
      input_tokens: final.usage?.input_tokens ?? 0,
      output_tokens: final.usage?.output_tokens ?? 0,
      cache_read_input_tokens: final.usage?.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: final.usage?.cache_creation_input_tokens ?? 0,
    };
    usage.cost_usd = record(usage, final.model);
    meter.settled = true;
    usage.session_usd = spend.usd;
    if (final.stop_reason === "refusal") {
      send("refusal", { category: final.stop_details?.category ?? null, model: final.model, usage });
      return;
    }
    if (final.stop_reason === "max_tokens") {
      send("error", { kind: "truncated", message: "the answer hit the output limit before the JSON was complete" });
      return;
    }
    // After a mid-output fallback only the text after the last fallback block is the answer.
    const lastFallback = final.content.map((b) => b.type).lastIndexOf("fallback");
    const text = final.content.slice(lastFallback + 1).filter((b) => b.type === "text").map((b) => b.text).join("");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      send("error", { kind: "invalid_output", message: "the model output was not valid JSON" });
      return;
    }
    const checked = validateScenarios(parsed);
    if (checked.error) send("error", { kind: "invalid_output", message: checked.error });
    else send("done", { scenarios: checked.scenarios, model: final.model, usage });
  } catch (e) {
    if (!(e instanceof Anthropic.APIUserAbortError)) {
      const kind = errorKind(e);
      if (kind === "internal") console.error("scenarios failed:", e);
      else console.warn(`scenarios ${kind}: ${e instanceof Error ? e.message : e}`);
      send("error", { kind, status: e?.status ?? null, message: e instanceof Error ? e.message : String(e) });
    }
  } finally {
    finished = true;
    recordUnfinished(meter);
    res.end();
  }
}

// ------------------------------------------------------------------ settings endpoints

function settingsView() {
  return {
    model: settings.model,
    models: Object.keys(MODELS),
    credentials: credentialSource(),
    key_hint: keyHint(settings.apiKey),
    env_key: !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    remembered: settings.remembered,
    budget_usd: settings.budgetUsd,
    spend_usd: spend.usd,
    spend_requests: spend.requests,
    base_url: process.env.ANTHROPIC_BASE_URL ? new URL(process.env.ANTHROPIC_BASE_URL).host : null,
    error: clientError,
  };
}

export function validateSettings(body) {
  const fail = (m) => ({ error: m });
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("body must be a JSON object");
  const out = {};
  if ("api_key" in body) {
    if (body.api_key === null) out.apiKey = null;
    else if (typeof body.api_key === "string" && validKey(body.api_key.trim())) out.apiKey = body.api_key.trim();
    else return fail("api_key must be 20-400 printable characters without spaces, or null to remove it");
  }
  if ("model" in body) {
    if (!knownModel(body.model)) return fail(`model must be one of ${Object.keys(MODELS).join(", ")}`);
    out.model = body.model;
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

async function persist() {
  if (settings.remembered) {
    await writeFile(LOCAL_FILE, JSON.stringify({ api_key: settings.apiKey, model: settings.model, budget_usd: settings.budgetUsd }, null, 2), { mode: 0o600 });
  } else {
    await rm(LOCAL_FILE, { force: true });
  }
}

async function updateSettings(req, res) {
  if (!sameOrigin(req)) return req.resume(), sendJson(res, 403, { error: "cross-origin requests are not allowed" });
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return req.resume(), sendJson(res, 415, { error: "content-type must be application/json" });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return sendJson(res, e.status ?? 400, { error: e.status ? e.message : "invalid JSON", ...(e.kind ? { kind: e.kind } : {}) });
  }
  const v = validateSettings(body);
  if (v.error) return sendJson(res, 400, { error: v.error });
  if ("apiKey" in v) settings.apiKey = v.apiKey;
  if ("model" in v) settings.model = v.model;
  if ("remember" in v) settings.remembered = v.remember;
  if ("budgetUsd" in v) settings.budgetUsd = v.budgetUsd;
  if (v.resetSpend) Object.assign(spend, { usd: 0, requests: 0 });
  if ("apiKey" in v) buildClient();
  try {
    await persist();
  } catch (e) {
    console.warn(`could not save settings: ${e instanceof Error ? e.message : e}`);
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
  if (!sameOrigin(req)) return req.resume(), sendJson(res, 403, { error: "cross-origin requests are not allowed" });
  let deep = false;
  try {
    const raw = await readBody(req);
    deep = raw ? JSON.parse(raw).deep === true : false;
  } catch {
    deep = false;
  }
  if (!client) return sendJson(res, 200, { ok: false, kind: "auth", message: clientError });
  if (!credentialSource() && !process.env.ANTHROPIC_BASE_URL) return sendJson(res, 200, { ok: false, kind: "auth", message: NO_KEY });
  try {
    const m = await client.models.retrieve(settings.model);
    const out = { ok: true, model: m.id, display_name: m.display_name ?? m.id };
    if (!deep) return sendJson(res, 200, out);
    if (overBudget()) return sendJson(res, 200, { ok: false, ...budgetError(), message: budgetError().error });
    const t0 = Date.now();
    const r = await client.messages.create({
      model: settings.model,
      max_tokens: 2048,
      thinking: { type: "adaptive" },
      output_config: { effort: "low", format: { type: "json_schema", schema: PROBE_SCHEMA } },
      messages: [{ role: "user", content: "Connection test: answer with ok = true." }],
    });
    const usage = r.usage ?? {};
    const cost = record(usage, r.model);
    const text = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const structured = parsed?.ok === true;
    return sendJson(res, 200, { ...out, ok: structured, deep: true, structured, stop_reason: r.stop_reason, ms: Date.now() - t0, cost_usd: cost, ...(structured ? {} : { kind: "structured", message: `unexpected output (${r.stop_reason}): ${text.slice(0, 120)}` }) });
  } catch (e) {
    const kind = errorKind(e);
    const msg = e instanceof Error ? e.message : String(e);
    // A 400 that names the output format means structured outputs are not available on this account.
    return sendJson(res, 200, { ok: false, kind: kind === "bad_request" && /output_config|format|json_schema|structured/i.test(msg) ? "structured" : kind, status: e?.status ?? null, message: msg, deep });
  }
}

// ------------------------------------------------------------------ local match library

/** GET /api/library (index), /api/library/meta, /api/library/games/<id>: files of the library folder. */
async function library(req, res, rest) {
  if (!sameOrigin(req)) return sendJson(res, 403, { error: "cross-origin requests are not allowed" });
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

// ------------------------------------------------------------------ static files

const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".wasm", ".svg"]);
const zip = promisify(gzip);
const zipped = new Map(); // file -> { mtime, data }

async function body(file, st, accept) {
  const raw = () => readFile(file);
  if (!COMPRESSIBLE.has(path.extname(file).toLowerCase()) || st.size < 1024 || !/\bgzip\b/.test(accept ?? "")) return { data: await raw() };
  const hit = zipped.get(file);
  if (hit?.mtime === st.mtimeMs) return { data: hit.data, encoding: "gzip" };
  const data = await zip(await raw());
  zipped.set(file, { mtime: st.mtimeMs, data });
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
  const file = path.resolve(WEB, "." + rel);
  if (file !== WEB && !file.startsWith(WEB + path.sep)) return sendJson(res, 403, { error: "forbidden" });
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error("not a file");
    const { data, encoding } = await body(file, st, req.headers["accept-encoding"]);
    res.writeHead(200, {
      "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-cache", vary: "accept-encoding",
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
    if (url.pathname === "/api/assist/status") {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return sendJson(res, 200, { available: !!client, model: settings.model, credentials: credentialSource(), error: clientError });
    }
    if (url.pathname === "/api/settings") {
      if (req.method === "GET") {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: "cross-origin requests are not allowed" });
        return sendJson(res, 200, settingsView());
      }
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
    if (url.pathname === "/api/library" || url.pathname.startsWith("/api/library/")) return await library(req, res, url.pathname.slice("/api/library".length));
    if (url.pathname === "/api/assist") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      return await assist(req, res);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
    return await serveStatic(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    else res.end();
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.on("error", (e) => {
    if (e.code !== "EADDRINUSE") throw e;
    console.error(`Port ${PORT} is already in use: ARGUS may be running already (http://${HOST}:${PORT}). Otherwise choose another one, e.g. PORT=8766.`);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    const cred = credentialSource();
    console.log(`ARGUS on http://${HOST}:${PORT}  (model ${settings.model}; credentials: ${cred ?? "none found — enter an API key in Settings (⚙)"})`);
    // The SDK honours these from the environment; say so, so a proxy or injected header is never a surprise.
    if (process.env.ANTHROPIC_BASE_URL) console.log(`  note: ANTHROPIC_BASE_URL is set — requests go to ${new URL(process.env.ANTHROPIC_BASE_URL).host}`);
    if (process.env.ANTHROPIC_CUSTOM_HEADERS) console.log("  note: ANTHROPIC_CUSTOM_HEADERS is set — extra headers are added to every API request");
  });
}
