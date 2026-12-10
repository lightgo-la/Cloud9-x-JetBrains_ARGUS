// Getting professional matches into the library from the data menu: finds the data folder, starts the import on the ARGUS server of this computer and
// shows how it goes. On a static host (the public site) nothing of this is shown.
import { t } from "./i18n.js";
import { $, esc } from "./dom.js";

let view = null; // the last answer of the server
let problem = null; // why the last try did not start: { kind, error }
let onDone = async () => {};

async function ask(path, body) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error), { kind: j.kind });
  return j;
}

const KINDS = ["not_found", "repository", "not_ours", "empty", "disk"];
const reason = (e) => (KINDS.includes(e.kind) ? t(`imp_e_${e.kind}`, { m: e.message }) : t("imp_e_other", { m: e.message }));

function statusText() {
  if (problem) return reason(problem);
  if (view.state === "running") return view.of ? (view.done < view.of ? t("imp_reading", { n: view.done, of: view.of }) : t("imp_writing")) : t("imp_starting");
  if (view.state === "failed") return reason(view.error);
  return view.state === "canceled" ? t("imp_canceled") : "";
}

export function relabelImport() {
  if (!view?.available) return;
  const running = view.state === "running";
  $("imp-title").textContent = view.library ? t("imp_again", { games: view.library.games.toLocaleString(), d: view.library.imported }) : t("imp_title");
  $("imp-found").innerHTML = (view.folders ?? []).map((f) => `<button type="button" class="primary" data-dir="${esc(f)}" title="${esc(f)}"${running ? " disabled" : ""}>${esc(t("imp_use", { f }))}</button>`).join("");
  $("imp-none").hidden = !!view.folders?.length;
  $("imp-start").disabled = $("imp-dir").disabled = running;
  $("imp-stop").hidden = !running;
  $("imp-bar").hidden = !running;
  $("imp-bar").max = view.of || 1;
  if (view.of) $("imp-bar").value = view.done;
  else $("imp-bar").removeAttribute("value");
  const text = statusText();
  if ($("imp-status").textContent !== text) $("imp-status").textContent = text;
  $("imp-status").classList.toggle("bad", !!problem || view.state === "failed");
  // The good news stands where it goes on: above the choice of teams.
  const done = view.state === "done";
  $("imp-result").hidden = !done;
  $("imp-result").textContent = done ? t("imp_done", { games: view.result.games.toLocaleString(), teams: view.result.teams, s: Math.max(1, Math.round(view.result.ms / 1000)) }) : "";
}

/** Looks every half second until the import is over, also one that was started before the page was reloaded. */
async function follow() {
  while (view.state === "running") {
    await new Promise((r) => setTimeout(r, 500));
    try {
      view = { folders: view.folders, ...(await ask("/api/import")) };
    } catch {
      view = { ...view, state: "failed", error: { kind: "other", message: t("imp_gone") } }; // ARGUS was closed
    }
    relabelImport();
  }
  if (view.state !== "done") return;
  await onDone();
  $("imp").open = false;
  const at = document.activeElement; // the button that was pressed is disabled or folded away by now
  if ($("data-menu").open && (!at || at === document.body || $("imp").contains(at))) $("lib-us").focus();
}

async function start(dir) {
  problem = null;
  if (!dir.trim()) return $("imp-dir").focus();
  try {
    view = { folders: view.folders, ...(await ask("/api/import", { dir })) };
  } catch (e) {
    problem = { kind: e.kind, message: e instanceof TypeError ? t("imp_gone") : e.message }; // TypeError: nobody answered
    return relabelImport();
  }
  relabelImport();
  await follow();
}

/** `onDone`: the library is new. `showError`: for what nobody expected. */
export async function initImport(opts) {
  onDone = opts.onDone;
  try {
    view = await ask("/api/import?search");
  } catch {
    return;
  }
  if (!view.available) return;
  $("imp").hidden = false;
  $("imp").open = !view.library;
  $("imp-source").href = view.source;
  $("imp-found").onclick = (e) => {
    const b = e.target.closest("[data-dir]");
    if (b) start(b.dataset.dir).catch(opts.showError);
  };
  $("imp-form").onsubmit = (e) => {
    e.preventDefault();
    start($("imp-dir").value).catch(opts.showError);
  };
  $("imp-stop").onclick = () => ask("/api/import", { cancel: true }).catch(opts.showError);
  $("lib-load").addEventListener("click", () => {
    if (view.state === "done") view = { ...view, state: "idle" };
    relabelImport();
  });
  // Somebody who has just unpacked the data opens the menu again.
  $("imp").addEventListener("toggle", search);
  $("data-menu").addEventListener("toggle", search);
  if (view.state === "done") view = { ...view, state: "idle" }; // old news
  relabelImport();
  follow().catch(opts.showError);
}

async function search() {
  if (!$("data-menu").open || !$("imp").open || view.state === "running") return;
  try {
    const { folders } = await ask("/api/import?search");
    view = { ...view, folders };
    if (folders.length) problem = null; // what was wrong with another folder
    relabelImport();
  } catch {
    // the next attempt says what is wrong
  }
}
