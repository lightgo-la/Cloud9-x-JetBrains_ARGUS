// Champion names in both languages and the search for them.   node --test tests/web/champions.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { champName, champText, champTextOf, findsChampion, gamesWith, playedHtml, playedReport, setChampions, sortChampions, withKoreanNames } from "../../web/champions.js";
import { setLang } from "../../web/i18n.js";
import { campText } from "../../web/map.js";

// The table of the engine, with its keys (`normalize_key` in champions.rs).
const rows = readFileSync(new URL("../../crates/draft-core/data/champions.csv", import.meta.url), "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("#")).slice(1);
const champs = rows.map((l, id) => ({ id, name: l.split(",")[0], key: l.split(",")[0].toLowerCase().replace(/[^a-z0-9]/g, "") }));
setChampions(champs);
const id = (name) => champs.findIndex((c) => c.name === name);
const found = (q) => champs.filter((c) => findsChampion(c, q)).map((c) => c.name);

test("every champion has its own Korean name", () => {
  setLang("ko");
  const names = champs.map((c) => champText(c.id));
  assert.deepEqual(champs.filter((c, i) => !/^[가-힣0-9 ]+$/.test(names[i])).map((c) => c.name), []);
  assert.equal(new Set(names).size, champs.length);
  assert.deepEqual([champText(id("Gnar")), champText(id("Wukong")), champTextOf("Nunu & Willump"), champTextOf("Somebody New")], ["나르", "오공", "누누와 윌럼프", "Somebody New"]);
  assert.equal(champName(id("Gnar")), "Gnar", "the AI and stored files keep the English name");
  assert.equal(champText(sortChampions(champs)[0].id), "가렌");
  setLang("en");
  assert.equal(champText(id("Gnar")), "Gnar");
  assert.equal(sortChampions(champs)[0].name, "Aatrox");
});

test("the search knows both languages, spaces or not, first consonants and half-typed syllables", () => {
  for (const lang of ["en", "ko"]) {
    setLang(lang);
    for (const q of ["리 신", "리신", "lee sin", "LEESIN", "lee s"]) assert.deepEqual(found(q), ["Lee Sin"], q);
    assert.deepEqual(found("ㅌㅇㅅㅌㄷ"), ["Twisted Fate"]);
    assert.ok(["ㄴ", "나", "날", "나르"].every((q) => found(q).includes("Gnar")), "every stage of typing 나르");
    assert.ok(["ㅋ", "카", "캄", "카미", "카밀"].every((q) => found(q).includes("Camille")));
    assert.deepEqual(found("k'sante"), ["K'Sante"]);
    assert.equal(found("").length, champs.length);
    assert.equal(found("  ").length, champs.length);
    assert.deepEqual([found("없는챔피언"), found("!?"), found("zzz")], [[], [], []]);
  }
});

test("the AI gets the Korean names of the champions it sees, and only in Korean", () => {
  const context = { picks: ["Gnar", "Vi"], note: "Violet, Camille in a sentence" };
  setLang("en");
  assert.equal(withKoreanNames(context), context);
  setLang("ko");
  assert.deepEqual(withKoreanNames(context), { ...context, champion_names_ko: { Gnar: "나르", Vi: "바이" } });
});

test("what a team has played: by role and player, former players last, the unavailable struck out, everything escaped", () => {
  setLang("en");
  const use = (name, role, player, games) => ({ champ: id(name) < 0 ? null : id(name), champion: name, role, player, games });
  const h = {
    pool: [use("Gnar", "top", "Old", 5), use("Vi", "jungle", "C", 4), use("Gnar", "top", "<i>A", 3), use("<b>New</b>", "top", "<i>A", 1), use("Gnar", "jungle", "C", 1)],
    roster: [{ player: "<i>A", role: "top", games: 4, recent: true }, { player: "Old", role: "top", games: 5, recent: false }, { player: "C", role: "jungle", games: 5, recent: true }],
  };
  const html = playedHtml(h, new Set([id("Vi")]));
  assert.equal(html.split('class="played').length - 1, 3);
  assert.ok(html.indexOf("&lt;i&gt;A") < html.indexOf("Old") && !/<i>|<b>/.test(html));
  assert.match(html, /former"[^]*Old<br>5 games · not in the last 5 games/);
  assert.match(html, /<s>Vi 4<\/s>/);
  assert.ok(!html.includes("<s>Gnar"));
  assert.deepEqual(gamesWith(h, id("Gnar")), { all: 9, now: 4 });
  assert.deepEqual(playedReport(h).map((r) => r[0]), ["Top", "Top", "Jungle"]);
  assert.deepEqual(playedReport(h)[2], ["Jungle", "C", "Vi 4, Gnar 1"]);
});

test("camps and objectives in both languages", () => {
  setLang("en");
  assert.equal(campText("enemy Raptors › Blue › Scuttle"), "enemy Raptors › Blue › Scuttle");
  setLang("ko");
  assert.equal(campText("enemy Raptors › Blue › Scuttle"), "상대 칼날부리 › 블루 › 바위게");
  const names = [...readFileSync(new URL("../../crates/argus-domain/src/geo.rs", import.meta.url), "utf8").matchAll(/Camp::\w+ => "(\w+)"/g)].map((m) => m[1]);
  assert.ok(names.length === 7 && [...names, "Dragon", "Baron"].every((n) => /^[가-힣]+$/.test(campText(n))), names.join());
});
