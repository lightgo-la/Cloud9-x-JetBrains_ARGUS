// OpenAI and Gemini in the app: choosing a service, its key, answers, scenarios, and going on with another service.
// Headless Edge against local stand-ins for all three APIs: no keys, no cost.
//   node tests/web/providers_e2e.mjs
import { existsSync } from "node:fs";
import path from "node:path";
import { ROOT, checker, launchEdge, sleep, startServer } from "./cdp.mjs";
import { startMock } from "../server/mock_anthropic.mjs";
import { startProviders } from "../server/mock_providers.mjs";

const APP_PORT = 18776, CDP_PORT = 9341;
const LOCAL = path.join(ROOT, `target/e2e-local-${APP_PORT}.json`);
const C = checker();
const check = C.check;
const [claude, mock] = [await startMock(), await startProviders()];
const env = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${claude.port}`, ANTHROPIC_API_KEY: "test-key-claude-0123456789", OPENAI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`, GEMINI_BASE_URL: `http://127.0.0.1:${mock.port}/v1beta` };
const app = await startServer(APP_PORT, env);
let browser;
try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-providers" });
  const { ev, call, until, shot } = browser;
  check("app boots", !!(await browser.open(`http://127.0.0.1:${APP_PORT}/`)));
  const choose = (id) => call((id) => { const s = document.getElementById("set-provider"); s.value = id; s.dispatchEvent(new Event("change")); }, id);
  const dialog = () => call(() => { const g = (i) => document.getElementById(i); return { models: [...g("set-model").options].map((o) => o.value).join(), label: g("set-key-label").textContent, ph: g("set-key").placeholder, key: g("set-key").value, note: !g("set-note").hidden, source: g("set-source").textContent, test: g("set-test").disabled, provider: g("set-provider").value }; });
  const connect = async (key) => {
    await call((key) => { document.getElementById("set-key").value = key; document.getElementById("set-form").requestSubmit(); }, key);
    return until(`document.getElementById("set-result").textContent.includes("Connected")`);
  };
  const answers = () => ev(`document.querySelectorAll("#assist-msgs-macro .msg.ai").length`);
  const ask = async (text) => {
    const n = await answers();
    await call((text) => { document.getElementById("assist-input").value = text; document.getElementById("assist-form").requestSubmit(); }, text);
    await until(`document.querySelectorAll("#assist-msgs-macro .msg.ai").length === ${n + 1} && !window.__argus.assist.conv.macro.busy`);
    return ev(`[...document.querySelectorAll("#assist-msgs-macro .msg.ai")].at(-1).textContent`);
  };

  await ev(`document.getElementById("settings-open").click(); true`);
  await until(`document.getElementById("set-source").textContent.includes("ANTHROPIC_API_KEY")`);
  check("three services are offered, Claude is active", (await ev(`[...document.querySelectorAll("#set-provider option")].map((o) => o.value + (o.selected ? "*" : "")).join()`)) === "anthropic*,openai,gemini");
  await ev(`document.getElementById("set-key").value = "sk-ant-typed-by-mistake"; true`);
  await choose("openai");
  const o = await dialog();
  check("OpenAI: its models, key label and state", o.models === "gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra,gpt-6-luna" && o.label === "OpenAI API key" && o.ph === "sk-…" && /No API key/.test(o.source) && !o.note, JSON.stringify(o));
  check("a key typed for one service is not kept for another, and only the active one can be tested", o.key === "" && o.test);
  await choose("gemini");
  const g = await dialog();
  check("Gemini: its models and the free-tier warning", g.models === "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-3.5-flash-lite" && g.note, JSON.stringify(g));
  await shot("providers-gemini.png");
  // The dialog asks the server again when it opens. A slow answer must not undo what was chosen in the meantime.
  await call(() => {
    const real = window.fetch;
    window.fetch = (u, o) => (u === "/api/settings" && !o?.method ? new Promise((r) => setTimeout(r, 300)).then(() => real(u, o)) : real(u, o));
    document.getElementById("set-close").click();
    document.getElementById("settings-open").click();
    const s = document.getElementById("set-provider");
    s.value = "openai";
    s.dispatchEvent(new Event("change"));
    document.getElementById("set-model").value = "gpt-6-luna";
    document.getElementById("set-remember").checked = true;
    window.__real = real;
  });
  await sleep(700);
  check("a slow answer keeps what was just chosen", (await ev(`[document.getElementById("set-provider").value, document.getElementById("set-model").value, document.getElementById("set-remember").checked].join()`)) === "openai,gpt-6-luna,true");
  await ev(`window.fetch = window.__real; true`);
  check("looking does not change the active service", (await ev(`fetch("/api/settings").then((r) => r.json()).then((s) => s.provider)`)) === "anthropic");

  await ev(`document.getElementById("set-close").click(); window.__argus.setAssistOpen(true); true`);
  check("Claude answers first", /Mock answer/.test(await ask("One?")));

  await ev(`document.getElementById("settings-open").click(); true`);
  await choose("openai");
  await ev(`document.getElementById("set-model").value = "gpt-6.2-sol"; document.getElementById("set-remember").checked = true; true`);
  check("OpenAI connects with its key", !!(await connect("sk-proj-e2e-0123456789-wxyz")) && mock.requests.at(-1).provider === "openai" && mock.requests.at(-1).key === "sk-proj-e2e-0123456789-wxyz");
  check("the key is masked", await ev(`document.getElementById("set-source").textContent.includes("sk-proj…wxyz") && !document.body.innerHTML.includes("0123456789-wxyz")`));
  await ev(`document.getElementById("set-deep").click(); true`);
  check("the full test works for OpenAI", !!(await until(`document.getElementById("set-result").textContent.includes("Full test passed")`)));
  await ev(`document.getElementById("set-close").click(); true`);
  check("the panel names the service", !!(await until(`document.getElementById("assist-status").textContent === "OpenAI · gpt-6.2-sol"`)));
  const a = await ask("Two?");
  check("OpenAI goes on with the conversation and shows its cost", /openai answer/.test(a) && /\$0\.\d/.test(a) && mock.requests.at(-1).body.input.length === 3, a.slice(0, 160));

  await ev(`document.getElementById("settings-open").click(); true`);
  await choose("gemini");
  await ev(`document.getElementById("set-model").value = "gemini-4-hydrogen"; true`);
  check("Gemini connects with its key", !!(await connect("AIza-e2e-0123456789-abcd")) && mock.requests.at(-1).provider === "gemini");
  await ev(`document.getElementById("set-close").click(); true`);
  await until(`document.getElementById("assist-status").textContent.startsWith("Gemini")`);
  check("Gemini goes on, twice", /gemini answer/.test(await ask("Three?")) && /gemini answer/.test(await ask("Four?")) && mock.requests.at(-1).body.input.length === 8, String(mock.requests.at(-1).body.input.length));
  check("no credit is explained with the service's name", /The Gemini account has no credit/.test(await ask("[[quota]]")));

  await ev(`window.__argus.switchTab("scenarios"); document.getElementById("sc-ai").click(); true`);
  check("Gemini writes scenarios the simulator can run", !!(await until(`window.__argus.scenarios.lib.filter((s) => s.source === "ai" && /gemini plan/.test(s.title)).length === 3`)));
  await ev(`document.getElementById("sc-simulate").click(); true`);
  check("they are simulated", !!(await until(`document.querySelectorAll(".sim-card").length === 4`)));

  await ev(`document.getElementById("settings-open").click(); true`);
  await until(`document.getElementById("set-source").textContent.includes("AIza")`);
  await ev(`document.getElementById("set-remove").click(); true`);
  await until(`document.getElementById("set-remove").hidden`);
  const left = await ev(`fetch("/api/settings").then((r) => r.json()).then((s) => s.providers.map((p) => p.credentials).join() + " " + s.remembered)`);
  check("removing one key keeps the others and the saved file", existsSync(LOCAL) && left === "ANTHROPIC_API_KEY,settings, true", `${left} file ${existsSync(LOCAL)} ${await ev(`document.getElementById("set-result").textContent + "|" + document.getElementById("set-remember").checked`)}`);
  await choose("openai");
  await ev(`document.getElementById("set-remove").click(); true`);
  await until(`document.getElementById("set-remove").hidden`);
  check("removing the last key deletes the file", !existsSync(LOCAL));
  check("no app error", (await ev(`document.getElementById("error").hidden`)) && browser.consoleErrors.length === 0, browser.consoleErrors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.removeAllListeners("exit");
  app.kill();
  mock.server.close();
  claude.server.close();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall provider e2e checks passed");
process.exit(C.failures ? 1 : 0);
