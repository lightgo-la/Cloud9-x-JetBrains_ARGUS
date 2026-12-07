// Downloads real tournament games (Riot Match-V5 + timeline) from Leaguepedia's public API into
// target/real/, as bundles ARGUS can load. The data is CC BY-SA and not part of this repository.
//
//   node tests/real/fetch.mjs --team Cloud9 --games 20 [--until 2026-06-08] [--out DIR]
//   cargo run --release -p argus-qa -- real target/real
//
// Be gentle: one request every few seconds, files that are already there are skipped.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const team = arg("team", "Cloud9");
const games = Number(arg("games", 20));
const until = arg("until", ""); // YYYY-MM-DD: only games before this day
const out = path.resolve(arg("out", path.join(ROOT, "target/real")));
const PAUSE_MS = 2500;
if (until && !/^\d{4}-\d\d-\d\d$/.test(until)) throw new Error("--until must be YYYY-MM-DD");
if (/['"\\]/.test(team)) throw new Error("team name must not contain quotes");
if (!Number.isInteger(games) || games < 1 || games > 100) throw new Error("--games must be 1-100");

async function api(params) {
  const res = await fetch(`https://lol.fandom.com/api.php?${new URLSearchParams({ format: "json", ...params })}`, { headers: { "user-agent": "match-data-check/1.0" } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.error) throw new Error(`Leaguepedia: HTTP ${res.status} ${body?.error?.info ?? ""}`);
  return body;
}

mkdirSync(out, { recursive: true });
const list = await api({
  action: "cargoquery", tables: "ScoreboardGames", fields: "RiotPlatformGameId,Team1,Team2,DateTime_UTC,Patch",
  where: `(Team1='${team}' OR Team2='${team}') AND RiotPlatformGameId IS NOT NULL${until ? ` AND DateTime_UTC < '${until}'` : ""}`, order_by: "DateTime_UTC DESC", limit: String(games),
});
let saved = 0, missing = 0;
for (const { title: g } of list.cargoquery) {
  const id = g.RiotPlatformGameId;
  const file = path.join(out, `${id}.json`);
  if (!/^\w+$/.test(id) || existsSync(file)) continue;
  await new Promise((r) => setTimeout(r, PAUSE_MS));
  const q = await api({ action: "query", prop: "revisions", rvprop: "content", rvslots: "main", formatversion: "2", titles: `V5 data:${id}|V5 data:${id}/Timeline` });
  const page = (timeline) => q.query.pages.find((p) => p.title.endsWith("/Timeline") === timeline)?.revisions?.[0]?.slots?.main?.content;
  if (!page(false) || !page(true)) {
    missing++;
    console.log(`${id}  no Match-V5 data on the wiki`);
    continue;
  }
  // Team1 is the blue side.
  writeFileSync(file, JSON.stringify({ match: JSON.parse(page(false)), timeline: JSON.parse(page(true)), teamNames: { 100: g.Team1, 200: g.Team2 } }));
  saved++;
  console.log(`${id}  ${g["DateTime UTC"]}  patch ${g.Patch}  ${g.Team1} vs ${g.Team2}`);
}
console.log(`${saved} saved, ${missing} without data, ${list.cargoquery.length - saved - missing} already there -> ${out}`);
