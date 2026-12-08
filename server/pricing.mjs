import { roughTokens } from "./providers.mjs";

// Estimated USD cost of a response from its usage block. List prices per million tokens
// (input, output, cache read, 5-minute cache write). Unknown models fall back to Opus 5.5 prices.
// `long`: the request costs more above this many input tokens. Both APIs count reasoning as output.
// These are estimates for the coach's budget display; the provider's billing is authoritative.
const LONG_OPENAI = { over: 272_000, in: 2, out: 1.5 };
export const PRICES = {
  "claude-opus-5-5": { in: 4, out: 20, read: 0.2, write: 5 },
  "claude-sonnet-5-5": { in: 2, out: 10, read: 0.1, write: 2.5 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, read: 0.01, write: 0.125 },
  // Possible server-side fallback targets.
  "claude-opus-5": { in: 5, out: 25, read: 0.5, write: 6.25 },
  "claude-opus-4-8": { in: 5, out: 25, read: 0.5, write: 6.25 },
  "claude-sonnet-5": { in: 2, out: 10, read: 0.2, write: 2.5 },
  // OpenAI, standard tier.
  "gpt-6.2-astra": { in: 8, out: 40, read: 0.4, write: 10, long: LONG_OPENAI },
  "gpt-6.2-sol": { in: 2, out: 10, read: 0.1, write: 2.5, long: LONG_OPENAI },
  "gpt-6.1-terra": { in: 1, out: 5, read: 0.05, write: 1.25, long: LONG_OPENAI },
  "gpt-6-luna": { in: 0.1, out: 0.5, read: 0.01, write: 0.125, long: LONG_OPENAI },
  // Gemini, paid tier (implicit caching has no write price).
  "gemini-4-carbon": { in: 4, out: 20, read: 0.2, write: 4 },
  "gemini-4-neon": { in: 3, out: 15, read: 0.15, write: 3 },
  "gemini-4-hydrogen": { in: 1.5, out: 7.5, read: 0.075, write: 1.5 },
  "gemini-3.5-flash-lite": { in: 0.3, out: 2.5, read: 0.03, write: 0.3 },
};

export function costUsd(usage, model) {
  if (!usage) return 0;
  // Providers answer with dated names, too (gpt-6.2-sol-2026-11-02).
  const p = PRICES[model] ?? PRICES[Object.keys(PRICES).filter((k) => model?.startsWith(`${k}-`)).sort((a, b) => b.length - a.length)[0]] ?? PRICES["claude-opus-5-5"];
  const [fresh, out, read, write] = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map((n) => n ?? 0);
  const long = p.long && fresh + read + write > p.long.over ? p.long : { in: 1, out: 1 };
  const c = ((fresh * p.in + read * p.read + write * p.write) * long.in + out * p.out * long.out) / 1e6;
  return Math.round(c * 1e5) / 1e5;
}

const COUNTS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
/**
 * Tokens and cost of a whole answer. If a model declined and another one took over, the top-level figures are those of the last one only;
 * `iterations` lists every attempt with its model. A decline before any output is not always billed, but it is counted: better a
 * little too much than a budget that does not hold.
 */
export function billed(usage, model) {
  const attempts = (usage?.iterations ?? []).filter((i) => i.type === "message" || i.type === "fallback_message");
  const all = attempts.length > 1 ? attempts : [{ ...usage, model }];
  const sum = (k) => all.reduce((n, a) => n + (a[k] ?? 0), 0);
  return { ...Object.fromEntries(COUNTS.map((k) => [k, sum(k)])), cost: Math.round(all.reduce((c, a) => c + costUsd(a, a.model ?? model), 0) * 1e5) / 1e5 };
}

/**
 * Follows a Messages stream so that an answer that never finishes (Stop, closed page, broken connection)
 * can still be priced. Input tokens are reported when the stream starts; output tokens only at the end,
 * so until then they are estimated from the text seen. Only a summary of the reasoning is streamed,
 * so a stop in the middle of long thinking is underestimated.
 */
export class UsageMeter {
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
