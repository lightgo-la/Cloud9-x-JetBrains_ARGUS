// Settings (⚙, top right): choose the AI service (Claude, OpenAI, Gemini) and connect it.
// A key goes once to the local ARGUS server (127.0.0.1) and is never sent back or kept in the browser.
import { t } from "./i18n.js";
import { escapeHtml as esc } from "./md.js";
import { fmtUsd } from "./assist.js";

const $ = (id) => document.getElementById(id);
let view = null; // GET /api/settings, or null when no ARGUS server is answering
let loaded = false;
let busy = false;
let onChange = () => {};

const MODEL_KEYS = {
  "claude-opus-5-5": "set_m_opus", "claude-sonnet-5-5": "set_m_sonnet", "claude-haiku-5-5": "set_m_haiku",
  "gpt-6.2-astra": "set_m_astra", "gpt-6.2-sol": "set_m_sol", "gpt-6.1-terra": "set_m_terra", "gpt-6-luna": "set_m_luna",
  "gemini-4-carbon": "set_m_carbon", "gemini-4-neon": "set_m_neon", "gemini-4-hydrogen": "set_m_hydrogen", "gemini-3.5-flash-lite": "set_m_lite",
};
const KEY_START = { anthropic: "sk-ant-", openai: "sk-", gemini: "" };
const OFFLINE = [["anthropic", "Claude"], ["openai", "OpenAI"], ["gemini", "Gemini"]].map(([id, name]) => ({ id, name, models: [] }));
let chosen = null; // provider shown in the dialog; it becomes the active one when saved
/** The provider in the dialog, or the active one. */
const shown = (id = chosen) => (view?.providers ?? OFFLINE).find((p) => p.id === (id ?? view?.provider)) ?? (view?.providers ?? OFFLINE)[0];

let posted = 0; // counts changes sent to the server, so that an older answer does not undo them on screen

async function load() {
  const before = posted;
  let next = null;
  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    next = await r.json();
  } catch {
    /* no ARGUS server */
  }
  if (posted !== before) return;
  view = next;
  loaded = true;
  render();
}

function sourceText(p) {
  if (!view) return ["warn", t("set_src_offline")];
  if (p.credentials === "settings") return ["ok", t("set_src_ui", { hint: p.key_hint ?? "" }) + (view.remembered ? ` · ${t("set_src_remembered")}` : "")];
  if (p.credentials) return ["ok", t("set_src_env", { name: p.credentials })];
  return ["warn", t("set_src_none")];
}

function renderButton() {
  const b = $("settings-open");
  const state = !loaded ? "" : !view ? "offline" : view.credentials ? "ok" : "nokey";
  b.dataset.state = state;
  b.title = `${t("set_title")} — ${loaded ? `${shown(view?.provider).name}: ${sourceText(shown(view?.provider))[1]}` : ""}`;
}

let filled = null; // what the fields were filled from
/** Fills the fields that are edited. Not on every drawing: an answer of the server must not undo what was just chosen. */
function fillFields(p) {
  const from = JSON.stringify([p.id, p.models, view?.model, view?.remembered, view?.budget_usd]);
  if (from === filled) return;
  filled = from;
  const cur = p.models.includes(view?.model) ? view.model : p.models[0];
  $("set-model").innerHTML = p.models.map((m) => `<option value="${esc(m)}"${m === cur ? " selected" : ""}>${esc(MODEL_KEYS[m] ? t(MODEL_KEYS[m]) : m)}</option>`).join("");
  $("set-remember").checked = !!view?.remembered;
  $("set-budget").value = view?.budget_usd ?? "";
}

export function render() {
  renderButton();
  if (!$("settings-dialog").open && loaded) return;
  const p = shown();
  const [cls, text] = loaded ? sourceText(p) : ["", t("as_status_checking")];
  $("set-source").className = `set-source ${cls}`;
  $("set-source").textContent = text;
  const off = !view;
  $("set-provider").innerHTML = (view?.providers ?? OFFLINE).map((x) => `<option value="${esc(x.id)}"${x.id === p.id ? " selected" : ""}>${esc(x.name)}${x.credentials ? " ✓" : ""}</option>`).join("");
  $("set-key-label").textContent = t("set_key", { name: p.name });
  $("set-key-help").textContent = t(`set_key_help_${p.id}`);
  $("set-note").hidden = p.id !== "gemini";
  $("set-note").textContent = t("set_note_gemini");
  for (const id of ["set-provider", "set-key", "set-show", "set-model", "set-remember", "set-save", "set-test", "set-deep", "set-budget", "set-reset"]) $(id).disabled = off || busy;
  $("set-spend").textContent = view ? t("set_spend", { c: fmtUsd(view.spend_usd ?? 0), n: view.spend_requests ?? 0 }) + (view.budget_usd != null ? ` / ${fmtUsd(view.budget_usd)}` : "") : "—";
  $("set-remove").hidden = !view || p.credentials !== "settings";
  $("set-remove").disabled = busy;
  // The test buttons ask the active provider, not the one that is only being looked at.
  for (const id of ["set-test", "set-deep"]) $(id).disabled = off || busy || p.id !== view.provider;
  fillFields(p);
  $("set-key").placeholder = p.credentials === "settings" ? t("set_key_ph_replace", { hint: p.key_hint }) : KEY_START[p.id] && `${KEY_START[p.id]}…`;
  $("set-proxy").hidden = !p.base_url;
  if (p.base_url) $("set-proxy").textContent = t("set_proxy", { host: p.base_url, env: p.base_env });
}

function result(cls, html) {
  $("set-result").className = `set-result ${cls}`;
  $("set-result").innerHTML = html;
}

async function post(url, body) {
  posted++;
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

function testMessage(j) {
  if (j.ok && j.deep) return ["ok", `✓ ${esc(t("set_deep_ok", { model: j.display_name ?? j.model, s: ((j.ms ?? 0) / 1000).toFixed(1), c: fmtUsd(j.cost_usd ?? 0) }))}`];
  if (j.ok) return ["ok", `✓ ${esc(t("set_test_ok", { model: j.display_name ?? j.model }))}`];
  const key = { auth: "set_test_auth", permission: "set_test_perm", network: "set_test_net", rate_limit: "as_err_rate", bad_request: "set_test_model", quota: "as_err_quota", structured: "set_test_structured", budget: "as_err_budget" }[j.kind] ?? "set_test_other";
  return ["err", `✕ ${esc(t(key, { message: j.message ?? "", name: shown(view?.provider).name }))}`];
}

async function runTest(deep = false) {
  result("", `<span class="dots">${esc(t(deep ? "set_deep_testing" : "set_testing"))}</span>`);
  const j = await post("/api/settings/test", deep ? { deep: true } : {});
  const [cls, html] = testMessage(j);
  result(cls, html);
  if (deep) view = await (await fetch("/api/settings", { cache: "no-store" })).json().catch(() => view);
  return j.ok;
}

async function withBusy(fn) {
  if (busy) return;
  busy = true;
  render();
  try {
    await fn();
  } catch (e) {
    result("err", `✕ ${esc(e.message)}`);
  } finally {
    busy = false;
    render();
    onChange();
  }
}

function save(e) {
  e?.preventDefault();
  const key = $("set-key").value.trim();
  if (key && /\s/.test(key)) return result("err", `✕ ${esc(t("set_key_spaces"))}`);
  const budgetRaw = $("set-budget").value.trim();
  const budget = budgetRaw === "" ? null : Number(budgetRaw);
  if (budget !== null && !(budget >= 0.01 && budget <= 10000)) return result("err", `✕ ${esc(t("set_budget_bad"))}`);
  const body = { provider: shown().id, model: $("set-model").value, remember: $("set-remember").checked, budget_usd: budget };
  if (key) body.api_key = key;
  const modelChanged = view && view.model !== body.model;
  return withBusy(async () => {
    view = await post("/api/settings", body);
    chosen = filled = null;
    $("set-key").value = "";
    $("set-key").type = "password";
    const notes = [];
    if (key && !key.startsWith(KEY_START[body.provider])) notes.push(t("set_key_shape", { name: shown().name, start: KEY_START[body.provider] }));
    if (modelChanged) notes.push(t("set_model_next"));
    if (view.credentials) {
      await runTest();
      if (notes.length) $("set-result").insertAdjacentHTML("beforeend", notes.map((n) => `<div class="muted">${esc(n)}</div>`).join(""));
    } else result("warn", esc([t("set_saved_nokey"), ...notes].join(" ")));
  });
}

function remove() {
  return withBusy(async () => {
    const id = shown().id;
    // The file on disk also holds the keys of the other services: it goes with the last one.
    const others = view.providers.some((p) => p.id !== id && p.credentials === "settings");
    view = await post("/api/settings", { provider: id, api_key: null, ...(others ? {} : { remember: false }) });
    const left = shown(id).credentials;
    result("", esc(t(left ? "set_removed_env" : "set_removed", { name: left ?? "" })));
  });
}

export function openSettings() {
  const d = $("settings-dialog");
  if (!d.open) d.showModal();
  chosen = filled = null;
  result("", "");
  render();
  load().then(() => {
    if (view && !view.credentials) $("set-key").focus();
  });
}

export function initSettings(opts = {}) {
  onChange = opts.onChange ?? onChange;
  $("settings-open").onclick = openSettings;
  $("set-close").onclick = () => $("settings-dialog").close();
  $("settings-dialog").addEventListener("click", (e) => {
    if (e.target === $("settings-dialog")) $("settings-dialog").close(); // click on the backdrop
  });
  $("set-provider").onchange = () => {
    chosen = $("set-provider").value;
    $("set-key").value = ""; // a key typed for one service must not be saved for another
    result("", "");
    render();
  };
  $("set-form").onsubmit = save;
  $("set-test").onclick = () => withBusy(() => runTest(false));
  $("set-deep").onclick = () => withBusy(() => runTest(true));
  $("set-reset").onclick = () =>
    withBusy(async () => {
      view = await post("/api/settings", { reset_spend: true });
      result("", esc(t("set_reset_done")));
    });
  $("set-remove").onclick = remove;
  $("set-show").onclick = () => {
    const k = $("set-key");
    k.type = k.type === "password" ? "text" : "password";
    $("set-show").textContent = t(k.type === "password" ? "set_show" : "set_hide");
  };
  document.addEventListener("argus:open-settings", openSettings);
  load();
}

export function relabelSettings() {
  $("set-show").textContent = t($("set-key").type === "password" ? "set_show" : "set_hide");
  filled = null; // the names of the models
  render();
}

/** For automated checks. */
export const _debug = { get view() { return view; }, load };
