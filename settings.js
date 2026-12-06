// Settings (⚙, top right): connect the Claude API from the UI.
// The key goes once to the local ARGUS server (127.0.0.1) and is never sent back or kept in the browser.
import { t } from "./i18n.js";
import { escapeHtml as esc } from "./md.js";
import { fmtUsd } from "./assist.js";

const $ = (id) => document.getElementById(id);
let view = null; // GET /api/settings, or null when no ARGUS server is answering
let loaded = false;
let busy = false;
let onChange = () => {};

const MODEL_KEYS = { "claude-opus-5-5": "set_m_opus", "claude-sonnet-5-5": "set_m_sonnet", "claude-haiku-5-5": "set_m_haiku" };

async function load() {
  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    view = await r.json();
  } catch {
    view = null;
  }
  loaded = true;
  render();
}

function sourceText() {
  if (!view) return ["warn", t("set_src_offline")];
  if (view.credentials === "settings") return ["ok", t("set_src_ui", { hint: view.key_hint ?? "" }) + (view.remembered ? ` · ${t("set_src_remembered")}` : "")];
  if (view.credentials) return ["ok", t("set_src_env", { name: view.credentials })];
  return ["warn", t("set_src_none")];
}

function renderButton() {
  const b = $("settings-open");
  const state = !loaded ? "" : !view ? "offline" : view.credentials ? "ok" : "nokey";
  b.dataset.state = state;
  b.title = `${t("set_title")} — ${loaded ? sourceText()[1] : ""}`;
}

export function render() {
  renderButton();
  if (!$("settings-dialog").open && loaded) return;
  const [cls, text] = loaded ? sourceText() : ["", t("as_status_checking")];
  $("set-source").className = `set-source ${cls}`;
  $("set-source").textContent = text;
  const off = !view;
  for (const id of ["set-key", "set-show", "set-model", "set-remember", "set-save", "set-test", "set-deep", "set-budget", "set-reset"]) $(id).disabled = off || busy;
  $("set-spend").textContent = view ? t("set_spend", { c: fmtUsd(view.spend_usd ?? 0), n: view.spend_requests ?? 0 }) + (view.budget_usd != null ? ` / ${fmtUsd(view.budget_usd)}` : "") : "—";
  if (document.activeElement !== $("set-budget")) $("set-budget").value = view?.budget_usd ?? "";
  $("set-remove").hidden = !view || view.credentials !== "settings";
  $("set-remove").disabled = busy;
  const models = view?.models ?? Object.keys(MODEL_KEYS);
  const cur = view?.model ?? models[0];
  $("set-model").innerHTML = models.map((m) => `<option value="${esc(m)}"${m === cur ? " selected" : ""}>${esc(MODEL_KEYS[m] ? t(MODEL_KEYS[m]) : m)}</option>`).join("");
  $("set-remember").checked = !!view?.remembered;
  $("set-key").placeholder = view?.credentials === "settings" ? t("set_key_ph_replace", { hint: view.key_hint }) : "sk-ant-…";
  $("set-proxy").hidden = !view?.base_url;
  if (view?.base_url) $("set-proxy").textContent = t("set_proxy", { host: view.base_url });
}

function result(cls, html) {
  $("set-result").className = `set-result ${cls}`;
  $("set-result").innerHTML = html;
}

async function post(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

function testMessage(j) {
  if (j.ok && j.deep) return ["ok", `✓ ${esc(t("set_deep_ok", { model: j.display_name ?? j.model, s: ((j.ms ?? 0) / 1000).toFixed(1), c: fmtUsd(j.cost_usd ?? 0) }))}`];
  if (j.ok) return ["ok", `✓ ${esc(t("set_test_ok", { model: j.display_name ?? j.model }))}`];
  const key = { auth: "set_test_auth", permission: "set_test_perm", network: "set_test_net", rate_limit: "as_err_rate", bad_request: "set_test_model", structured: "set_test_structured", budget: "as_err_budget" }[j.kind] ?? "set_test_other";
  return ["err", `✕ ${esc(t(key, { message: j.message ?? "" }))}`];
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
  const body = { model: $("set-model").value, remember: $("set-remember").checked, budget_usd: budget };
  if (key) body.api_key = key;
  const modelChanged = view && view.model !== body.model;
  return withBusy(async () => {
    view = await post("/api/settings", body);
    $("set-key").value = "";
    $("set-key").type = "password";
    const notes = [];
    if (key && !key.startsWith("sk-ant-")) notes.push(t("set_key_shape"));
    if (modelChanged) notes.push(t("set_model_next"));
    if (view.credentials) {
      await runTest();
      if (notes.length) $("set-result").insertAdjacentHTML("beforeend", notes.map((n) => `<div class="muted">${esc(n)}</div>`).join(""));
    } else result("warn", esc([t("set_saved_nokey"), ...notes].join(" ")));
  });
}

function remove() {
  return withBusy(async () => {
    view = await post("/api/settings", { api_key: null, remember: false });
    result("", esc(t(view.credentials ? "set_removed_env" : "set_removed", { name: view.credentials ?? "" })));
  });
}

export function openSettings() {
  const d = $("settings-dialog");
  if (!d.open) d.showModal();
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
  render();
}

/** For automated checks. */
export const _debug = { get view() { return view; }, load };
