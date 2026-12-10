// node --test tests/server/import.test.mjs
// The import of professional games on made-up data in GRID's format (crates/argus-grid/examples/made_up_data.rs). Needs ./build-web.sh and cargo.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { begin, cleanPath, dataIn, findData, recover, repositoryOf } from "../../server/import.mjs";
import { cleanEnv, ROOT, SERVER } from "../web/cdp.mjs";

const PORT = 18767;
const BASE = `http://127.0.0.1:${PORT}`;
// The home folder of the test. It is under version control, as some people do: that is no project, so the library may be in it.
const TMP = path.join(os.tmpdir(), `argus-import-${process.pid}`);
const DATA = path.join(TMP, "Downloads/stl-hackathon-2026-grid-starter-main/stl-hackathon-2026-grid-starter-main"); // as Windows unpacks it
const LIB = path.join(TMP, "library");
let proc;

const post = (body, headers = {}) => fetch(`${BASE}/api/import`, { method: "POST", headers: { "content-type": "application/json", origin: BASE, ...headers }, body: JSON.stringify(body) });
const get = async (q = "") => (await fetch(`${BASE}/api/import${q}`)).json();
async function finished() {
  for (;;) {
    const s = await get();
    if (s.state !== "running") return s;
    await sleep(50);
  }
}

before(async () => {
  execFileSync("cargo", ["run", "--quiet", "-p", "argus-grid", "--example", "made_up_data", "--", DATA, "12"], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  mkdirSync(path.join(TMP, ".git"));
  const env = { ...cleanEnv(), PORT: String(PORT), ARGUS_NO_OPEN: "1", ARGUS_LIBRARY: LIB, ARGUS_LOCAL_CONFIG: path.join(TMP, "settings.json"), HOME: TMP, USERPROFILE: TMP, OneDrive: "", STL_DATA_DIR: "" };
  proc = spawn(...SERVER, { env, cwd: TMP, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => String(d).includes("ARGUS on") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(async () => {
  proc?.kill();
  await sleep(200);
  rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
});

test("the data is found where people put it", async () => {
  assert.equal(await dataIn(path.join(TMP, "Downloads")), DATA);
  assert.equal(await dataIn(DATA), DATA);
  assert.equal(await dataIn(path.join(DATA, "lol")), DATA, "one folder too deep");
  assert.equal(await dataIn(path.join(TMP, "nowhere")), null);
  assert.deepEqual(await findData({}, TMP, []), [DATA]);
  assert.deepEqual(await findData({ STL_DATA_DIR: DATA }, path.join(TMP, "nobody"), []), [DATA]);
  const s = await get("?search");
  assert.ok(s.available && s.state === "idle" && s.library === null);
  assert.ok(s.folders.includes(DATA), s.folders.join());
});

test("a library swap that was cut short is put right, and a complete one is left alone", async () => {
  const lib = path.join(TMP, "swap"), old = `${lib}.argus-old`;
  mkdirSync(old, { recursive: true });
  writeFileSync(path.join(old, "index.json"), "{}");
  await recover(lib);
  assert.ok(existsSync(path.join(lib, "index.json")) && !existsSync(old));
  mkdirSync(old);
  await recover(lib);
  assert.ok(existsSync(old), "with a library in place the old copy is not used");
  rmSync(lib, { recursive: true }), rmSync(old, { recursive: true });
  // The next import puts it back first, also when it then fails: otherwise it would delete the last copy before its own swap.
  mkdirSync(old), writeFileSync(path.join(old, "index.json"), "{}");
  await assert.rejects(begin(path.join(TMP, "nowhere"), lib), /no /);
  assert.ok(existsSync(path.join(lib, "index.json")) && !existsSync(old), "put back by the import");
  rmSync(lib, { recursive: true });
});

test("pasted paths are understood", () => {
  assert.equal(cleanPath('  "C:\\Users\\A B\\data" '), "C:\\Users\\A B\\data");
  assert.equal(cleanPath("~/data", "/home/me"), path.join("/home/me", "data"));
  assert.equal(cleanPath("/data/it's"), "/data/it's");
});

test("a project repository is no place for the library, a home folder is", () => {
  const repo = path.join(TMP, "project");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  assert.equal(repositoryOf(path.join(repo, "a/library"), TMP), repo);
  assert.equal(repositoryOf(path.join(repo, "a/library"), repo), null);
});

test("what cannot work is refused at once, and nothing is written", async () => {
  for (const [body, status, kind] of [[{ dir: path.join(TMP, "nowhere") }, 400, "not_found"], [{ dir: "" }, 400, "not_found"], [{ dir: 5 }, 400, "not_found"], [{ dir: "a\0b" }, 400, "not_found"], [null, 400, "not_found"]]) {
    const r = await post(body);
    assert.deepEqual([r.status, (await r.json()).kind], [status, kind], JSON.stringify(body));
  }
  assert.equal((await post({ dir: DATA }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await fetch(`${BASE}/api/import`, { method: "POST", body: JSON.stringify({ dir: DATA }) })).status, 415);
  assert.ok(!existsSync(LIB));
});

test("a folder with other files is never replaced", async () => {
  mkdirSync(LIB);
  writeFileSync(path.join(LIB, "thesis.docx"), "years of work");
  assert.equal((await (await post({ dir: DATA })).json()).kind, "not_ours");
  assert.equal(readFileSync(path.join(LIB, "thesis.docx"), "utf8"), "years of work");
  rmSync(LIB, { recursive: true });
});

test("an import makes the library that the app reads", async () => {
  const r = await post({ dir: `"${path.dirname(DATA)}"` });
  assert.equal(r.status, 202);
  assert.equal((await post({ dir: DATA })).status, 409, "one at a time");
  const s = await finished();
  assert.equal(s.state, "done", JSON.stringify(s));
  assert.deepEqual([s.done, s.of, s.result.games, s.result.teams, s.result.skipped], [12, 12, 24, 2, 0]);
  const index = await (await fetch(`${BASE}/api/library`)).json();
  assert.deepEqual([index.format, index.games.length, index.teams.map((t) => t.name).sort().join()], ["argus-library/v1", 24, "Made-up Blues,Made-up Reds"]);
  assert.ok((await fetch(`${BASE}/api/library/games/${index.games[0].id}`)).ok && (await fetch(`${BASE}/api/library/meta`)).ok);
  assert.equal(readFileSync(path.join(LIB, ".gitignore"), "utf8"), "*\n");
  assert.deepEqual(readdirSync(TMP).filter((f) => f.startsWith("library")), ["library"], "nothing is left over");
});

test("feeds that are missing, damaged or outside the data are skipped", async () => {
  const csv = path.join(DATA, "lol/series.csv"), good = readFileSync(csv, "utf8");
  const feed = path.join(DATA, "lol/feeds/80.jsonl"), whole = readFileSync(feed);
  writeFileSync(csv, `${good}901,Cup,Final,2026-03-01T12:00:00Z,A vs B,lol/feeds/none.jsonl\n902,Cup,Final,2026-03-01T12:00:00Z,A vs B,../../../../../secret.jsonl\n`);
  writeFileSync(feed, "{broken");
  writeFileSync(path.join(TMP, "secret.jsonl"), whole);
  await post({ dir: DATA });
  const s = await finished();
  assert.deepEqual([s.state, s.result?.games, s.result?.skipped], ["done", 22, 3], JSON.stringify(s));
  writeFileSync(csv, good);
  writeFileSync(feed, whole);
});

test("a failed or cancelled import leaves the old library as it is", async () => {
  const before = readFileSync(path.join(LIB, "index.json"), "utf8");
  const csv = path.join(DATA, "meta/games.csv"), good = readFileSync(csv, "utf8");
  writeFileSync(csv, "title,game_id,finished,session_valid\n");
  await post({ dir: DATA });
  const s = await finished();
  assert.deepEqual([s.state, s.error?.kind], ["failed", "empty"]);
  writeFileSync(csv, good);
  // At any moment: while it gets ready, while it reads.
  for (const ms of [0, 0, 0, 10, 20, 30]) {
    await post({ dir: DATA });
    await sleep(ms);
    await post({ cancel: true });
    assert.equal((await finished()).state, "canceled", `after ${ms} ms`);
  }
  assert.equal(readFileSync(path.join(LIB, "index.json"), "utf8"), before);
  await sleep(300);
  assert.deepEqual(readdirSync(TMP).filter((f) => f.startsWith("library")), ["library"]);
  await post({ dir: DATA });
  assert.equal((await finished()).result.games, 24, "and the next one works");
});
