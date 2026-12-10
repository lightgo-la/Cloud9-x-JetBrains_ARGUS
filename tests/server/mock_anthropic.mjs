// A local stand-in for POST /v1/messages (streaming) so ARGUS Assist can be tested without
// spending money. Point the SDK at it with ANTHROPIC_BASE_URL. Records every request.
//
// Behaviour is chosen by a marker in the last user message:
//   [[refuse]]   stream some text, then stop_reason "refusal" (category "cyber")
//   [[error429]] HTTP 429 rate_limit_error (x-should-retry: false, so the SDK does not retry)
//   [[error401]] HTTP 401 authentication_error
//   [[fallback]] a pre-output fallback block, then text
//   [[midfallback]]  a fallback in the middle of the text: the second model writes on ([[restart]]: starts over)
//   [[overloaded]]   some text, then an error event; [[dropped]]: some text, then the connection closes
//   [[slow]]     text deltas 150 ms apart (for abort tests; scenarios too)
//   [[badjson]], [[truncate]]  scenarios: output that is not valid JSON, or cut off at max_tokens
//   otherwise    an empty-text thinking block, then a Markdown echo of what was received
//
// Like the real API on accounts created since 2026-08-31, a replayed thinking block is accepted only
// after the exact `system` + messages that produced it; an edited history is answered with a 400.
import http from "node:http";

/** What a thinking block is bound to: system and earlier messages, without cache markers and thinking. */
function prefixOf(body, count) {
  const blocks = (c) => (typeof c === "string" ? [{ type: "text", text: c }] : c).filter((b) => b.type !== "thinking").map(({ cache_control, ...b }) => b);
  return JSON.stringify([blocks(body.system ?? []), body.messages.slice(0, count).map((m) => [m.role, blocks(m.content)])]);
}

export function startMock(port = 0) {
  const requests = [];
  const modelRequests = [];
  const bound = new Map(); // thinking signature -> the prefix it was produced after
  const flags = { rejectStructured: false }; // set by tests: answer output_config.format with a 400
  const server = http.createServer((req, res) => {
    const model = /^\/v1\/models\/([\w.-]+)/.exec(req.url);
    if (req.method === "GET" && model) {
      // Models API: "bad-key-…" is rejected, anything else authenticates.
      const key = req.headers["x-api-key"] ?? (req.headers.authorization ?? "").replace(/^Bearer /, "");
      modelRequests.push({ model: model[1], key });
      if (key.startsWith("bad-key")) {
        res.writeHead(401, { "content-type": "application/json", "x-should-retry": "false" });
        res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "model", id: model[1], display_name: `Mock ${model[1]}`, created_at: "2026-01-01T00:00:00Z" }));
      }
      return;
    }
    if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
      res.writeHead(404).end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = JSON.parse(raw);
      const record = { headers: req.headers, body, aborted: false, completed: false };
      requests.push(record);
      if (body.stream !== true) return res.writeHead(500).end("ARGUS streams every request");
      if (flags.rejectStructured && body.output_config?.format) {
        res.writeHead(400, { "content-type": "application/json", "x-should-retry": "false" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "output_config.format: structured outputs are not available for this organization" } }));
        return;
      }
      const last = body.messages.at(-1);
      const text = typeof last.content === "string" ? last.content : last.content.map((b) => b.text ?? "").join("");
      const errJson = (status, type) => {
        res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false", "request-id": "req_mock" });
        res.end(JSON.stringify({ type: "error", error: { type, message: `mock ${type}` } }));
      };
      // What a fallback model took over from: its reasoning must not come back, and no text may be empty.
      for (const m of body.messages.filter((m) => m.role === "assistant" && Array.isArray(m.content))) {
        const change = m.content.map((b) => b.type).lastIndexOf("fallback");
        if (m.content.some((b, i) => i < change && b.type === "thinking")) return errJson(400, "thinking_before_fallback");
        if (!m.content.length || m.content.some((b) => b.type === "text" && !b.text)) return errJson(400, "empty_text");
      }
      for (const [i, m] of body.messages.entries()) {
        for (const [k, b] of (Array.isArray(m.content) ? m.content : []).entries()) {
          if (b.type !== "thinking" || !bound.has(b.signature) || bound.get(b.signature) === prefixOf(body, i)) continue;
          res.writeHead(400, { "content-type": "application/json", "x-should-retry": "false" });
          res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `messages.${i}.content.${k}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.` } }));
          return;
        }
      }
      if (text.includes("[[error429]]")) return errJson(429, "rate_limit_error");
      if (text.includes("[[error401]]")) return errJson(401, "authentication_error");

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.on("close", () => {
        if (!record.completed) record.aborted = true;
      });
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      const fallback = text.includes("[[fallback]]");
      const model = fallback ? "claude-opus-4-8" : body.model;
      ev("message_start", { message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 1, cache_read_input_tokens: requests.length > 1 ? 900 : 0, cache_creation_input_tokens: requests.length > 1 ? 0 : 900 } } });
      let index = 0;
      if (fallback) {
        ev("content_block_start", { index, content_block: { type: "fallback", from: { model: body.model }, to: { model: "claude-opus-4-8" } } });
        ev("content_block_stop", { index });
        index++;
      }
      ev("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
      if (body.thinking?.display === "summarized") {
        ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: "Weighing the scouting numbers. " } });
        ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: "Checking sample sizes." } });
      }
      const signature = `sig-${requests.length}`;
      bound.set(signature, prefixOf(body, body.messages.length));
      ev("content_block_delta", { index, delta: { type: "signature_delta", signature } });
      ev("content_block_stop", { index });
      index++;

      const mid = text.includes("[[midfallback]]");
      const pause = () => new Promise((r) => setTimeout(r, 150));
      /** The text of the answer, with whatever the marker asks for in the middle, and the end of the stream. */
      const write = async (whole, size, output, stop = { stop_reason: "end_turn" }) => {
        const chunks = whole.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"));
        const half = Math.ceil(chunks.length / 2);
        ev("content_block_start", { index, content_block: { type: "text", text: "" } });
        for (let i = 0; i < chunks.length; i++) {
          if (res.destroyed) return;
          if (i === half && text.includes("[[overloaded]]")) {
            res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`);
            return res.end();
          }
          if (i === half && text.includes("[[dropped]]")) return pause().then(() => res.destroy()); // what was written arrives first
          if (i === half && mid) {
            ev("content_block_stop", { index });
            ev("content_block_start", { index: index + 1, content_block: { type: "fallback", from: { model: body.model }, to: { model: "claude-opus-4-8" } } });
            ev("content_block_stop", { index: index + 1 });
            ev("content_block_start", { index: index + 2, content_block: { type: "thinking", thinking: "", signature: "" } });
            ev("content_block_delta", { index: index + 2, delta: { type: "signature_delta", signature: `${signature}-second` } });
            ev("content_block_stop", { index: index + 2 });
            index += 3;
            ev("content_block_start", { index, content_block: { type: "text", text: "" } });
            if (text.includes("[[restart]]")) ev("content_block_delta", { index, delta: { type: "text_delta", text: chunks.slice(0, half).join("") } });
          }
          ev("content_block_delta", { index, delta: { type: "text_delta", text: chunks[i] } });
          if (text.includes("[[slow]]")) await pause();
        }
        ev("content_block_stop", { index });
        const tokens = (t) => ({ input_tokens: 1000, output_tokens: t, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null });
        ev("message_delta", { delta: { stop_sequence: null, ...stop }, usage: mid ? { ...tokens(output), iterations: [{ type: "message", model: body.model, ...tokens(500) }, { type: "fallback_message", model: "claude-opus-4-8", ...tokens(output) }] } : { output_tokens: output } });
        ev("message_stop", {});
        record.completed = true;
        res.end();
      };

      // Scenarios carry context + language in `system`, Assist in the user turns: the latest context counts.
      const screen = body.messages.flatMap((m) => (m.role === "user" && Array.isArray(m.content) ? m.content : [])).findLast((b) => b.text.startsWith("<argus_context "));
      const ctx = [...(body.system ?? []).slice(1), ...(screen ? [screen] : []), { text }].map((b) => b.text).join(" ");
      if (body.output_config?.format?.schema.properties.ok) return write('{"ok":true}', 200, 40); // the Settings deep test
      if (body.output_config?.format?.type === "json_schema" && !body.output_config.format.schema.properties.scenarios.items.properties.plan) {
        // A translation: the same texts, marked with the language asked for.
        const into = /Translate into (\w+)/.exec(ctx)?.[1];
        const mark = (x) => (x ? `${into === "Korean" ? "번역" : "Translated"}: ${x}` : x);
        const plans = JSON.parse(/<plans>\n([^]*)\n<\/plans>/.exec(text)[1]).plans;
        const out = plans.map((p) => ({ title: mark(p.title), summary: mark(p.summary), phases: p.phases.map((ph) => ({ goal: mark(ph.goal), actions: ph.actions.map(mark) })), win_conditions: p.win_conditions.map(mark), risks: p.risks.map(mark), opponent_response: mark(p.opponent_response), evidence: p.evidence.map(mark) }));
        return write(JSON.stringify({ scenarios: text.includes("[[badjson]]") ? out.slice(1) : out }), 200, 300);
      }
      if (body.output_config?.format?.type === "json_schema") {
        // Structured output: a schema-shaped scenario list (or broken JSON on request).
        const n = Number(/Generate (\d) distinct/.exec(text)?.[1] ?? 3);
        const korean = /Write all text in Korean/.test(ctx);
        const team = /"opponent_team":"([^"]+)"/.exec(ctx)?.[1] ?? "opponent";
        const plans = [
          { jungle_start: "topside", level1: "defend", first_gank: "none", gank_timing: "standard", jungle_focus: "counter_gank", vision: "medium", objective_focus: "balanced", lane_swap: false, late_formation: "grouped", tempo: "balanced" },
          { jungle_start: "botside", level1: "invade", first_gank: "bot", gank_timing: "early", jungle_focus: "gank", vision: "medium", objective_focus: "dragon", lane_swap: false, late_formation: "one_four", tempo: "early" },
          { jungle_start: "topside", level1: "standard", first_gank: "none", gank_timing: "standard", jungle_focus: "farm", vision: "high", objective_focus: "top_side", lane_swap: true, late_formation: "one_three_one", tempo: "scaling" },
        ];
        const scen = Array.from({ length: n }, (_, i) => ({
          title: `${korean ? "시나리오" : "Scenario"} ${i + 1} vs ${team}`,
          summary: `Mock summary ${i + 1}${text.includes("Coaches' intent") ? " (intent received)" : ""}`,
          plan: plans[i % 3],
          phases: [{ window: "0:00-4:00", goal: "Start", actions: ["ward river", "track jungler"] }, { window: "20:00+", goal: "Close", actions: ["siege"] }],
          win_conditions: ["win condition"], risks: ["risk"], opponent_response: "they adapt", evidence: [`gank_share from context of ${team}`],
        }));
        let json = JSON.stringify({ scenarios: scen });
        if (text.includes("[[badjson]]")) json = json.slice(0, -5);
        return write(json, 200, 900, { stop_reason: text.includes("[[truncate]]") ? "max_tokens" : "end_turn" });
      }
      const tab = /tab="(\w+)"/.exec(ctx)?.[1] ?? "?";
      const team = /"team":"([^"]+)"/.exec(ctx)?.[1] ?? "-";
      const firstRec = /"recommendations":\{[^]*?"champ":"([^"]+)"/.exec(ctx)?.[1] ?? "-";
      const reply = [
        `### Mock answer (${tab})`,
        `- team: **${team}**`,
        `- top recommendation: ${firstRec}`,
        `- messages received: ${body.messages.length}`,
        `- language: ${/Reply in (\w+)/.exec(ctx)?.[1] ?? "?"}`,
        "",
        "| metric | value |",
        "|---|---|",
        `| effort | ${body.output_config?.effort} |`,
      ].join("\n");
      const refuse = text.includes("[[refuse]]");
      await write(reply, 24, 87, refuse ? { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } } : undefined);
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, requests, modelRequests, flags, port: server.address().port })));
}

if (process.argv[1] && process.argv[1].endsWith("mock_anthropic.mjs")) {
  const { port } = await startMock(Number(process.argv[2] ?? 0));
  console.log(`mock Anthropic API on http://127.0.0.1:${port}`);
}
