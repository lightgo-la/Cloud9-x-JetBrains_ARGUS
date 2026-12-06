// Automatic quality checks for AI answers (no API calls). Used by the live test and unit-tested in
// quality.test.mjs, so a metric that misfires is caught before it misreports a live run.

const HANGUL = /[가-힣]/g;
const LETTERS = /[A-Za-z가-힣]/g;

/** Share of letters that are Hangul (0 = all Latin, 1 = all Korean). */
export function hangulShare(text) {
  return (text.match(HANGUL) ?? []).length / Math.max(1, (text.match(LETTERS) ?? []).length);
}

/** Every number that appears in the context: values, numbers inside strings and inside keys. */
export function contextNumbers(ctx) {
  const out = [];
  const walk = (v, key = "") => {
    for (const m of String(key).matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0]));
    if (typeof v === "number") out.push(v);
    else if (typeof v === "string") for (const m of v.matchAll(/-?\d+(?:\.\d+)?/g)) out.push(Number(m[0]));
    else if (Array.isArray(v)) {
      v.forEach((x) => walk(x));
      out.push(v.length);
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(ctx);
  // Values a writer derives directly: the complement of a share ("botside 81%" from topside 0.19).
  for (const c of [...out]) if (c > 0 && c < 1) out.push(1 - c);
  // A draft context: step numbers 1-20 of the pro draft order are references, not statistics.
  if (Array.isArray(ctx?.sequence)) for (let s = 1; s <= 20; s++) out.push(s);
  return out.filter(Number.isFinite);
}

/**
 * Numeric claims in an answer: percentages, m:ss times (not whole minutes — those are usually game
 * timeline references such as "after 14:00"), decimals, and integers ≥ 6 (smaller ones are mostly
 * list numbering or counts like "two lanes"). Code spans are skipped.
 */
export function answerNumbers(text) {
  const t = text.replace(/`[^`]*`/g, " ");
  const claims = [];
  const used = [];
  const take = (re, kind, f) => {
    for (const m of t.matchAll(re)) {
      if (used.some(([a, b]) => m.index < b && m.index + m[0].length > a)) continue;
      used.push([m.index, m.index + m[0].length]);
      const c = f(m);
      if (c) claims.push({ kind, raw: m[0].trim(), ...c });
    }
  };
  take(/(\d+(?:\.\d+)?)\s*%/g, "pct", (m) => ({ value: Number(m[1]) }));
  take(/\b(\d+)\s*\/\s*(\d+)\b/g, "ratio", (m) => (Number(m[2]) > 0 ? { value: Number(m[1]) / Number(m[2]), den: Number(m[2]) } : null));
  take(/\b(\d{1,2}):(\d{2})\b/g, "time", (m) => (m[2] === "00" ? null : { value: Number(m[1]) * 60 + Number(m[2]) }));
  take(/[+−-]?\d{1,3}(?:,\d{3})+|\b\d+\.\d+\b/g, "num", (m) => ({ value: Number(m[0].replace(/[,+]/g, "").replace("−", "-")) }));
  take(/\b(\d+)\b/g, "int", (m) => (Number(m[1]) >= 6 ? { value: Number(m[1]) } : null));
  return claims;
}

/** Whether one claim is backed by a context number (allowing the rounding a writer would do). */
export function grounded(claim, nums) {
  const v = claim.value;
  // Compared by magnitude: writers drop or restyle signs ("loses 393 gold", "−393" with U+2212).
  const near = (a, b, tol) => Math.abs(Math.abs(a) - Math.abs(b)) <= tol;
  switch (claim.kind) {
    case "pct":
      return nums.some((c) => near(c * 100, v, 0.6) || near(c, v, 0.6));
    case "ratio": // "11/16 games": the share is in the context, or the denominator is (e.g. 16 games)
      return nums.some((c) => near(c, v, 0.02)) && nums.some((c) => c === claim.den);
    case "time":
      return nums.some((c) => near(c, v, 2) || near(c, v * 1000, 2000));
    case "num":
      return nums.some((c) => near(c, v, Math.max(0.051, Math.abs(v) * 0.01)) || near(c * 100, v, 0.6));
    default:
      return nums.some((c) => near(c, v, 0.5) || near(c * 100, v, 0.6));
  }
}

/** Grounding report: how many numeric claims in the answer can be found in the context. */
export function grounding(text, ctx) {
  const nums = contextNumbers(ctx);
  const claims = answerNumbers(text);
  const missing = claims.filter((c) => !grounded(c, nums));
  return { claims: claims.length, grounded: claims.length - missing.length, rate: claims.length ? (claims.length - missing.length) / claims.length : 1, missing: missing.map((c) => c.raw) };
}

/**
 * "Give N lines/items" compliance. Top-level list items are counted if there are any, otherwise
 * non-empty lines that are not headings. A lead line and a closing offer are tolerated (N to N+2
 * lines); nested sub-bullets are reported separately.
 */
export function itemCompliance(text, n) {
  const lines = text.split("\n");
  const top = lines.filter((l) => /^(\d+[.)]|[-*•])\s+/.test(l)).length;
  const nested = lines.filter((l) => /^\s{2,}(\d+[.)]|[-*•])\s+/.test(l)).length;
  const plain = lines.filter((l) => l.trim() && !/^#{1,6}\s/.test(l) && !/^\s*(\d+[.)]|[-*•])\s+/.test(l) && !/^[-*_]{3,}$/.test(l.trim())).length;
  const count = top || plain;
  const ok = top ? top === n && nested === 0 : count >= n && count <= n + 2;
  return { ok, count, top, nested };
}

const PROB = /win (?:probability|chance)|probability of winning|승률|승리 확률/i;
const SCORE = /\bvalue\b|\bscore\b|가치|점수/i;
const NEG = /\bnot\b|n't|\bnever\b|아님|아니|아닙|않/;

/**
 * Draft tab: sentences that tie the engine's recommendation value / composition score to a win
 * probability without negating it ("value 9.4 is not a win probability" is fine).
 */
export function probabilityMisuse(text) {
  return text
    .split(/(?<=[.!?。])\s+|\n+/)
    .filter((s) => PROB.test(s) && SCORE.test(s) && !NEG.test(s))
    .map((s) => s.trim().slice(0, 160));
}

/** Length against the system prompt's guide (120-250 words EN / 400-700 characters KO). */
export function lengthCheck(text, lang) {
  const plain = text.replace(/[#*_`>|-]/g, " ");
  if (lang === "ko") {
    const chars = plain.replace(/\s+/g, "").length;
    return { unit: "chars", size: chars, within: chars <= 700, soft: chars <= 1050 };
  }
  const words = plain.split(/\s+/).filter(Boolean).length;
  return { unit: "words", size: words, within: words <= 250, soft: words <= 375 };
}

/** Mentions that the data is synthetic sample data (required by the system prompt when flagged). */
export const mentionsSynthetic = (text) => /synthetic|sample data|합성|샘플/i.test(text);
