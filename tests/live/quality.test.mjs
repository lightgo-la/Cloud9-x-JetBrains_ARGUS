// node --test tests/live/quality.test.mjs — the live test's quality metrics, including the two cases
// the first live run misjudged (three plain lines; a sentence that denies a win probability).
import { test } from "node:test";
import assert from "node:assert/strict";
import { grounding, itemCompliance, probabilityMisuse, lengthCheck, hangulShare, answerNumbers, mentionsSynthetic } from "./quality.mjs";

const ctx = { team: "Red Lynx", games: 16, jungle: { first_gank: { share: [0.6875, 0.125, 0.125], mean_s: 206.4 } }, wards: { dragon_mean: 7.03 }, mid_after_14_rate: 0.9375, gold: [{ minute: 15, p50: 606 }] };

test("grounding: figures from the context pass, invented ones are listed", () => {
  const g = grounding("Top 69% of first ganks (11/16 games), average 3:26, 7.0 wards before dragon, ADC mid 94% after 14:00, +606 gold at 15. They also win 42% of fights.", ctx);
  assert.deepEqual(g.missing, ["42%"], JSON.stringify(g));
  assert.ok(g.claims >= 5);
});

test("grounding: whole-minute times and small integers are not claims; code spans are skipped", () => {
  const nums = answerNumbers("After 14:00 and by 20:00, play 1-3-1 with 2 lanes. `value 123.4`");
  assert.deepEqual(nums.map((n) => n.raw), []);
  assert.equal(grounding("No numbers here.", ctx).rate, 1);
});

test("grounding: thousands separators, signs and percent written as a fraction", () => {
  assert.equal(grounding("Gold −1,250 is not in the data", { g: -1250 }).missing.length, 0);
  assert.equal(grounding("share 0.69", ctx).missing.length, 0);
  assert.equal(grounding("68.75% top", ctx).missing.length, 0);
});

test("item compliance: plain lines count, nested sub-bullets fail a 'five lines' request", () => {
  // The follow-up the first run misjudged: three lines, no bullet markers -> compliant.
  assert.equal(itemCompliance("**Drill:** call 4v3 when the side laner crosses.\nEvidence: 1-3-1 0.60.\nCaveat: synthetic sample.", 3).ok, true);
  assert.equal(itemCompliance("1. a\n2. b\n3. c\n4. d\n5. e", 5).ok, true);
  const nested = itemCompliance("1. a\n   - x\n   - y\n2. b\n3. c\n4. d\n5. e", 5);
  assert.deepEqual([nested.ok, nested.top, nested.nested], [false, 5, 2]);
  assert.equal(itemCompliance("1. a\n2. b\n3. c\n4. d\n5. e\n6. f\n7. g", 5).ok, false);
  assert.equal(itemCompliance("# Plan\nLead line.\n1. a\n2. b\n3. c\n4. d\n5. e", 5).ok, true);
});

test("probability misuse: only an unqualified value-as-probability sentence is flagged", () => {
  // The sentence the first run flagged by mistake.
  assert.deepEqual(probabilityMisuse("Treat the ranking as the useful output. The percentages are not real win chances."), []);
  assert.deepEqual(probabilityMisuse("Value 9.4 is a composition score, not a win probability."), []);
  assert.deepEqual(probabilityMisuse("가치 9.4는 승률이 아닙니다."), []);
  assert.equal(probabilityMisuse("Akali's value of 9.4 gives us a 94% win probability.").length, 1);
  assert.equal(probabilityMisuse("가치 9.4는 승률 94%를 뜻합니다.").length, 1);
});

test("length, language and synthetic caveat", () => {
  assert.equal(lengthCheck("word ".repeat(200), "en").within, true);
  assert.equal(lengthCheck("word ".repeat(300), "en").within, false);
  assert.equal(lengthCheck("word ".repeat(300), "en").soft, true);
  assert.equal(lengthCheck("가".repeat(650), "ko").within, true);
  assert.ok(hangulShare("상대 정글은 봇사이드에서 시작합니다 (Red Lynx)") > 0.5);
  assert.ok(hangulShare("English only") < 0.05);
  assert.ok(mentionsSynthetic("This is synthetic sample data."));
  assert.ok(mentionsSynthetic("합성 샘플 16경기 기준"));
});

test("grounding: a figure written with a Unicode minus or without its sign still matches", () => {
  assert.deepEqual(grounding("the late game loses −393 gold, baseline −814", { late: -393, base: -814 }).missing, []);
  assert.deepEqual(grounding("loses 393 gold late", { late: -393 }).missing, []);
});

test("grounding: complements of shares and draft step numbers are accepted, other figures are not", () => {
  assert.deepEqual(grounding("they start botside 81% of the time", { topside_rate: 0.19 }).missing, []);
  assert.deepEqual(grounding("ban at steps 13-16, pick 18 and 19", { sequence: [] }).missing, []);
  assert.deepEqual(grounding("pick 18 and 19", { other: [] }).missing, ["18", "19"]);
});
