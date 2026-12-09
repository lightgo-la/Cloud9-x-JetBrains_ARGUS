// Shared harness for the browser tests: headless Edge over the DevTools protocol, the ARGUS server
// with a clean environment, and PASS/FAIL bookkeeping.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const EDGE = process.env.EDGE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
export const SHOTS = path.join(ROOT, "target/shots");
/** What runs the server: ARGUS_EXE=target/exe/ARGUS.exe tests the packed program instead. */
export const SERVER = process.env.ARGUS_EXE ? [path.resolve(process.env.ARGUS_EXE), []] : [process.execPath, [path.join(ROOT, "server/server.mjs")]];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** PASS/FAIL lines and a failure count. */
export function checker() {
  let failures = 0;
  return {
    check(name, ok, detail = "") {
      console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? "  — " + detail : ""}`);
      if (!ok) failures++;
    },
    get failures() {
      return failures;
    },
  };
}

/**
 * Starts SERVER (server/server.mjs, or the packed program when ARGUS_EXE is set). Every ANTHROPIC_*, OPENAI_*, GEMINI_* and GOOGLE_* variable of the calling shell is dropped (an IDE agent
 * shell can carry a real token, proxy or injected header); `env` adds what the test wants. HOME points
 * at an empty folder and the Settings file at a per-port path under target/, so a key saved on this
 * computer is never read or overwritten.
 */
/**
 * The environment of this process without anything that could reach a real AI account or this computer's data: no provider keys,
 * proxies or headers, and no ARGUS_* settings such as a library or a model. Every server a test starts gets this.
 */
export function cleanEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|ARGUS)_/.test(k)));
}

export function startServer(port, env = {}) {
  const home = path.join(ROOT, "target/empty-home");
  mkdirSync(home, { recursive: true });
  const full = { ...cleanEnv(), ARGUS_NO_OPEN: "1", PORT: String(port), HOME: home, USERPROFILE: home, APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"), XDG_CONFIG_HOME: path.join(home, "config"), ARGUS_LOCAL_CONFIG: path.join(ROOT, `target/e2e-local-${port}.json`), ...env };
  const p = spawn(...SERVER, { env: full, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server on ${port} did not start in 20 s`)), 20000);
    p.stdout.on("data", (d) => {
      if (String(d).includes("ARGUS on")) {
        clearTimeout(timer);
        resolve(p);
      }
    });
    p.stderr.on("data", (d) => process.stderr.write(d));
    p.on("exit", (c) => reject(new Error(`server on ${port} exited ${c}`)));
  });
}

/**
 * Launches headless Edge and connects to its page. Waits until a page target exists (Edge can take
 * several seconds on a cold start) and fails clearly if Edge exits first.
 */
export async function launchEdge({ port, profile, size = "1680,1000" }) {
  const dir = path.resolve(ROOT, profile);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--lang=en-US",
    `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, `--window-size=${size}`, "about:blank"], { stdio: "ignore" });
  let exited = null;
  edge.on("exit", (c) => (exited = c));
  let page = null;
  const t0 = Date.now();
  while (!page) {
    if (exited !== null) throw new Error(`Edge exited (${exited}) before DevTools was ready — is ${EDGE} installed?`);
    if (Date.now() - t0 > 30000) throw new Error(`no DevTools page on port ${port} after 30 s`);
    try {
      page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page") ?? null;
    } catch {
      /* not listening yet */
    }
    if (!page) await sleep(150);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  const consoleErrors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") consoleErrors.push(msg.params.exceptionDetails.exception?.description ?? "exception");
    else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    for (const f of listeners) f(msg);
  };
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = () => j(new Error("DevTools websocket failed"));
  });
  const send = (method, params = {}) => {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  for (const d of ["Page", "Runtime", "DOM"]) await send(`${d}.enable`);

  /** Evaluates an expression string in the page (awaits promises, returns by value). */
  async function ev(expression) {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? expression.slice(0, 120));
    return r.result.value;
  }
  /**
   * Runs a real function in the page: `fn` is parsed by Node when the test file loads, so a syntax
   * error shows up before any browser work instead of as a remote exception. Arguments must be JSON.
   */
  const call = (fn, ...args) => ev(`(${fn.toString()})(...${JSON.stringify(args)})`);
  async function until(expr, ms = 15000) {
    const t1 = Date.now();
    while (Date.now() - t1 < ms) {
      const v = await (typeof expr === "function" ? call(expr) : ev(expr)).catch(() => null);
      if (v) return v;
      await sleep(100);
    }
    return null;
  }
  async function shot(name) {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path.join(SHOTS, name), Buffer.from(data, "base64"));
  }
  async function open(url) {
    await send("Page.navigate", { url });
    return until(`document.body.dataset.ready === "1"`, 30000);
  }
  // The page starts in the browser's language and the checks expect English. Edge adds the languages of the pages it has shown to its
  // own list, so after a Korean page the next would start in Korean: every page sees English unless a check lifts this.
  const { identifier: pinned } = await send("Page.addScriptToEvaluateOnNewDocument", { source: `for (const [k, v] of [["language", "en-US"], ["languages", Object.freeze(["en-US", "en"])]]) Object.defineProperty(Navigator.prototype, k, { get: () => v, configurable: true });` });
  return {
    /** The browser's own languages again, for a check of them. */
    unpinLanguage: () => send("Page.removeScriptToEvaluateOnNewDocument", { identifier: pinned }),
    send,
    ev,
    call,
    until,
    shot,
    open,
    consoleErrors,
    on: (f) => listeners.push(f),
    close() {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      edge.kill();
    },
  };
}
