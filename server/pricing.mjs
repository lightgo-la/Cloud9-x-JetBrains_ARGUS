// Estimated USD cost of a response from its usage block. List prices per million tokens
// (input, output, cache read, 5-minute cache write). Unknown models fall back to Opus 5.5 prices.
// These are estimates for the coach's budget display; the Console's billing is authoritative.
export const PRICES = {
  "claude-opus-5-5": { in: 4, out: 20, read: 0.2, write: 5 },
  "claude-sonnet-5-5": { in: 2, out: 10, read: 0.1, write: 2.5 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, read: 0.01, write: 0.125 },
  // Possible server-side fallback targets.
  "claude-opus-5": { in: 5, out: 25, read: 0.5, write: 6.25 },
  "claude-opus-4-8": { in: 5, out: 25, read: 0.5, write: 6.25 },
  "claude-sonnet-5": { in: 2, out: 10, read: 0.2, write: 2.5 },
};

export function costUsd(usage, model) {
  if (!usage) return 0;
  const p = PRICES[model] ?? PRICES["claude-opus-5-5"];
  const c = ((usage.input_tokens ?? 0) * p.in + (usage.output_tokens ?? 0) * p.out + (usage.cache_read_input_tokens ?? 0) * p.read + (usage.cache_creation_input_tokens ?? 0) * p.write) / 1e6;
  return Math.round(c * 1e5) / 1e5;
}

/** Rough token count, on the high side: ~3 characters per token for ASCII, one per character otherwise (Korean). */
function roughTokens(text) {
  let wide = 0;
  for (const ch of text) if (ch.charCodeAt(0) > 127) wide++;
  return (text.length - wide) / 3 + wide;
}

/**
 * Follows a Messages stream so that an answer that never finishes (Stop, closed page, broken connection)
 * can still be priced. Input tokens are reported when the stream starts; output tokens only at the end,
 * so until then they are estimated from the text seen. Only a summary of the reasoning is streamed,
 * so a stop in the middle of long thinking is underestimated.
 */
export class UsageMeter {
  settled = false; // the final usage was recorded; nothing left to estimate
  #usage = null;
  #seen = 0;
  #final = false;
  constructor(model) {
    this.model = model;
  }
  /** False if the API rejected the request before answering: nothing was billed. */
  get started() {
    return this.#usage !== null;
  }
  add(event) {
    if (event.type === "message_start") {
      this.#usage = { ...event.message.usage };
      this.model = event.message.model ?? this.model;
    } else if (event.type === "message_delta" && event.usage) {
      for (const [k, v] of Object.entries(event.usage)) if (v != null) this.#usage[k] = v;
      this.#final = true;
    } else if (event.type === "content_block_start" && event.content_block.type === "fallback") {
      this.model = event.content_block.to?.model ?? this.model;
    } else if (event.type === "content_block_delta") {
      this.#seen += roughTokens(event.delta.text ?? event.delta.thinking ?? "");
    }
  }
  partial() {
    const out = this.#usage.output_tokens ?? 0;
    return { ...this.#usage, output_tokens: this.#final ? out : Math.max(out, Math.ceil(this.#seen)) };
  }
}

/**
 * Pulls complete scenario objects out of a structured-output JSON stream as it arrives:
 * `{"scenarios":[{...},{...}]}`. Each object at depth 3 (inside the array) is returned once it closes.
 */
export class ScenarioStream {
  constructor() {
    this.reset();
  }
  reset() {
    this.buf = "";
    this.depth = 0;
    this.inStr = false;
    this.esc = false;
    this.start = -1;
    this.pos = 0;
  }
  /** Feed text; returns the raw JSON strings of the scenario objects completed by it. */
  push(text) {
    this.buf += text;
    const done = [];
    for (; this.pos < this.buf.length; this.pos++) {
      const ch = this.buf[this.pos];
      if (this.inStr) {
        if (this.esc) this.esc = false;
        else if (ch === "\\") this.esc = true;
        else if (ch === '"') this.inStr = false;
        continue;
      }
      if (ch === '"') this.inStr = true;
      else if (ch === "{" || ch === "[") {
        this.depth++;
        if (this.depth === 3 && ch === "{") this.start = this.pos;
      } else if (ch === "}" || ch === "]") {
        if (this.depth === 3 && ch === "}" && this.start >= 0) {
          done.push(this.buf.slice(this.start, this.pos + 1));
          this.start = -1;
        }
        this.depth--;
      }
    }
    return done;
  }
}
