// ARGUS Assist: the right-hand AI panel. One conversation per analysis tab; every request carries
// the analysis currently on screen (built by context.js) and streams the answer from /api/assist.
import { $, esc, local, sseEvents } from "./dom.js";
import { renderMarkdown } from "./md.js";
import { t, getLang } from "./i18n.js";
import { EXAMPLES } from "./examples.js";

export const QUICK = {
  macro: ["game_plan", "early_counter", "objectives", "late_game", "draft_bridge"],
  draft: ["explain_top", "phase_plan", "win_cons", "threats", "fearless"],
  scenarios: ["critique", "best_fit", "practice"],
  simulate: ["explain_results", "improve", "compare"],
};
const EFFORT_KEY = "argus.assist.effort";
const OPEN_KEY = "argus.assist.open";
export const fmtUsd = (x) => `$${x < 0.1 ? x.toFixed(3) : x.toFixed(2)}`;

/** No ARGUS server answers, as on the public site: nothing can be asked, only the examples shown. */
export const aiOffline = () => status.state === "offline";
/** A server with a key answers: something can be asked without the coach asking first. */
export const aiReady = () => status.state === "ready";
function setStatus(next) {
  const before = status.state;
  status = next;
  if (before !== next.state) {
    renderChrome();
    document.dispatchEvent(new Event("argus:ai-status"));
  } else renderStatus();
}

/** The AI service chosen in Settings, for messages. */
export const providerName = () => status.provider ?? "AI";

let getContext = () => ({});
let showsDemo = () => true;
let fillDemo = async () => {};
let current = "macro";
let status = { state: "checking" };
const conv = Object.fromEntries(Object.keys(QUICK).map((k) => [k, { history: [], busy: false, ctl: null, lastContext: null }]));

// ------------------------------------------------------------------ rendering

function bubble(tab, cls, html) {
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  el.innerHTML = html;
  const list = $(`assist-msgs-${tab}`);
  list.appendChild(el);
  list.scrollTop = list.scrollHeight;
  return el;
}

/** What the server's error kinds are called on the page; the scenarios use the same words. */
export const ERROR_KEYS = { no_server: "as_err_no_server", auth: "as_err_auth", permission: "as_err_auth", budget: "as_err_budget", rate_limit: "as_err_rate", network: "as_err_network", bad_request: "as_err_bad", quota: "as_err_quota", server: "as_err_server", refusal: "as_err_refusal", context: "as_err_context", too_long: "as_err_long" };

function errorText(kind, data = {}) {
  const key = ERROR_KEYS[kind] ?? "as_err_other";
  return t(key, { category: data.category ?? "—", message: data.message ?? "", name: providerName() });
}

function renderStatus() {
  const el = $("assist-status");
  if (!el) return;
  const map = {
    checking: ["", t("as_status_checking")],
    offline: ["", t("as_status_offline")],
    nokey: ["warn", t("as_status_nokey", { name: providerName() })],
    ready: ["ok", t("as_status_ready", { name: status.provider ?? "", model: status.model ?? "" })],
  };
  const [cls, text] = map[status.state] ?? map.checking;
  el.className = `assist-status ${cls}`;
  el.textContent = text;
  if (status.state === "nokey") {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ghost";
    b.textContent = `⚙ ${t("set_button")}`;
    b.onclick = () => document.dispatchEvent(new Event("argus:open-settings"));
    el.append(b);
  }
}

function renderChrome() {
  $("assist-title").textContent = `${t("as_title")} · ${t(`tab_${current}`)}`;
  const off = aiOffline();
  $("assist-quick").innerHTML = QUICK[current].filter((k) => !off || EXAMPLES[k]).map((k) => `<button class="chip" data-q="${k}">${esc(t(`q_${k}`))}</button>`).join("");
  for (const tab of Object.keys(conv)) $(`assist-msgs-${tab}`).hidden = tab !== current;
  const c = conv[current];
  $("assist-send").disabled = c.busy || off;
  $("assist-input").disabled = off;
  $("assist-input").placeholder = t(off ? "as_placeholder_off" : "as_placeholder");
  $("assist-effort").disabled = off;
  $("assist-stop").hidden = !c.busy;
  $("assist-ctx").textContent = c.lastContext ? JSON.stringify(c.lastContext, null, 2) : t("as_ctx_none");
  const empty = !$(`assist-msgs-${current}`).children.length;
  $("assist-empty").hidden = !empty && !off;
  $("assist-empty").textContent = t(off ? "as_empty_off" : "as_empty");
  renderStatus();
}

/** Without a server: the answer written in advance for the demo matchup, marked as such and not part of any conversation. */
function showExample(tab, key) {
  bubble(tab, "user", esc(t(`qp_${key}`)));
  const out = bubble(tab, "ai example", `<div class="badge">${esc(t("as_example"))}</div><div class="body">${renderMarkdown(EXAMPLES[key][getLang()])}</div>${showsDemo(tab) ? "" : `<p class="note small" data-demo-off>${esc(t("as_example_off"))} <button type="button" data-fill-demo>${esc(t("as_example_fill"))}</button></p>`}<div class="meta">${esc(t("as_example_note"))}</div>`);
  renderChrome();
  out.previousElementSibling.scrollIntoView({ block: "nearest" });
  $(`assist-msgs-${tab}`).scrollTop = out.previousElementSibling.offsetTop - $(`assist-msgs-${tab}`).offsetTop;
}

// ------------------------------------------------------------------ requests

async function ask(tab, text) {
  const c = conv[tab];
  text = text.trim();
  if (!text || c.busy) return;
  let context;
  try {
    context = getContext(tab);
  } catch (e) {
    bubble(tab, "ai error", esc(errorText("context", { message: e.message })));
    return;
  }
  c.lastContext = context;
  bubble(tab, "user", esc(text).replace(/\n/g, "<br>"));
  const turn = { role: "user", content: text };
  c.history.push(turn);
  const out = bubble(tab, "ai pending", `<div class="wait"><span class="dots"></span><div class="think-now"></div><div class="slow" hidden></div></div><div class="body"></div><details class="think" hidden><summary></summary><div class="think-text"></div></details><div class="meta"></div>`);
  const body = out.querySelector(".body");
  const meta = out.querySelector(".meta");
  // While the model thinks (often 10-20 s), show elapsed time and its summarized reasoning.
  const wait = out.querySelector(".wait");
  const t0 = Date.now();
  let thinking = "";
  const tick = () => {
    const s = Math.round((Date.now() - t0) / 1000);
    wait.querySelector(".dots").textContent = t("as_thinking_s", { s });
    const slow = wait.querySelector(".slow");
    if (s >= 60 && slow.hidden) {
      slow.hidden = false;
      slow.textContent = t("as_slow_hint");
    }
  };
  tick();
  const timer = setInterval(tick, 1000);
  const endWait = () => {
    clearInterval(timer);
    wait.hidden = true;
    if (thinking) {
      const d = out.querySelector(".think");
      d.hidden = false;
      d.querySelector("summary").textContent = t("as_think_summary", { s: Math.round((Date.now() - t0) / 1000) });
      d.querySelector(".think-text").textContent = thinking;
    }
  };
  c.busy = true;
  c.ctl = new AbortController();
  renderChrome();
  let answer = "";
  let frame = 0;
  const paint = () => {
    frame = 0;
    body.innerHTML = renderMarkdown(answer);
    const list = $(`assist-msgs-${tab}`);
    list.scrollTop = list.scrollHeight;
  };
  const fail = (kind, data) => {
    c.history.pop(); // an unanswered question must not stay in the replayed history
    out.classList.add("error");
    out.classList.remove("pending");
    meta.innerHTML = `<span class="err">✕ ${esc(errorText(kind, data))}</span>`;
    if (!answer) body.innerHTML = "";
    endWait();
  };
  try {
    const res = await fetch("/api/assist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tab, lang: getLang(), effort: local.get(EFFORT_KEY) || "medium", context, messages: c.history }),
      signal: c.ctl.signal,
    });
    if (!res.headers.get("content-type")?.startsWith("text/event-stream")) {
      const j = await res.json().catch(() => ({}));
      fail([404, 405, 501].includes(res.status) ? "no_server" : j.kind ?? "other", { message: j.error ?? `HTTP ${res.status}` });
      if (j.kind === "budget") meta.insertAdjacentHTML("beforeend", ` <button type="button" class="ghost small" data-open-settings>⚙ ${esc(t("set_button"))}</button>`);
      if ([404, 405, 501].includes(res.status)) setStatus({ state: "offline" });
      return;
    }
    let finished = false;
    for await (const { event, data } of sseEvents(res)) {
      if (event === "thinking") {
        thinking += data.text;
        const last = thinking.trim().split(/(?<=[.!?。])\s+|\n+/).filter(Boolean).at(-1) ?? "";
        wait.querySelector(".think-now").textContent = last.length > 180 ? `…${last.slice(-180)}` : last;
      } else if (event === "delta") {
        if (!answer) {
          out.classList.remove("pending");
          endWait();
        }
        answer += data.text;
        if (!frame) frame = requestAnimationFrame(paint);
      } else if (event === "notice" && data.kind === "fallback") {
        meta.insertAdjacentHTML("beforeend", `<span class="note">${esc(t("as_fallback", { from: data.from ?? "?", to: data.to ?? "?" }))}</span> `);
      } else if (event === "done") {
        finished = true;
        // Both turns are kept exactly as sent and received: the API rejects an edited history.
        turn.content = data.user_content;
        c.history.push({ role: "assistant", content: data.content });
        paint();
        const u = data.usage ?? {};
        meta.insertAdjacentHTML("beforeend", `<span>${esc(data.model)} · ${esc(t("as_tokens", { i: u.input_tokens ?? 0, o: u.output_tokens ?? 0, c: u.cache_read_input_tokens ?? 0 }))}${u.cost_usd != null ? ` · <b class="cost">${esc(t("as_cost", { c: fmtUsd(u.cost_usd), s: fmtUsd(u.session_usd ?? 0) }))}</b>` : ""} · ${esc(t("as_elapsed", { s: Math.round((Date.now() - t0) / 1000) }))}</span>`);
      } else if (event === "refusal") {
        finished = true;
        paint();
        fail("refusal", data);
      } else if (event === "error") {
        finished = true;
        if (data.kind === "auth") status = { ...status, state: "nokey" };
        fail(data.kind, data);
      }
    }
    if (!finished) fail("network", { message: "stream ended early" });
  } catch (e) {
    if (e.name === "AbortError") {
      endWait();
      c.history.pop();
      out.classList.remove("pending");
      meta.innerHTML = `<span class="note">${esc(t("as_stopped"))}</span>`;
      if (answer) paint();
    } else {
      setStatus({ state: "offline" });
      fail("no_server", { message: e.message });
    }
  } finally {
    $("assist-live").textContent = t(out.classList.contains("error") ? "as_live_error" : "as_live_done"); // for screen readers: not every word while it streams
    clearInterval(timer);
    if (frame) cancelAnimationFrame(frame);
    c.busy = false;
    c.ctl = null;
    renderChrome();
  }
}

// ------------------------------------------------------------------ public API

export async function refreshStatus() {
  try {
    const r = await fetch("/api/assist/status");
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    setStatus(!j.available || !j.credentials ? { state: "nokey", model: j.model, provider: j.provider } : { state: "ready", model: j.model, provider: j.provider });
  } catch {
    setStatus({ state: "offline" }); // e.g. served by a plain static server
  }
}

export function setOpen(open) {
  document.body.classList.toggle("assist-open", open);
  local.set(OPEN_KEY, open ? "1" : "0");
  document.querySelectorAll(".assist-toggle").forEach((b) => b.setAttribute("aria-expanded", String(open)));
  if (open) {
    if (aiOffline()) refreshStatus(); // the server may have been started in the meantime
    renderChrome();
    $("assist-input").focus({ preventScroll: true });
  }
}

export function onTabChange(tab) {
  if (!conv[tab]) return;
  current = tab;
  renderChrome();
}

export function relabelAssist() {
  $("assist-effort").innerHTML = ["low", "medium", "high"].map((e) => `<option value="${e}"${(local.get(EFFORT_KEY) || "medium") === e ? " selected" : ""}>${esc(t(`as_effort_${e}`))}</option>`).join("");
  renderChrome();
}

export function initAssist(opts) {
  ({ getContext, showsDemo, fillDemo } = opts);
  current = opts.tab ?? "macro";
  document.querySelectorAll(".assist-toggle").forEach((b) => (b.onclick = () => setOpen(!document.body.classList.contains("assist-open"))));
  $("assist-close").onclick = () => setOpen(false);
  $("assist").addEventListener("click", (e) => {
    if (e.target.closest("[data-open-settings]")) document.dispatchEvent(new Event("argus:open-settings"));
    if (e.target.closest("[data-fill-demo]")) fillDemo(current).then((done) => done && document.querySelectorAll("[data-demo-off]").forEach((x) => x.remove()));
  });
  $("assist-quick").onclick = (e) => {
    const b = e.target.closest("[data-q]");
    if (!b) return;
    if (aiOffline()) showExample(current, b.dataset.q);
    else ask(current, t(`qp_${b.dataset.q}`));
  };
  $("assist-form").onsubmit = (e) => {
    e.preventDefault();
    const v = $("assist-input").value;
    $("assist-input").value = "";
    ask(current, v);
  };
  $("assist-input").onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("assist-form").requestSubmit();
    }
  };
  $("assist-stop").onclick = () => conv[current].ctl?.abort();
  $("assist-clear").onclick = () => {
    conv[current].ctl?.abort();
    conv[current].history = [];
    $(`assist-msgs-${current}`).innerHTML = "";
    renderChrome();
  };
  $("assist-effort").onchange = (e) => local.set(EFFORT_KEY, e.target.value);
  relabelAssist();
  refreshStatus();
  if (local.get(OPEN_KEY) === "1") setOpen(true);
}

/** For automated checks. */
export const _debug = { conv, ask, get status() { return status; } };
