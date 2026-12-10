// The AI services ARGUS can talk to. Claude goes through its SDK (server.mjs); OpenAI (Responses API) and Gemini (Interactions API)
// are called here, and their streams are translated into the events of Claude's Messages API. The rest of the server — answers,
// scenarios, cost, stop, budget — therefore knows only one kind of stream.
//
// Nothing is stored at the provider (`store: false`): the browser keeps the conversation and sends it again, including the sealed
// reasoning each provider returns. A conversation can be continued with another provider; that one gets the texts only.
//
// Formats and prices as documented on 2026-12-08:
//   https://developers.openai.com/api/docs (Responses, reasoning, structured outputs, error codes)
//   https://ai.google.dev/gemini-api/docs (Interactions, streaming, thinking, API errors)

const trimSlash = (u) => u.replace(/\/+$/, "");

export const PROVIDERS = {
  anthropic: { name: "Claude", env: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], baseEnv: "ANTHROPIC_BASE_URL", localKey: "api_key" },
  openai: { name: "OpenAI", env: ["OPENAI_API_KEY"], baseEnv: "OPENAI_BASE_URL", base: "https://api.openai.com/v1", localKey: "openai_api_key" },
  gemini: { name: "Gemini", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], baseEnv: "GEMINI_BASE_URL", base: "https://generativelanguage.googleapis.com/v1beta", localKey: "gemini_api_key" },
};

/** Models offered in Settings, the suggested one of each service first. `fallback`: Claude's server-side refusal fallback (Haiku 5.5 does not have it). */
export const MODELS = {
  "claude-opus-5-5": { provider: "anthropic", fallback: true },
  "claude-sonnet-5-5": { provider: "anthropic", fallback: true },
  "claude-haiku-5-5": { provider: "anthropic", fallback: false },
  "gpt-6.2-sol": { provider: "openai" },
  "gpt-6.2-astra": { provider: "openai" },
  "gpt-6.1-terra": { provider: "openai" },
  "gpt-6-luna": { provider: "openai" },
  "gemini-4-hydrogen": { provider: "gemini" }, // also for free-tier keys, unlike the next two
  "gemini-4-neon": { provider: "gemini" },
  "gemini-4-carbon": { provider: "gemini" },
  "gemini-3.5-flash-lite": { provider: "gemini" },
};
export const knownModel = (m) => typeof m === "string" && Object.hasOwn(MODELS, m);
export const knownProvider = (p) => typeof p === "string" && Object.hasOwn(PROVIDERS, p);
export const modelsOf = (provider) => Object.keys(MODELS).filter((m) => MODELS[m].provider === provider);

const MAX_OUTPUT = 64000;
const baseUrl = (provider) => trimSlash(process.env[PROVIDERS[provider].baseEnv] || PROVIDERS[provider].base);

/** An error of a provider, with the kinds the browser has texts for. */
export class ProviderError extends Error {
  constructor(kind, message, status = null) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = status;
  }
}

/** Codes of both APIs that mean "declined for safety". They are answers of a kind, not failures. */
const BLOCKED = new Set(["safety", "recitation", "language", "prohibited_content", "spii", "blocklist", "jailbreak", "content_blocked", "content_filter", "content_policy_violation"]);
const NO_CREDIT = new Set(["insufficient_quota", "payment_required", "quota_exceeded", "billing_hard_limit_reached", "billing_not_active"]);

export function providerError(status, error = {}) {
  // Google sends the HTTP number as `code` and the name as `status` ({"code": 429, "status": "RESOURCE_EXHAUSTED"}): the name says more.
  const code = String((typeof error?.code === "number" ? error?.status : error?.code) ?? error?.status ?? error?.type ?? "").toLowerCase();
  const message = String(error?.message ?? `HTTP ${status ?? "?"}`).slice(0, 600);
  const is = (...c) => c.includes(code);
  let kind = "api";
  if (NO_CREDIT.has(code) || status === 402) kind = "quota";
  else if (status === 401 || is("authentication", "invalid_api_key", "unauthenticated") || /api key not (valid|found)|incorrect api key/i.test(message)) kind = "auth";
  else if (status === 403 || is("permission_denied")) kind = "permission";
  else if (status === 404 || is("not_found", "model_not_found")) kind = "permission"; // unknown to this account
  else if (status === 429 || is("rate_limit_exceeded", "too_many_requests")) kind = "rate_limit";
  else if (status >= 500 || is("api_error", "server_error", "service_unavailable", "deadline_exceeded", "gateway_timeout")) kind = "server";
  else if (status >= 400 || is("invalid_request", "failed_precondition", "invalid_prompt")) kind = "bad_request";
  const e = new ProviderError(kind, message, typeof status === "number" ? status : null);
  if (BLOCKED.has(code)) e.blocked = code;
  return e;
}

const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/** fetch with the retries the Claude SDK also does: twice, for a busy or failing service, before anything was streamed. */
async function request(url, init, { retries = 2, wait = 500 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res = null;
    let error;
    try {
      // A redirect would carry the key to another host.
      res = await fetch(url, { redirect: "error", ...init });
      if (res.ok) return res;
      const body = await res.json().catch(() => ({}));
      error = providerError(res.status, (Array.isArray(body) ? body[0] : body)?.error);
    } catch (e) {
      if (init.signal?.aborted) throw e;
      error = new ProviderError("network", e?.cause?.message ?? e?.message ?? "connection failed");
    }
    if (attempt >= retries || !["rate_limit", "server", "network"].includes(error.kind)) throw error;
    const after = Number(res?.headers.get("retry-after"));
    if (after > 20) throw error; // the coach should not wait that long without a word
    await pause(after > 0 ? after * 1000 : wait * 2 ** attempt, init.signal);
  }
}

/** The JSON payloads of a server-sent event stream. Accepts LF and CRLF, and events split anywhere. */
export async function* sseJson(body) {
  const dec = new TextDecoder();
  let buf = "";
  const payload = (chunk) => chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
  for await (const part of body) {
    buf = (buf + dec.decode(part, { stream: true })).replace(/\r\n/g, "\n");
    let cut;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const data = payload(buf.slice(0, cut));
      buf = buf.slice(cut + 2);
      if (data && data !== "[DONE]") yield JSON.parse(data);
    }
  }
  const data = payload(buf);
  if (data && data !== "[DONE]") yield JSON.parse(data);
}

// ------------------------------------------------------------------ conversations

const textOf = (content) => (typeof content === "string" ? content : content.filter((b) => b.type === "text").map((b) => b.text).join(""));
const parts = (content) => (typeof content === "string" ? [content] : content.filter((b) => b.type === "text").map((b) => b.text));
const replayed = (content, provider) => (Array.isArray(content) ? content.find((b) => b.type === "replay" && b.provider === provider && Array.isArray(b.items)) : null);

const CUT_OFF = "(The answer was cut off before any text.)";

/**
 * Earlier turns as Claude takes them: without what another provider left for itself, without empty texts, and, where a fallback model
 * took over in mid-answer, without the reasoning of the one before. The marker of the change stays in its place.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#continuing-the-conversation
 */
export function forClaude(messages) {
  return messages.map((m) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return m;
    const change = m.content.map((b) => b.type).lastIndexOf("fallback");
    const keep = m.content.filter((b, i) => b.type !== "replay" && !(b.type === "text" && !b.text) && !(i < change && (b.type === "thinking" || b.type === "redacted_thinking")));
    return keep.length === m.content.length ? m : { ...m, content: keep.some((b) => b.type === "text") ? keep : [...keep, { type: "text", text: CUT_OFF }] };
  });
}

export function openaiInput(messages) {
  return messages.flatMap((m) => {
    if (m.role === "user") return [{ role: "user", content: parts(m.content).map((text) => ({ type: "input_text", text })) }];
    // Reasoning goes back only sealed: with `store: false` OpenAI keeps nothing it could look up by id.
    const items = replayed(m.content, "openai")?.items?.filter((it) => it.type !== "reasoning" || it.encrypted_content);
    return items?.length ? items : [{ role: "assistant", content: textOf(m.content) || CUT_OFF }];
  });
}

function geminiInput(messages) {
  const text = (t) => ({ type: "text", text: t });
  return messages.flatMap((m) => {
    if (m.role === "user") return [{ type: "user_input", content: parts(m.content).map(text) }];
    return replayed(m.content, "gemini")?.items ?? [{ type: "model_output", content: [text(textOf(m.content) || CUT_OFF)] }];
  });
}

// ------------------------------------------------------------------ requests

function openaiBody({ model, effort, system, messages, schema }) {
  return {
    model,
    store: false,
    include: ["reasoning.encrypted_content"], // nothing is stored: the reasoning comes back sealed, to be sent with the next question
    stream: true,
    max_output_tokens: MAX_OUTPUT,
    instructions: parts(system).join("\n\n"),
    input: openaiInput(messages),
    reasoning: { effort, summary: "auto" },
    ...(schema ? { text: { format: { type: "json_schema", name: "argus", strict: true, schema } } } : {}),
  };
}

function geminiBody({ model, effort, system, messages, schema }) {
  const instruction = parts(system).join("\n\n");
  return {
    model,
    store: false,
    stream: true,
    ...(instruction ? { system_instruction: instruction } : {}),
    input: geminiInput(messages),
    generation_config: { thinking_level: effort, thinking_summaries: "auto", max_output_tokens: MAX_OUTPUT },
    ...(schema ? { response_format: { type: "text", mime_type: "application/json", schema } } : {}),
  };
}

const headers = (provider, key) =>
  provider === "openai" ? { "content-type": "application/json", authorization: `Bearer ${key}` } : { "content-type": "application/json", "x-goog-api-key": key, "api-revision": "2026-05-20" };

/** Output items carry empty fields that are not accepted as input. */
const withoutNulls = (item) => Object.fromEntries(Object.entries(item).filter(([, v]) => v !== null));

/** Both count cached tokens as part of the input; Claude (and the price list) counts them separately. */
const openaiUsage = (u = {}) => {
  const read = u.input_tokens_details?.cached_tokens ?? 0;
  const write = u.input_tokens_details?.cache_write_tokens ?? 0;
  return { input_tokens: Math.max(0, (u.input_tokens ?? 0) - read - write), output_tokens: u.output_tokens ?? 0, cache_read_input_tokens: read, cache_creation_input_tokens: write };
};
const geminiUsage = (u = {}) => {
  const read = u.total_cached_tokens ?? 0;
  return { input_tokens: Math.max(0, (u.total_input_tokens ?? 0) - read), output_tokens: (u.total_output_tokens ?? 0) + (u.total_thought_tokens ?? 0), cache_read_input_tokens: read, cache_creation_input_tokens: 0 };
};

/**
 * Turns the events of a provider into calls on `out`: thinking(text), text(text), and at the end
 * `{ stop: "end_turn" | "max_tokens" | "refusal", category, usage, model, items }`.
 */
async function* readOpenai(events, out) {
  let refusal = false;
  let summaries = 0;
  for await (const e of events) {
    if (e.type === "response.output_item.added" && e.item?.type === "reasoning") yield* out.thinking("");
    else if (e.type === "response.reasoning_summary_part.added" && summaries++) yield* out.thinking("\n\n");
    else if (e.type === "response.reasoning_summary_text.delta") yield* out.thinking(e.delta);
    else if (e.type === "response.output_text.delta") yield* out.text(e.delta);
    else if (e.type === "response.refusal.delta") {
      refusal = true;
      yield* out.text(e.delta);
    } else if (e.type === "response.completed" || e.type === "response.incomplete") {
      const r = e.response;
      const filtered = r.incomplete_details?.reason === "content_filter";
      return { stop: refusal || filtered ? "refusal" : r.status === "incomplete" || e.type === "response.incomplete" ? "max_tokens" : "end_turn", category: filtered ? "content_filter" : null, usage: openaiUsage(r.usage), model: r.model, items: (r.output ?? []).map(withoutNulls) };
    } else if (e.type === "response.failed") throw providerError(null, e.response?.error ?? { message: "the response failed" });
    else if (e.type === "error") throw providerError(null, e.error ?? e);
  }
  return null;
}

async function* readGemini(events, out) {
  const steps = [];
  for await (const e of events) {
    if (e.event_type === "step.start") {
      steps[e.index] = { ...e.step };
      if (e.step.type === "thought") yield* out.thinking("");
      for (const c of e.step.type === "model_output" ? e.step.content ?? [] : []) if (c.text) yield* out.text(c.text);
    } else if (e.event_type === "step.delta") {
      const s = steps[e.index];
      const d = e.delta;
      if (!s) continue;
      if (d.type === "text") {
        const last = (s.content ??= []).at(-1);
        if (last?.type === "text") last.text += d.text;
        else s.content.push({ type: "text", text: d.text });
        yield* out.text(d.text);
      } else if (d.type === "thought_summary") {
        (s.summary ??= []).push(d.content);
        if (d.content?.text) yield* out.thinking(d.content.text);
      } else if (d.type === "thought_signature") s.signature = (s.signature ?? "") + d.signature;
    } else if (e.event_type === "interaction.completed") {
      const i = e.interaction;
      if (i.status === "failed") throw providerError(null, i.errors?.[0] ?? { message: "the interaction failed" });
      return { stop: i.status === "completed" ? "end_turn" : "max_tokens", category: null, usage: geminiUsage(i.usage), model: i.model, items: steps.filter(Boolean) };
    } else if (e.event_type === "error") throw providerError(null, e.error);
  }
  return null;
}

/**
 * Like `client.beta.messages.stream`: an async iterable of Messages events with `abort()` and `finalMessage()`.
 * `content` of the final message holds the text and a `replay` block with the provider's own items for the next question.
 */
export function openStream({ key, ...req }) {
  const provider = MODELS[req.model].provider;
  const ctl = new AbortController();
  let final = null;

  async function* run() {
    const url = `${baseUrl(provider)}/${provider === "openai" ? "responses" : "interactions"}`;
    const send = (body) => request(url, { method: "POST", headers: headers(provider, key), body: JSON.stringify(body), signal: ctl.signal });
    const body = provider === "openai" ? openaiBody(req) : geminiBody(req);
    const refused = (category, model, usage) => ({ model, stop_reason: "refusal", stop_details: { category }, usage, content: [] });
    let res;
    try {
      res = await send(body).catch((e) => {
        // OpenAI gives reasoning summaries to verified organisations only; the answer is worth more than the summary.
        if (provider !== "openai" || !(e.kind === "bad_request" || e.kind === "permission") || !/summar|verif/i.test(e.message)) throw e;
        const { summary, ...reasoning } = body.reasoning;
        return send({ ...body, reasoning });
      });
    } catch (e) {
      if (!e.blocked) throw e;
      final = refused(e.blocked, req.model, {});
      return;
    }

    // Input is reported at the end only: until then it is estimated from what was sent, so that Stop does not look free.
    const sent = JSON.stringify(body.input) + (body.instructions ?? body.system_instruction ?? "");
    yield { type: "message_start", message: { model: req.model, usage: { input_tokens: roughTokens(sent), output_tokens: 0 } } };
    let open = null;
    let text = "";
    const block = function* (kind, delta) {
      if (open !== kind) yield { type: "content_block_start", content_block: { type: kind } };
      open = kind;
      if (delta) yield { type: "content_block_delta", delta };
    };
    const out = {
      thinking: (t) => block("thinking", t && { type: "thinking_delta", thinking: t }),
      text(t) {
        text += t;
        return block("text", t && { type: "text_delta", text: t });
      },
    };
    let end;
    try {
      end = yield* (provider === "openai" ? readOpenai : readGemini)(sseJson(res.body), out);
    } catch (e) {
      if (e.blocked) {
        final = refused(e.blocked, req.model, { input_tokens: roughTokens(sent), output_tokens: roughTokens(text) });
        return;
      }
      if (e instanceof ProviderError || ctl.signal.aborted) throw e;
      throw new ProviderError("network", `the answer broke off: ${e.message}`);
    }
    if (!end) throw new ProviderError("network", "the answer ended early");
    const usage = end.usage;
    yield { type: "message_delta", delta: { stop_reason: end.stop }, usage };
    final = { model: end.model ?? req.model, stop_reason: end.stop, stop_details: { category: end.category }, usage, content: [{ type: "text", text }, { type: "replay", provider, items: end.items }] };
  }

  return {
    [Symbol.asyncIterator]: run,
    abort: () => ctl.abort(),
    finalMessage: async () => final,
  };
}

/** Checks key and model without generating anything. */
export async function findModel(model, key) {
  const provider = MODELS[model].provider;
  const r = await request(`${baseUrl(provider)}/models/${encodeURIComponent(model)}`, { headers: headers(provider, key) });
  const j = await r.json();
  return { id: model, display_name: j.displayName ?? j.display_name ?? model };
}

/** Rough token count, on the high side: ~3 characters per token for ASCII, one per character otherwise (Korean). */
export function roughTokens(text) {
  let wide = 0;
  for (const ch of text) if (ch.charCodeAt(0) > 127) wide++;
  return Math.ceil((text.length - wide) / 3 + wide);
}
