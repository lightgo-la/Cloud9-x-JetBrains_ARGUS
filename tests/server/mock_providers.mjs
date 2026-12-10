// Local stand-ins for the OpenAI Responses API and the Gemini Interactions API, so that ARGUS can be tested without keys or cost.
// They follow the documentation of 2026-12-08 and refuse what the real ones refuse: wrong shapes, unknown fields, a changed history.
// They cannot prove that the real services answer the same way; `node tests/live/run.mjs` can (with a key).
//
// Markers in the last question: [[refuse]] [[block]] [[error429]] [[busy]] (503 once) [[quota]] [[drop]] [[cut]] [[unverified]] [[slow]]
import http from "node:http";

const PLAN = { jungle_start: "topside", level1: "defend", first_gank: "none", gank_timing: "standard", jungle_focus: "counter_gank", vision: "medium", objective_focus: "balanced", lane_swap: false, late_formation: "grouped", tempo: "balanced" };
const scenarios = (n, who) => JSON.stringify({ scenarios: Array.from({ length: n }, (_, i) => ({ title: `${who} plan ${i + 1}`, summary: "s", plan: PLAN, phases: [{ window: "0:00-4:00", goal: "g", actions: ["a"] }], win_conditions: ["w"], risks: ["r"], opponent_response: "o", evidence: ["e"] })) });

/** Every object must be closed and require all fields: OpenAI's strict mode rejects anything else. */
function strictProblem(s, at = "schema") {
  if (s.type === "object") {
    if (s.additionalProperties !== false) return `${at}: additionalProperties must be false`;
    const keys = Object.keys(s.properties);
    if (keys.some((k) => !s.required?.includes(k))) return `${at}: every property must be required`;
    for (const k of keys) {
      const p = strictProblem(s.properties[k], `${at}.${k}`);
      if (p) return p;
    }
  }
  return s.type === "array" ? strictProblem(s.items, `${at}[]`) : null;
}

export function startProviders() {
  const requests = [];
  const sealed = new Map(); // sealed reasoning -> the history it was produced after
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const openai = req.url.startsWith("/v1/");
      const key = openai ? (req.headers.authorization ?? "").replace(/^Bearer /, "") : req.headers["x-goog-api-key"] ?? "";
      const rec = { provider: openai ? "openai" : "gemini", url: req.url, key, headers: req.headers, body: raw ? JSON.parse(raw) : null, aborted: false, completed: false };
      requests.push(rec);
      const fail = (status, code, message, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        // As the two APIs send them: OpenAI names the error in `code`, Google gives the HTTP number there and the name in `status`.
        res.end(JSON.stringify({ error: openai ? { code, message } : { code: status, message, status: code } }));
      };
      if (key.startsWith("bad-key")) return openai ? fail(401, "invalid_api_key", "Incorrect API key provided") : fail(400, "invalid_request", "API key not valid. Please pass a valid API key.");
      const model = /^\/v1(?:beta)?\/models\/([\w.-]+)$/.exec(req.url)?.[1];
      if (model) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(openai ? { id: model, object: "model" } : { name: `models/${model}`, displayName: `Mock ${model}` }));
      }
      const b = rec.body;
      const allowed = openai ? ["model", "store", "include", "stream", "max_output_tokens", "instructions", "input", "reasoning", "text"] : ["model", "store", "stream", "system_instruction", "input", "generation_config", "response_format"];
      const unknown = Object.keys(b).filter((k) => !allowed.includes(k));
      if (req.url !== (openai ? "/v1/responses" : "/v1beta/interactions")) return fail(404, "not_found", req.url);
      if (unknown.length) return fail(400, "parameter_unknown", unknown.join());
      if (!openai && req.headers["api-revision"] !== "2026-05-20") return fail(400, "invalid_request", "Api-Revision");
      if (b.store !== false) return fail(400, "invalid_request", "these tests want nothing stored");
      const effort = openai ? b.reasoning?.effort : b.generation_config?.thinking_level;
      if (!["low", "medium", "high"].includes(effort)) return fail(400, "invalid_request", `effort ${effort}`);

      // The history: user turns, own items with sealed reasoning, or plain answers of another provider.
      for (const [i, it] of b.input.entries()) {
        const ok = openai
          ? (it.role === "user" && it.content.every((c) => c.type === "input_text" && c.text)) || (it.role === "assistant" && (typeof it.content === "string" || it.type === "message")) || (it.type === "reasoning" && it.encrypted_content)
          : (["user_input", "model_output"].includes(it.type) && it.content.every((c) => c.type === "text" && c.text)) || (it.type === "thought" && it.signature);
        if (!ok) return fail(400, "invalid_request", `input[${i}]: ${JSON.stringify(it).slice(0, 120)}`);
        const seal = openai ? it.encrypted_content : it.signature;
        if (seal && sealed.get(seal) !== JSON.stringify(b.input.slice(0, i))) return fail(400, "invalid_request", `input[${i}]: the reasoning belongs to another history`);
      }
      const last = b.input.at(-1).content.map((c) => c.text).join("\n");
      const system = openai ? b.instructions : b.system_instruction ?? "";
      const has = (m) => last.includes(`[[${m}]]`);
      const schema = openai ? b.text?.format?.schema : b.response_format?.schema;
      if (schema && openai && (b.text.format.type !== "json_schema" || !b.text.format.name || b.text.format.strict !== true || strictProblem(schema))) return fail(400, "invalid_json_schema", strictProblem(schema) ?? "format");
      if (schema && !openai && (b.response_format.type !== "text" || b.response_format.mime_type !== "application/json")) return fail(400, "invalid_request", "response_format");
      if (has("error429")) return fail(429, "rate_limit_exceeded", "slow down", { "retry-after": "60" });
      if (has("busy") && requests.filter((r) => JSON.stringify(r.body?.input) === JSON.stringify(b.input)).length === 1) return fail(503, "service_unavailable", "try again");
      if (has("quota")) return openai ? fail(429, "insufficient_quota", "You exceeded your current quota") : fail(402, "payment_required", "Prepay credit balance is depleted");
      if (has("unverified") && openai && b.reasoning.summary) return fail(400, "unsupported_value", "Your organization must be verified to generate reasoning summaries.");
      if (has("block") && !openai) return fail(400, "safety", "Request blocked due to safety violations (harmful content).");

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.on("close", () => (rec.aborted = !rec.completed));
      const nl = openai ? "\n" : "\r\n"; // both are legal in an event stream
      const ev = (name, data) => res.write(`event: ${name}${nl}data: ${JSON.stringify(openai ? { type: name, ...data } : { ...data, event_type: name })}${nl}${nl}`);
      const n = Number(/Generate (\d) distinct/.exec(last)?.[1] ?? 0);
      const probe = schema?.properties?.ok;
      const ctx = b.input.flatMap((i) => (Array.isArray(i.content) ? i.content : [])).map((c) => c.text ?? "").join("\n") + system;
      const text = probe ? '{"ok":true}' : schema ? scenarios(n, rec.provider) : `### ${rec.provider} answer\n- team: **${[...ctx.matchAll(/"team":"([^"]+)"/g)].at(-1)?.[1]}**\n- ${/Reply in (\w+)/.exec(last)?.[1]} 한국어`;
      const seal = `seal-${rec.provider}-${requests.length}`;
      sealed.set(seal, JSON.stringify(b.input));
      const chunks = text.match(/[\s\S]{1,40}/g);
      const wait = () => (has("slow") ? new Promise((r) => setTimeout(r, 150)) : null);
      const end = () => {
        rec.completed = true;
        res.end(openai ? undefined : "event: done\r\ndata: [DONE]\r\n\r\n");
      };
      if (openai) {
        // Without `include`, a response that is not stored has no sealed reasoning (and its id cannot be looked up later).
        const reasoning = { id: "rs_1", type: "reasoning", status: null, summary: [{ type: "summary_text", text: "Looking at wards." }], encrypted_content: b.include?.includes("reasoning.encrypted_content") ? seal : null };
        ev("response.created", { response: { id: "resp_1", status: "in_progress" } });
        ev("response.output_item.added", { output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } });
        if (b.reasoning.summary) for (const t of ["Looking at wards.", "Checking samples."]) ev("response.reasoning_summary_part.added", {}), ev("response.reasoning_summary_text.delta", { delta: t });
        if (has("refuse")) ev("response.refusal.delta", { delta: "I can't help with that." });
        else
          for (const c of chunks) {
            if (res.destroyed) return;
            ev("response.output_text.delta", { delta: c });
            await wait();
            if (has("drop")) return res.destroy();
          }
        const usage = { input_tokens: 12000, input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 }, output_tokens: 500, output_tokens_details: { reasoning_tokens: 300 } };
        const message = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [has("refuse") ? { type: "refusal", refusal: "I can't help with that." } : { type: "output_text", text, annotations: [] }] };
        if (has("block")) ev("response.failed", { response: { error: { code: "content_filter", message: "filtered" } } });
        else ev(has("cut") ? "response.incomplete" : "response.completed", { response: { status: has("cut") ? "incomplete" : "completed", incomplete_details: has("cut") ? { reason: "max_output_tokens" } : null, model: `${b.model}-2026-11-02`, output: [reasoning, message], usage } });
        return end();
      }
      ev("interaction.created", { interaction: { id: "v1", status: "in_progress", model: b.model } });
      ev("step.start", { index: 0, step: { type: "thought" } });
      ev("step.delta", { index: 0, delta: { type: "thought_summary", content: { type: "text", text: "Looking at wards." } } });
      ev("step.delta", { index: 0, delta: { type: "thought_signature", signature: seal } });
      ev("step.stop", { index: 0 });
      ev("step.start", { index: 1, step: { type: "model_output" } });
      for (const c of chunks) {
        if (res.destroyed) return;
        ev("step.delta", { index: 1, delta: { type: "text", text: c } });
        await wait();
        if (has("drop")) return res.destroy();
      }
      ev("step.stop", { index: 1 });
      if (has("refuse")) ev("error", { error: { code: "safety", message: "blocked" } });
      else ev("interaction.completed", { interaction: { id: "v1", status: has("cut") ? "incomplete" : "completed", model: b.model, usage: { total_input_tokens: 12000, total_cached_tokens: 4000, total_output_tokens: 200, total_thought_tokens: 300 } } });
      end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port })));
}
