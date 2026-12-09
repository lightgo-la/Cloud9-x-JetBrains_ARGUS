// Where the settings of this computer are kept, and which credentials the environment offers. Nothing here ever prints a key.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packed } from "./assets.mjs";
import { PROVIDERS } from "./providers.mjs";

/** Before 2026-12 the file lay in the project folder, which may be synchronised to a cloud or handed on. */
const OLD_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), ".argus-local.json");

/** A folder of this user on this computer only. */
export function settingsFile(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.ARGUS_LOCAL_CONFIG) return path.resolve(env.ARGUS_LOCAL_CONFIG);
  const dir = platform === "win32" ? env.LOCALAPPDATA || path.join(home, "AppData", "Local") : platform === "darwin" ? path.join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(dir, "argus", "settings.json");
}

const FILE = settingsFile();

/** Written beside and renamed: a crash or a second save never leaves half a file. Synchronous, so two saves cannot mix. */
export function save(settings) {
  const temp = `${FILE}.${process.pid}.tmp`;
  mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    chmodSync(temp, 0o600); // the mode above counts for new files only
    renameSync(temp, FILE);
  } finally {
    rmSync(temp, { force: true });
  }
}

export const forget = () => rmSync(FILE, { force: true });

/** The stored settings, or null. An unreadable file is set aside, not deleted: it may hold keys. */
export function load() {
  if (!packed && !process.env.ARGUS_LOCAL_CONFIG && existsSync(OLD_FILE)) {
    try {
      if (!existsSync(FILE)) save(JSON.parse(readFileSync(OLD_FILE, "utf8").replace(/^﻿/, "")));
      rmSync(OLD_FILE, { force: true });
    } catch {
      return null; // unreadable: left where it is, for the person to look at
    }
    console.log(`settings moved out of the project folder to ${FILE}`);
  }
  if (!existsSync(FILE)) return null;
  try {
    const j = JSON.parse(readFileSync(FILE, "utf8").replace(/^﻿/, "")); // some editors add a byte-order mark
    if (j && typeof j === "object" && !Array.isArray(j)) return j;
  } catch {
    // The parser's message quotes the file, and with it maybe a key.
  }
  const aside = `${FILE}.unreadable`;
  try {
    renameSync(FILE, aside);
    console.warn(`the settings file is not valid JSON: set aside as ${aside}`);
  } catch {
    console.warn("the settings file is not valid JSON and could not be set aside");
  }
  return null;
}

// ------------------------------------------------------------------ environment

/** Printable ASCII without spaces: everything else breaks the request header (whose error message would quote the key). */
const sendable = (k) => /^[\x21-\x7e]+$/.test(k);

/** `{ name, value }` of the variable that holds a provider's key, or null. */
export function envKey(id, env = process.env) {
  const name = PROVIDERS[id].env.find((n) => env[n]?.trim());
  return name && sendable(env[name].trim()) ? { name, value: env[name].trim() } : null;
}
/** The name of a variable that is set but cannot be a key, or null. */
export function brokenEnvKey(id, env = process.env) {
  const name = PROVIDERS[id].env.find((n) => env[n]?.trim());
  return name && !sendable(env[name].trim()) ? name : null;
}

/** Where the Claude SDK looks for the profile of `ant auth login`. */
export function claudeProfile(env = process.env, platform = process.platform, home = os.homedir()) {
  const dir = env.ANTHROPIC_CONFIG_DIR || (platform === "win32" ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Anthropic") : path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "anthropic"));
  return existsSync(dir) ? dir : null;
}
