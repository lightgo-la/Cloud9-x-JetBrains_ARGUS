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
