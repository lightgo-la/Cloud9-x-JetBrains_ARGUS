// End-to-end check of the AI Assist panel in headless Edge, against the local mock API (no spend).
//   node tests/web/assist_e2e.mjs
import { startMock } from "../server/mock_anthropic.mjs";
import { checker, startServer, launchEdge, sleep } from "./cdp.mjs";

const APP_PORT = 18766, NOKEY_PORT = 18767, CDP_PORT = 9334;
const C = checker();
const check = C.check;
const mock = await startMock();
const app = await startServer(APP_PORT, { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}` });
const nokey = await startServer(NOKEY_PORT, {});
const lastAi = (tab) => `[...document.querySelectorAll("#assist-msgs-${tab} .msg.ai")].at(-1)`;
const contextOf = (req, tab) => JSON.parse(new RegExp(`<argus_context tab="${tab}">\\n(.*)\\n</argus_context>`, "s").exec(req.messages.at(-1).content[0].text)[1]);
const waitAnswer = (tab, n) => browser.until(`document.querySelectorAll("#assist-msgs-${tab} .msg.ai").length >= ${n} && !${lastAi(tab)}.classList.contains("pending") && !window.__argus.assist.conv.${tab}.busy`);
let browser;

try {
  browser = await launchEdge({ port: CDP_PORT, profile: "target/edge-assist" });
  const { send, ev, until, shot } = browser;
  await send("Page.navigate", { url: `http://127.0.0.1:${APP_PORT}/` });
  check("app boots on the Node server", !!(await until(`document.body.dataset.ready === "1"`, 30000)));
  check("panel closed by default", !(await ev(`document.body.classList.contains("assist-open")`)));
  await ev(`document.getElementById("assist-open").click(); true`);
  check("macro tab button opens the right panel", await ev(`document.body.classList.contains("assist-open") && getComputedStyle(document.getElementById("assist")).visibility === "visible"`));
  check("status shows Claude model", !!(await until(`document.getElementById("assist-status").textContent.includes("claude-opus-5-5")`)));
  check("5 macro quick actions", (await ev(`document.querySelectorAll("#assist-quick [data-q]").length`)) === 5);
  check("only the macro conversation is displayed", await ev(`getComputedStyle(document.getElementById("assist-msgs-draft")).display === "none"`));

  // Quick action -> streamed, rendered answer grounded in the on-screen profile.
  const team = await ev(`window.__argus.S.team`);
  const n0 = mock.requests.length;
  await ev(`document.querySelector('#assist-quick [data-q="game_plan"]').click(); true`);
  await waitAnswer("macro", 1);
  const html = await ev(`${lastAi("macro")}.querySelector(".body").innerHTML`);
  check("answer streamed and rendered as Markdown", /<h5>Mock answer \(macro\)<\/h5>/.test(html) && /<table>/.test(html) && html.includes(`<strong>${team}</strong>`), html.slice(0, 120));
  check("usage line shown", /in 1200 · out 87/.test(await ev(`${lastAi("macro")}.querySelector(".meta").textContent`)));
  const req1 = mock.requests[n0].body;
  const ctx1 = contextOf(req1, "macro");
  check("macro context carries the profile on screen", ctx1.team === team && ctx1.games > 0 && ctx1.jungle.per_game.length === ctx1.games && typeof ctx1.tendency.early_aggression === "number" && ctx1.data_note.includes("synthetic"));
  check("macro context omits raw tracks", !JSON.stringify(ctx1).includes('"track"'));
  check("quick action prompt sent as the user turn", req1.messages.length === 1 && /game plan/i.test(req1.messages[0].content[1].text));
  check("context preview shows what was sent", (await ev(`document.getElementById("assist-ctx").textContent`)).includes(`"team": "${team}"`));

  // Follow-up via the textarea + Enter: history replays the raw assistant blocks.
  await ev(`(() => { const i = document.getElementById("assist-input"); i.value = "And what about their bot lane?"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); return true })()`);
  await waitAnswer("macro", 2);
  const req2 = mock.requests.at(-1).body;
  check("follow-up sends 3 messages", req2.messages.length === 3 && req2.messages[2].content[0].text === "And what about their bot lane?");
  check("previous answer replayed unchanged (thinking signature kept)", req2.messages[1].content[0].type === "thinking" && req2.messages[1].content[0].signature === `sig-${n0 + 1}` && req2.messages[1].content[1].type === "text");
  await shot("assist-macro.png");

  // The coach looks at the other team, then asks on: the mock rejects an edited history like the real API.
  await ev(`document.querySelector('#m-who button[data-value="us"]').click(); true`);
  const other = await ev(`window.__argus.S.team`);
  await ev(`(() => { const i = document.getElementById("assist-input"); i.value = "And us?"; document.getElementById("assist-form").requestSubmit(); return true })()`);
  await waitAnswer("macro", 3);
  check("follow-up after the screen changed is answered about the new screen", other !== team && !(await ev(`${lastAi("macro")}.classList.contains("error")`)) && (await ev(`${lastAi("macro")}.textContent`)).includes(`team: ${other}`), await ev(`${lastAi("macro")}.textContent.slice(0, 160)`));
  await ev(`document.querySelector('#m-who button[data-value="them"]').click(); true`);

  // Draft tab: separate conversation, draft context with the engine's recommendations.
  await ev(`document.querySelector('.tabs [data-tab="draft"]').click(); true`);
  const visible = (id) => `getComputedStyle(document.getElementById("${id}")).display !== "none"`;
  check("panel follows the tab", (await ev(`document.getElementById("assist-title").textContent`)).includes("Draft") && (await ev(`document.querySelectorAll("#assist-msgs-draft .msg").length === 0`)));
  check("macro conversation is actually not displayed on the draft tab", (await ev(`!(${visible("assist-msgs-macro")}) && (${visible("assist-msgs-draft")})`)));
  check("5 draft quick actions", (await ev(`[...document.querySelectorAll("#assist-quick [data-q]")].map(b => b.dataset.q).join()`)) === "explain_top,phase_plan,win_cons,threats,fearless");
  await ev(`(() => { const S = window.__argus.S; for (let k = 0; k < 7; k++) document.getElementById("d-apply-top").click(); return true })()`);
  await until(`window.__argus.S.draft.step === 7`);
  const top = await ev(`(() => { const S = window.__argus.S; return window.__argus.assistContext("draft").recommendations.items[0].champ })()`);
  await ev(`document.querySelector('#assist-quick [data-q="explain_top"]').click(); true`);
  await waitAnswer("draft", 1);
  const dhtml = await ev(`${lastAi("draft")}.querySelector(".body").textContent`);
  check("draft answer used the top recommendation from context", dhtml.includes(`top recommendation: ${top}`), `${top} / ${dhtml.slice(0, 80)}`);
  const dreq = mock.requests.at(-1).body;
  const dctx = contextOf(dreq, "draft");
  check("draft context: names not ids, 7 steps, both comps", dctx.sequence.length === 7 && typeof dctx.sequence[0].champion === "string" && dctx.compositions.blue.score != null && dctx.recommendations.value_meaning.includes("not a win probability"));
  check("draft conversation starts fresh", dreq.messages.length === 1);
  await shot("assist-draft.png");

  // Refusal: shown, and the question is not kept in the history.
  const hBefore = await ev(`window.__argus.assist.conv.draft.history.length`);
  await ev(`(() => { const i = document.getElementById("assist-input"); i.value = "[[refuse]] please"; document.getElementById("assist-form").requestSubmit(); return true })()`);
  await waitAnswer("draft", 2);
  check("refusal explained with its category", (await ev(`${lastAi("draft")}.querySelector(".meta").textContent`)).includes("cyber"));
  check("refused turn not kept in history", (await ev(`window.__argus.assist.conv.draft.history.length`)) === hBefore);

  // Stop mid-stream cuts the upstream request.
  const nStop = mock.requests.length;
  await ev(`(() => { const i = document.getElementById("assist-input"); i.value = "[[slow]] long answer"; document.getElementById("assist-form").requestSubmit(); return true })()`);
  await until(`!${lastAi("draft")}.classList.contains("pending")`);
  await ev(`document.getElementById("assist-stop").click(); true`);
  await until(`!window.__argus.assist.conv.draft.busy`);
  await sleep(500);
  check("stop marks the answer and drops the turn", (await ev(`${lastAi("draft")}.querySelector(".meta").textContent`)).includes("Stopped") && (await ev(`window.__argus.assist.conv.draft.history.length`)) === hBefore);
  check("stop aborted the upstream API stream", mock.requests[nStop]?.aborted === true);

  // Korean UI -> Korean answer requested; effort choice is sent.
  await ev(`document.getElementById("lang").click(); document.getElementById("assist-effort").value = "high"; document.getElementById("assist-effort").dispatchEvent(new Event("change")); true`);
  check("panel relabels in Korean", (await ev(`document.getElementById("assist-title").textContent`)).includes("AI 어시스트"));
  await ev(`document.querySelector('#assist-quick [data-q="threats"]').click(); true`);
  await waitAnswer("draft", 4);
  const kreq = mock.requests.at(-1).body;
  check("Korean reply requested with chosen depth", kreq.messages.at(-1).content.at(-1).text.startsWith("Reply in Korean,") && kreq.output_config.effort === "high" && /위협/.test(kreq.messages.at(-1).content.at(-2).text));
  await shot("assist-draft-ko.png");
  await ev(`document.getElementById("lang").click(); true`);

  // Same origin reload keeps the panel open (localStorage is per origin).
  await send("Page.reload");
  await until(`document.body.dataset.ready === "1"`, 30000);
  check("panel stays open across reloads", await ev(`document.body.classList.contains("assist-open")`));

  // A server without credentials says so instead of failing silently.
  await send("Page.navigate", { url: `http://127.0.0.1:${NOKEY_PORT}/` });
  await until(`document.body.dataset.ready === "1"`, 30000);
  await ev(`document.getElementById("assist-open").click(); true`);
  check("no-key server is reported in the panel", !!(await until(`document.getElementById("assist-status").textContent.includes("Settings")`)));
  await ev(`document.querySelector('#assist-quick [data-q="game_plan"]').click(); true`);
  await waitAnswer("macro", 1);
  check("asking without a key explains how to fix it", (await ev(`${lastAi("macro")}.querySelector(".meta").textContent`)).includes("Settings"));
  check("no app error", await ev(`document.getElementById("error").hidden`));
} catch (e) {
  check("e2e run", false, e.stack ?? e.message);
} finally {
  browser?.close();
  app.kill();
  nokey.kill();
  mock.server.close();
}
console.log(C.failures ? `\n${C.failures} check(s) failed` : "\nall assist e2e checks passed");
process.exit(C.failures ? 1 : 0);
