// The local match library in headless Edge: choosing teams, the comparison with professional teams, and the draft with
// professional priorities. The library is made from the synthetic samples; no licensed data is involved.
//   node tests/web/library_e2e.mjs
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, checker, launchEdge, sleep, startServer } from "./cdp.mjs";

const APP_PORT = 18774, CDP_PORT = 9340;
const C = checker();
const check = C.check;
const LIB = path.join(ROOT, "target/library-e2e");
rmSync(LIB, { recursive: true, force: true });
mkdirSync(path.join(LIB, "games"), { recursive: true });
const samples = path.join(ROOT, "web/samples");
const files = JSON.parse(readFileSync(path.join(samples, "manifest.json"), "utf8")).files;
const docs = files.map((f) => JSON.parse(readFileSync(path.join(samples, f), "utf8")));
// Stormbreak has had a new top laner for its last nine games, at least five of them in the second season.
const storm = docs.filter((d) => d.teams.some((x) => x.name === "Stormbreak"));
for (const d of storm.slice(0, -9)) d.players.find((p) => p.role === "top" && p.side === d.teams.find((x) => x.name === "Stormbreak").side).name = "Formerly";
const games = docs.map((doc, i) => {
  const id = `GRID-${100 + i}-G1`;
  const patch = i % 3 === 0 ? "15.10" : "16.5";
  Object.assign(doc, { gameId: id, info: { patch, date: `2026-03-${String(i + 1).padStart(2, "0")}T12:00:00Z`, event: "Cup", winner: "blue", controlWardsOnly: true, draft: [{ side: "blue", ban: true, champion: "Azir" }, { side: "red", ban: true, champion: "MonkeyKing" }, { side: "blue", ban: false, champion: "Ahri" }] } });
  doc.events = doc.events.filter((e) => e.type !== "ward-placed" || e.wardType === "control");
  const text = JSON.stringify(doc);
  writeFileSync(path.join(LIB, "games", `${id}.json`), text);
  const name = (side) => doc.teams.find((x) => x.side === side).name;
  return { id, date: doc.info.date.slice(0, 10), event: "Cup", patch, number: 1, teams: [name("blue"), name("red")], winner: "blue", bytes: text.length };
}).reverse();
const teams = [...new Set(games.flatMap((g) => g.teams))].map((name) => ({ name, games: games.filter((g) => g.teams.includes(name)).length, games_2026: 0, last: "2026-03-24" }));
writeFileSync(path.join(LIB, "index.json"), JSON.stringify({ format: "argus-library/v1", source: "GRID", notice: "test", teams, games }));
// Zed is what everybody fights over; Orianna gets played as a support.
writeFileSync(path.join(LIB, "meta.json"), JSON.stringify({ format: "argus-draft-meta/v1", patch: "16.5", games: 1234, champions: [{ name: "Zed", presence: 0.97, picks: 50, bans: 50, roles: [0, 0, 50, 0, 0] }, { name: "Orianna", presence: 0.3, picks: 40, bans: 0, roles: [0, 0, 20, 0, 20] }] }));

const app = await startServer(APP_PORT, { ARGUS_LIBRARY: LIB });
const bare = await startServer(APP_PORT + 1, { ARGUS_LIBRARY: path.join(ROOT, "target/no-such-library") });
let browser;
const names = () => browser.call(() => [...document.querySelectorAll("#d-recs li b")].map((e) => e.textContent.replace(/^\d+\. /, "")));

try {
  // ---- the server only hands out the library's own files
  const get = (p, headers = {}) => fetch(`http://127.0.0.1:${APP_PORT}${p}`, { headers });
  check("library API: index, statistics and games", (await (await get("/api/library")).json()).games.length === games.length && (await get("/api/library/meta")).ok && (await get(`/api/library/games/${games[0].id}`)).ok);
  const bad = await Promise.all(["/api/library/games/..%2Findex", "/api/library/games/..", "/api/library/../settings.json", "/api/library/games/GRID-1", "/api/library/index.json", "/api/library/games/a%00b"].map(async (p) => (await get(p)).status));
  check("library API: nothing else", bad.every((s) => s === 404), bad.join());
  check("library API: other websites are refused", (await get("/api/library", { origin: "https://evil.example" })).status === 403);
  check("library is not part of the public files", (await get("/library/index.json")).status === 404 && (await get("/games/GRID-100-G1.json")).status === 404);

  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-library" });
  const { ev, call, until, shot } = browser;
  await browser.open(`http://127.0.0.1:${APP_PORT + 1}/`);
  await sleep(400);
  check("without a library nothing about it is shown", await ev(`document.getElementById("lib").hidden && document.getElementById("d-meta-label").hidden && __argus.S.recs.recs.every((r) => r.presence === undefined)`));

  check("app boots with a library", !!(await browser.open(`http://127.0.0.1:${APP_PORT}/`)));
  check("the data menu offers it", !!(await until(`!document.getElementById("lib").hidden && document.getElementById("lib-us").options.length === ${teams.length}`)));
  await call(() => {
    const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("change")); };
    set("lib-us", "Red Lynx");
    set("lib-them", "Red Lynx");
  });
  check("one team cannot play itself", await ev(`document.getElementById("lib-load").disabled`));
  await call(() => { const e = document.getElementById("lib-them"); e.value = "Stormbreak"; e.dispatchEvent(new Event("change")); });
  const status = await ev(`document.getElementById("lib-status").textContent`);
  const want = (t) => games.filter((g) => g.patch.startsWith("16.") && g.teams.includes(t)).length;
  await ev(`document.getElementById("lib-load").click(); true`);
  check("choosing teams loads their games of the season", !!(await until(`__argus.S.grid`)) && (await ev(`JSON.parse(__argus.A.matches()).length`)) === games.filter((g) => g.patch.startsWith("16.") && (g.teams.includes("Red Lynx") || g.teams.includes("Stormbreak"))).length, status);
  check("the teams become the matchup", (await ev(`document.getElementById("g-us").value + "|" + document.getElementById("g-them").value`)) === "Red Lynx|Stormbreak" && !!want("Red Lynx"));
  const league = await call(() => ({ rows: document.querySelectorAll("#m-league .league-row").length, text: document.getElementById("m-league").textContent, cards: document.getElementById("m-insights").textContent, season: __argus.S.profile.league_season }));
  check("the team is compared with professional teams", league.rows === 8 && league.season === "2026" && /% of teams/.test(league.text), JSON.stringify(league).slice(0, 200));
  check("vision says control wards, the gank lane is not sold as a habit", /control wards/.test(league.cards) && /no gank-lane habit/.test(league.cards));
  const ai = await call(() => { const c = __argus.assistContext("macro"); return { note: c.data_note, n: c.compared_with_professional_teams?.traits.length }; });
  check("the AI gets the comparison", ai.n === 8 && /GRID/.test(ai.note));
  await shot("library-scout.png");
  const seen = await call(() => {
    const p = __argus.S.profile, cells = [...document.querySelectorAll("#m-table tbody tr")].map((r) => [...r.cells].map((c) => c.textContent.trim()));
    return { cells, head: [...document.querySelectorAll("#m-table th")].map((c) => c.textContent), games: p.games, blue: p.blue_games, former: [...document.querySelectorAll("#m-played .former")].map((e) => e.textContent) };
  });
  const days = seen.cells.map((r) => r[0].slice(0, 10));
  check("the games have a date, an opponent and a result, the newest first", seen.cells.length === seen.games && seen.cells.every((r) => /^2026-03-\d\d · game 1$/.test(r[0]) && teams.some((x) => x.name === r[1]) && r[1] !== "Stormbreak") && seen.cells.filter((r) => r[2] === "Won").length === seen.blue && days.join() === [...days].sort().reverse().join(), JSON.stringify(seen.cells[0]));
  const bans = await ev(`[...document.querySelectorAll("#m-played .bans")].map((e) => e.textContent.replace(/\\s+/g, " "))`);
  const storm = games.filter((g) => g.patch.startsWith("16.") && g.teams.includes("Stormbreak"));
  const blue = storm.filter((g) => g.teams[0] === "Stormbreak").length, red = storm.length - blue;
  const count = (side) => (side === "blue" ? blue : red);
  check("bans of the team and against it, with the table's names", bans.length === 2 && bans[0].includes(`(${storm.length} drafts)`) && bans[0].includes(`Azir ${count("blue")}`) && bans[0].includes(`Wukong ${count("red")}`) && bans[1].includes(`Wukong ${count("blue")}`) && bans[1].includes(`Azir ${count("red")}`) && !/Ahri/.test(bans.join()), bans.join(" | "));
  check("a former player is told apart", seen.former.length === 1 && /Formerly.*not in the last 5 games/.test(seen.former[0]), seen.former.join());

  // ---- all seasons together, and a damaged game
  await call(() => { const e = document.getElementById("lib-season"); e.value = ""; e.dispatchEvent(new Event("change")); document.getElementById("lib-load").click(); });
  check("games of two seasons are held against both", !!(await until(`__argus.S.profile.league_season === "2025/2026"`)) && (await ev(`document.querySelectorAll("#m-league .league-row").length`)) === 8, await ev(`document.querySelector("#m-league h2")?.textContent`));
  const loaded = () => ev(`[document.getElementById("data-label").textContent, JSON.parse(__argus.A.matches()).length, __argus.S.profile.games].join("|")`);
  await until(`!document.getElementById("lib-load").disabled`); // the games are stored before the next load may start
  const before = await loaded();
  const victim = path.join(LIB, "games", `${games.find((g) => g.teams.includes("Red Lynx")).id}.json`), good = readFileSync(victim, "utf8");
  writeFileSync(victim, good.slice(0, good.length / 2));
  await ev(`(document.getElementById("lib-load").click(), true)`);
  check("a damaged game is named and nothing is replaced", !!(await until(`!document.getElementById("error").hidden`)) && (await ev(`document.getElementById("error").textContent`)).includes("GRID-") && (await loaded()) === before, `${await loaded()} / ${before} / ${await ev(`document.getElementById("error").textContent.slice(0, 200)`)}`);
  check("... and the menu is ready for another try", await ev(`!document.getElementById("lib-load").disabled && !/Loading/.test(document.getElementById("lib-status").textContent)`));
  writeFileSync(victim, good);
  await call(() => { const e = document.getElementById("lib-season"); e.value = "16"; e.dispatchEvent(new Event("change")); document.getElementById("lib-load").click(); });
  await until(`__argus.S.profile.league_season === "2026" && document.getElementById("error").hidden`);

  // ---- draft
  await ev(`__argus.switchTab("draft"); true`);
  const label = await ev(`document.getElementById("d-meta-text").textContent`);
  check("professional priority is named with patch and games", /16\.5/.test(label) && /1,234/.test(label), label);
  check("what professionals fight over comes first", (await names())[0] === "Zed" && /97%/.test(await ev(`document.querySelector("#d-recs li").textContent`)));
  const mixed = await call(() => {
    const h = __argus.S.draft.played.them, old = new Set(h.pool.filter((c) => c.player === "Formerly").map((c) => c.champ));
    const buttons = [...document.querySelectorAll("#d-pool .champ")].filter((b) => old.has(Number(b.dataset.id)));
    return { n: buttons.length, said: buttons.every((b) => /by present players\)/.test(b.title)), title: buttons[0]?.title };
  });
  check("... and what they played is said to be theirs", mixed.n > 0 && mixed.said, mixed.title);
  check("roles from professional play are added", await ev(`JSON.parse(__argus.A.champions()).champions.find((c) => c.name === "Orianna").roles.includes("support")`));
  await ev(`document.getElementById("d-meta").click(); true`);
  check("it can be switched off", (await names())[0] !== "Zed" && !(await ev(`document.querySelector("#d-recs li").textContent.includes("pro drafts")`)));
  await browser.send("Page.navigate", { url: "about:blank" });
  await browser.open(`http://127.0.0.1:${APP_PORT}/`);
  await until(`!document.getElementById("lib").hidden`);
  check("after a reload: same games, priority still off", await ev(`__argus.S.grid && !document.getElementById("d-meta").checked && document.getElementById("g-them").value === "Stormbreak"`));
  await ev(`document.getElementById("d-meta").click(); document.getElementById("report-open").click(); true`);
  await sleep(500);
  check("the report has the comparison", /Compared with pro teams 2026/.test(await ev(`document.getElementById("report-frame").contentDocument.body.textContent`)));
  check("no errors", browser.consoleErrors.length === 0 && (await ev(`document.getElementById("error").hidden`)), browser.consoleErrors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.kill();
  bare.kill();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall library e2e checks passed");
process.exit(C.failures ? 1 : 0);
