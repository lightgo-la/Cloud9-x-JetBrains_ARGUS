// Professional games for the app without Rust or a command line: reads a copy of the hackathon's GRID data on this computer and makes the local
// library of it, like `argus import`. The work is done by the same Rust code, as a second Wasm file, on several threads.
//
// The data is licensed: the library is written outside every project repository, stays on this computer and is never part of the page.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { own } from "./assets.mjs";

export const SOURCE = "https://github.com/cloud9esports/stl-hackathon-2026-grid-starter";
const NAME = /stl-hackathon-2026-grid-starter/i;
const LISTS = ["lol/series.csv", "meta/teams.csv", "meta/games.csv"];
const THREADS = Math.max(1, Math.min(8, os.availableParallelism() - 1));

class ImportError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

// ------------------------------------------------------------------ the data folder

const isData = (dir) => LISTS.every((f) => existsSync(path.join(dir, f)));
const list = (dir) => readdir(dir, { withFileTypes: true }).catch(() => []);

/** The data in `dir`, in a folder of its name inside (unpacked archives have one in another), or around it; null if it is none of them. */
export async function dataIn(dir, depth = 2) {
  if (isData(dir)) return dir;
  if (isData(path.dirname(dir)) && ["lol", "meta"].includes(path.basename(dir))) return path.dirname(dir);
  if (!depth) return null;
  for (const e of await list(dir)) {
    const found = e.isDirectory() && NAME.test(e.name) ? await dataIn(path.join(dir, e.name), depth - 1) : null;
    if (found) return found;
  }
  return null;
}

/** Copies of the data in the places where people put them. */
export async function findData(env = process.env, home = os.homedir(), near = [process.cwd(), path.dirname(process.execPath)]) {
  const personal = [home, env.OneDrive].filter(Boolean).flatMap((d) => [d, ...["Desktop", "Documents", "Downloads"].map((x) => path.join(d, x))]);
  const places = [env.STL_DATA_DIR, ...near.flatMap((d) => [d, path.dirname(d)]), ...personal].filter(Boolean);
  const found = await Promise.all([...new Set(places.map((d) => path.resolve(d)))].map((d) => dataIn(d)));
  return [...new Set(found.filter(Boolean))];
}

/** What somebody pastes: with quotes ("Copy as path"), or beginning with ~. */
export function cleanPath(text, home = os.homedir()) {
  const t = text.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return t === "~" || /^~[\\/]/.test(t) ? path.join(home, t.slice(1)) : t;
}

// ------------------------------------------------------------------ the library folder

/** Only an ARGUS library may be replaced: the folder can be chosen freely (ARGUS_LIBRARY). */
async function replaceable(dir) {
  if (!existsSync(dir)) return true;
  const names = (await readdir(dir)).filter((n) => n !== ".gitignore");
  if (!names.length) return true;
  // A library that was never finished has no index, but nothing foreign either.
  if (names.some((n) => !["index.json", "meta.json", "games"].includes(n))) return false;
  const games = await list(path.join(dir, "games"));
  return games.every((e) => e.isFile() && /^GRID-[A-Za-z0-9_-]+\.json$/.test(e.name));
}

/** The project whose repository `dir` would be in. A home folder under version control is no project; the library ignores itself there. */
export function repositoryOf(dir, home = os.homedir()) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, ".git"))) return path.relative(d, home) === "" ? null : d;
    if (d === path.dirname(d)) return null;
  }
}

/** Windows refuses to rename a folder while a virus scanner looks into it. */
async function move(from, to) {
  for (let i = 0; ; i++) {
    try {
      return await rename(from, to);
    } catch (e) {
      if (i === 20 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// ------------------------------------------------------------------ one import at a time

const IDLE = { state: "idle", done: 0, of: 0, error: null, result: null };
let now = { ...IDLE };
let stop = null; // the AbortController of the running import, from its first moment until the old library is replaced

export const status = () => now;
export const cancel = () => stop?.abort(new ImportError("canceled", "canceled"));

/** Is the second Wasm file there? (A checkout that was not built again has none.) Asked with every look at the progress: once there, it stays. */
let built = false;
export const available = async () => (built ||= !!(await own("server/pkg/argus_import_bg.wasm")));

/**
 * The old library comes back if the swap below was cut short (the program was closed, or Windows refused both renames): without it the
 * app would show no library, and the next import would delete the last copy.
 */
export async function recover(library) {
  if (now.state !== "running") await putBack(library);
}
async function putBack(library) {
  const old = `${library}.argus-old`;
  if (!existsSync(library) && existsSync(old)) await move(old, library);
}

/** Starts an import of the data in `dir` to `library`. Throws at once if that cannot work; after that `status()` tells how it goes. */
export async function begin(dir, library) {
  if (now.state === "running") throw new ImportError("busy", "an import is running already");
  now = { ...IDLE, state: "running" };
  stop = new AbortController();
  const { signal } = stop;
  try {
    await putBack(library).catch(() => {}); // `recover` would see this import running and do nothing
    const data = await dataIn(path.resolve(dir));
    if (!data) throw new ImportError("not_found", `${dir}: no ${LISTS[0]} in it`);
    const repo = repositoryOf(library);
    if (repo) throw new ImportError("repository", `${library} is inside the repository ${repo}`);
    if (!(await replaceable(library))) throw new ImportError("not_ours", `${library} contains other files`);
    const lists = await Promise.all(LISTS.map((f) => readFile(path.join(data, f), "utf8")));
    const t0 = Date.now();
    run(data, library, lists, signal).then(
      (result) => (now = { ...now, state: "done", result: { ...result, ms: Date.now() - t0 } }),
      (e) => (now = { ...now, state: e.kind === "canceled" ? "canceled" : "failed", error: { kind: e.kind ?? "disk", message: e.message } }),
    );
  } catch (e) {
    now = { ...IDLE };
    stop = null;
    throw e;
  }
}

async function run(data, library, lists, signal) {
  const [wasm, glue, code] = await Promise.all(["server/pkg/argus_import_bg.wasm", "server/pkg/argus_import.js", "server/import-worker.cjs"].map(own));
  const module = await WebAssembly.compile(wasm);
  const temp = `${library}.argus-new`, old = `${library}.argus-old`;
  const workers = [];
  try {
    await rm(temp, { recursive: true, force: true });
    await mkdir(temp, { recursive: true });
    const result = await new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason));
      const thread = (job, onMessage) => {
        const w = new Worker(code.toString("utf8"), { eval: true, workerData: { module, glue: glue.toString("utf8"), job } });
        w.on("message", onMessage);
        w.on("error", (e) => reject(new ImportError("internal", e.message)));
        w.on("exit", (code) => reject(new ImportError("internal", `a worker stopped (${code})`))); // without an answer it would run for ever; after one, nothing
        workers.push(w);
        return w;
      };
      let feeds = [], next = 0;
      const collector = thread("collect", (m) => {
        if (m.failed) return reject(new ImportError(m.failed.kind, m.failed.message));
        if (m.result) return resolve(m.result);
        feeds = m.feeds;
        now = { ...now, of: feeds.length };
        if (!feeds.length) return reject(new ImportError("empty", "the list of series is empty"));
        for (let i = 0; i < Math.min(THREADS, feeds.length); i++) give(thread("read", function (games) {
          collector.postMessage(games, games.games ? [games.games.buffer] : []);
          now = { ...now, done: now.done + 1 };
          if (now.done === feeds.length) collector.postMessage({ out: temp });
          else give(this);
        }));
      });
      const give = (w) => {
        const feed = next++;
        if (feed >= feeds.length) return;
        const name = feeds[feed], file = path.resolve(data, name);
        w.postMessage({ feed, name, file: file.startsWith(data + path.sep) ? file : path.join(data, "outside") });
      };
      collector.postMessage({ lists });
    });
    signal.throwIfAborted();
    stop = null; // from here on it is quicker to finish than to go back
    // The old library stays until the new one is complete.
    await rm(old, { recursive: true, force: true });
    if (existsSync(library)) await move(library, old);
    try {
      await move(temp, library);
    } catch (e) {
      if (existsSync(old)) await move(old, library);
      throw e;
    }
    await rm(old, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    return result;
  } finally {
    stop = null;
    await Promise.all(workers.map((w) => w.terminate()));
    await rm(temp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

/** Games in the library, or null. The page asks twice a second during an import: the index is read again only when it changed. */
let info = { key: "", value: null };
export async function libraryInfo(library) {
  try {
    const file = path.join(library, "index.json");
    const { mtimeMs, size } = await stat(file);
    const key = `${file}|${mtimeMs}|${size}`;
    if (key !== info.key) {
      const j = JSON.parse(await readFile(file, "utf8"));
      info = { key, value: { games: j.games.length, teams: j.teams.length, last: j.games[0]?.date ?? null, imported: new Date(mtimeMs).toISOString().slice(0, 10) } };
    }
    return info.value;
  } catch {
    return null;
  }
}
