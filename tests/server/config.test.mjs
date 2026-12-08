// node --test tests/server/config.test.mjs
// Where settings and keys come from: the folder outside the project, damaged files, and variables that are no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { claudeProfile, settingsFile } from "../../server/config.mjs";
import { ROOT } from "../web/cdp.mjs";

const KEY = "sk-ant-test-0123456789-abcdef";
const temp = () => mkdtempSync(path.join(os.tmpdir(), "argus-config-"));

/** The real server with nothing of this computer: `{ get, post, output, stop }`. */
async function start(port, home, env = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|ARGUS)_/.test(k)));
  const full = { ...clean, PORT: String(port), HOME: home, USERPROFILE: home, APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"), XDG_CONFIG_HOME: path.join(home, "config"), ...env };
  const p = spawn(process.execPath, [path.join(ROOT, "server/server.mjs")], { env: full, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  await new Promise((resolve, reject) => {
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => ((output += d), output.includes("ARGUS on") && resolve()));
    p.on("exit", (c) => reject(new Error(`exit ${c}: ${output}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const call = async (url, body) => (await fetch(base + url, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: base }, body: body && JSON.stringify(body) })).text();
  return { get: (u) => call(u), post: call, output: () => output, stop: () => new Promise((r) => (p.on("exit", r), p.kill())) };
}
const fileIn = (home) => settingsFile({ LOCALAPPDATA: path.join(home, "local"), XDG_CONFIG_HOME: path.join(home, "config") }, process.platform, home);

test("settings live in a folder of the user, outside the project", () => {
  assert.equal(settingsFile({ LOCALAPPDATA: "L" }, "win32", "H"), path.join("L", "argus", "settings.json"));
  assert.equal(settingsFile({}, "win32", "H"), path.join("H", "AppData", "Local", "argus", "settings.json"));
  assert.equal(settingsFile({}, "linux", "H"), path.join("H", ".config", "argus", "settings.json"));
  assert.equal(settingsFile({ ARGUS_LOCAL_CONFIG: "x.json" }, "linux", "H"), path.resolve("x.json"));
});

test("a remembered key is written there, only for this user, and read again", async () => {
  const home = temp();
  let s = await start(18801, home);
  // Many saves at once leave one whole file.
  await Promise.all(Array.from({ length: 12 }, (_, i) => s.post("/api/settings", { api_key: KEY + i, remember: true })));
  const file = fileIn(home);
  assert.match(JSON.parse(readFileSync(file, "utf8")).api_key, /^sk-ant-test/);
  assert.deepEqual(readdirSync(path.dirname(file)), ["settings.json"]);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(path.join(ROOT, "server/.argus-local.json")), false);
  await s.stop();
  s = await start(18801, home);
  assert.equal(JSON.parse(await s.get("/api/settings")).credentials, "settings");
  await s.post("/api/settings", { remember: false });
  assert.equal(existsSync(file), false);
  await s.stop();
});

test("a byte-order mark is no damage; a damaged file is set aside and never printed", async () => {
  const home = temp(), file = fileIn(home);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `﻿${JSON.stringify({ api_key: KEY, model: "claude-haiku-5-5" })}`);
  let s = await start(18802, home);
  assert.equal(JSON.parse(await s.get("/api/settings")).model, "claude-haiku-5-5");
  await s.stop();
  writeFileSync(file, `{"api_key": ${KEY}}`);
  s = await start(18802, home);
  assert.equal(JSON.parse(await s.get("/api/settings")).credentials, null);
  await s.post("/api/settings", { model: "claude-sonnet-5-5" });
  assert.ok(readFileSync(`${file}.unreadable`, "utf8").includes(KEY), "the coach can still get the key out");
  assert.doesNotMatch(s.output(), /0123456789|sk-ant/);
  await s.stop();
});

test("a variable that cannot be a key is named, not sent and not printed", async () => {
  for (const [i, [name, model]] of [["ANTHROPIC_API_KEY", "claude-opus-5-5"], ["OPENAI_API_KEY", "gpt-6.2-sol"], ["GEMINI_API_KEY", "gemini-4-hydrogen"]].entries()) {
    const s = await start(18803 + i, temp(), { [name]: "sk-first-part-0123456789\nsecond-part-9876543210" });
    await s.post("/api/settings", { model });
    const answer = await s.post("/api/assist", { tab: "macro", context: { a: 1 }, messages: [{ role: "user", content: "hi" }] });
    assert.match(answer, new RegExp(`${name} is set but is no API key`));
    assert.doesNotMatch(answer + s.output() + (await s.post("/api/settings/test", {})) + (await s.get("/api/settings")), /0123456789|9876543210/);
    await s.stop();
  }
});

test("the profile of `ant auth login` is found where the SDK keeps it", async () => {
  const home = temp(), dir = path.join(home, "roaming", "Anthropic"), unix = path.join(home, "config", "anthropic");
  assert.equal(claudeProfile({ APPDATA: path.join(home, "roaming") }, "win32", home), null);
  mkdirSync(dir, { recursive: true });
  mkdirSync(unix, { recursive: true });
  assert.equal(claudeProfile({ APPDATA: path.join(home, "roaming") }, "win32", home), dir);
  assert.equal(claudeProfile({ XDG_CONFIG_HOME: path.join(home, "config") }, "linux", home), unix);
  assert.equal(claudeProfile({ ANTHROPIC_CONFIG_DIR: dir }, "linux", home), dir);
  const s = await start(18806, home);
  assert.equal(JSON.parse(await s.get("/api/settings")).credentials, "ant profile");
  await s.stop();
});
