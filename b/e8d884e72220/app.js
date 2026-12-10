// The frame around the four steps: navigation, language, event handlers and start-up.
import { $, A, matchup, ROLES, S, segValue, setSeg, showError, startEngine, updatePerf } from "./core.js";
import { chooseDemoTeams, initDraftMeta, labelDraftMeta, loadFiles, loadLibraryGames, loadSamples, loadStored, onMatchupChange, relabelMatchup, renderDataMenu, resetToSamples } from "./data.js";
import { initMap, map, onMapHover, redrawMap, renderMacro } from "./scout.js";
import { act, applyTeams, demoDraft, mayDiscard, newSeries, nextGame, renderDraft, renderPool, restoreDiscarded, restoreSeries, setDraft, settingsChanged, undo } from "./draft.js";
import { keepFocus, local } from "./dom.js";
import { assistContext, buildReport, showsDemo } from "./context.js";
import { applyStatic, getLang, setLang, t } from "./i18n.js";
import { initBackground, relabelBackground, runHashHooks } from "./bg-ui.js";
import { _debug as assistDebug, initAssist, onTabChange, refreshStatus as refreshAssistStatus, relabelAssist, setOpen as setAssistOpen } from "./assist.js";
import { _debug as settingsDebug, initSettings, relabelSettings } from "./settings.js";
import { _debug as scenarioDebug, demoPlans, initScenarios, renderScenarios } from "./scenarios.js";
import { initSimulation, renderSimulation } from "./simulation.js";
import { _debug as replayDebug } from "./replay.js";
import { fetchDraftMeta, initLibrary, relabelLibrary } from "./library.js";
import { enableDemo, initIntro, onIntroTab, relabelIntro, startDemo } from "./intro.js";
import { _debug as reportDebug, initReport } from "./report.js";

const STEPS = ["macro", "draft", "scenarios", "simulate"];
let currentTab = "macro";

function renderStepChrome() {
  $("tab-hint").textContent = t(`hint_${currentTab}`);
  const next = STEPS[STEPS.indexOf(currentTab) + 1];
  $("next-step").hidden = !next;
  if (next) $("next-step").textContent = t("next_step", { step: t(`tab_${next}`) });
  document.querySelectorAll(".tabs button").forEach((b) => {
    const on = b.dataset.tab === currentTab;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    b.classList.toggle("done", STEPS.indexOf(b.dataset.tab) < STEPS.indexOf(currentTab));
  });
}

function switchTab(name) {
  if (!STEPS.includes(name)) return;
  currentTab = name;
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("on", el.id === `tab-${name}`));
  location.hash = name;
  if (name === "scenarios") renderScenarios();
  if (name === "simulate") renderSimulation();
  renderStepChrome();
  onTabChange(name);
  onIntroTab(name);
}

/** The role filter of the champion list. A click changes the list only. */
function renderRoles() {
  keepFocus($("d-roles"), () => ($("d-roles").innerHTML = ["all", ...ROLES].map((r) => `<button data-role="${r}" class="${S.role === r ? "on" : ""}" aria-pressed="${S.role === r}">${t(r === "all" ? "role_all" : r)}</button>`).join("")));
  $("d-roles").querySelectorAll("button").forEach((b) => (b.onclick = () => { S.role = b.dataset.role; renderRoles(); renderPool(); }));
}

function relabel() {
  applyStatic();
  renderRoles();
  if (S.team) renderMacro();
  if (S.draft) renderDraft();
  if (S.matchCount != null) renderDataMenu();
  renderScenarios();
  renderSimulation();
  renderStepChrome();
  relabelBackground();
  relabelAssist();
  relabelSettings();
  relabelLibrary();
  relabelIntro();
  if (S.teams) relabelMatchup();
  labelDraftMeta();
  updatePerf();
}

function wire() {
  document.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
  document.querySelector(".tabs").onkeydown = (e) => {
    const i = STEPS.indexOf(currentTab), to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: STEPS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    switchTab(STEPS[(to + STEPS.length) % STEPS.length]);
    $(`step-${currentTab}`).focus();
  };
  $("lang").onclick = () => { setLang(getLang() === "en" ? "ko" : "en"); relabel(); };
  for (const id of ["m-who", "m-layer"]) {
    $(id).onclick = (e) => {
      const b = e.target.closest("button[data-value]");
      if (!b) return;
      setSeg(id, b.dataset.value);
      renderMacro();
    };
    setSeg(id, segValue(id));
  }
  for (const id of ["m-objective", "m-window"]) $(id).onchange = renderMacro;
  for (const id of ["m-side", "m-games"]) $(id).onchange = redrawMap; // what is drawn, not what is computed
  // A team cannot play itself: choosing the other side's team swaps the two.
  for (const [id, other] of [["g-us", "g-them"], ["g-them", "g-us"]]) {
    $(id).onchange = () => {
      const before = S.matchup?.[id] ?? "";
      if ($(id).value && $(id).value === $(other).value) $(other).value = before;
      onMatchupChange();
    };
  }
  $("g-swap").onclick = () => {
    const m = matchup();
    $("g-us").value = m.them;
    $("g-them").value = m.us;
    onMatchupChange();
  };
  $("next-step").onclick = () => switchTab(STEPS[STEPS.indexOf(currentTab) + 1]);
  $("data-menu").addEventListener("toggle", () => { if ($("data-menu").open) updatePerf(); });
  $("m-files").onchange = (e) => { if (e.target.files.length) loadFiles([...e.target.files]).catch(showError); e.target.value = ""; };
  $("m-reset").onclick = () => resetToSamples().catch(showError);
  $("m-implications").onclick = (e) => {
    if (!e.target.closest("#m-to-draft")) return;
    if (segValue("m-who") !== "us") {
      $("d-link").checked = true;
      applyTeams();
    }
    switchTab("draft");
  };
  map.c.onmousemove = onMapHover;
  map.c.onmouseleave = () => ($("tooltip").hidden = true);
  $("d-new").onclick = () => mayDiscard("new_confirm") && newSeries();
  $("d-restore").onclick = restoreDiscarded;
  $("d-link").onchange = applyTeams;
  for (const id of ["d-depth", "d-beam", "d-width"]) $(id).onchange = () => setDraft(A.draft_state());
  $("d-pool").onclick = (e) => { const b = e.target.closest(".champ"); if (b && !b.classList.contains("off")) act(() => A.draft_apply(Number(b.dataset.id))); };
  $("d-recs").onclick = (e) => { const li = e.target.closest("li"); if (li) act(() => A.draft_apply(Number(li.dataset.id))); };
  $("d-recs").onkeydown = (e) => {
    const li = e.target.closest("li");
    if (!li || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    act(() => A.draft_apply(Number(li.dataset.id)));
    $("d-recs").querySelector("li")?.focus(); // the list is new: go on with its first entry
  };
  $("d-apply-top").onclick = () => S.recs?.recs.length && act(() => A.draft_apply(S.recs.recs[0].champ));
  $("d-auto").onchange = () => setDraft(A.draft_state());
  $("d-search").oninput = renderPool;
  $("d-played-them").open = !matchMedia("(max-width: 760px)").matches; // on a phone the recommendations come first
  $("d-undo").onclick = () => act(undo);
  $("d-skip").onclick = () => act(() => A.draft_skip_ban());
  $("d-reset").onclick = () => mayDiscard("reset_game_confirm") && act(() => A.draft_reset());
  $("d-next").onclick = () => act(nextGame);
  for (const id of ["d-mode", "d-bo", "d-side", "d-first"]) $(id).onchange = settingsChanged;
  // The skip link goes to the step on screen without touching the hash, which names the step.
  document.querySelector(".skip").onclick = (e) => { e.preventDefault(); $("content").focus(); };
  // Back and forward: the address names the step.
  window.addEventListener("hashchange", () => {
    const step = STEPS.find((s) => new URLSearchParams(location.hash.slice(1)).has(s));
    if (step && step !== currentTab) switchTab(step);
  });
}

/** One click fills all four steps: the opponent, a drafted game, plans against them and their comparison. */
async function fillSteps(to) {
  await samplesLoaded;
  if (!mayDiscard("new_confirm")) return false;
  chooseDemoTeams();
  setSeg("m-who", "them");
  setSeg("m-layer", "paths");
  onMatchupChange();
  demoDraft();
  demoPlans();
  switchTab(to);
  return true;
}
let samplesLoaded = Promise.resolve();

async function boot() {
  try {
    const meta = fetchDraftMeta(); // asked at once; on the public site the answer is a 404
    applyStatic();
    initIntro();
    initBackground(); // not awaited: presets paint immediately, a custom image arrives later
    await startEngine();
    initMap();
    wire();
    initAssist({ getContext: assistContext, showsDemo, fillDemo: startDemo, tab: "macro" });
    initSettings({ onChange: refreshAssistStatus });
    initScenarios({ switchTab });
    initSimulation();
    initReport({ build: buildReport, showError });
    relabel();
    // On the first visit the app does not wait for all samples. Later the chosen teams may need any of them.
    let loadRest = null;
    if (!(await loadStored())) loadRest = await loadSamples({ quick: local.get("argus.them") === null });
    await initDraftMeta(meta);
    initLibrary({ onLoad: loadLibraryGames, onImport: initDraftMeta, showError }); // not awaited: the app works without it
    const hash = new URLSearchParams(location.hash.slice(1));
    // The demo helper below (#draft&auto=12) always starts from an empty draft and does not replace the stored one.
    const demo = hash.has("auto");
    if (demo || !restoreSeries()) newSeries();
    S.saveDraft = !demo;
    for (const step of STEPS) if (hash.has(step)) switchTab(step);
    // Demo / screenshot helper: #draft&auto=12 applies the top recommendation 12 times.
    for (let i = 0; i < Number(hash.get("auto") || 0) && S.recs?.recs.length; i++) act(() => A.draft_apply(S.recs.recs[0].champ));
    if (hash.has("ko")) { setLang("ko"); relabel(); }
    await runHashHooks(hash);
    window.__argus = { A, S, map, assist: assistDebug, assistContext, scenarios: scenarioDebug, replay: replayDebug, settings: settingsDebug, report: reportDebug, switchTab, setAssistOpen }; // for automated checks
    document.body.dataset.usable = "1";
    reveal();
    samplesLoaded = loadRest?.() ?? samplesLoaded;
    enableDemo(fillSteps);
    await samplesLoaded;
    document.body.dataset.ready = "1"; // everything has arrived (for automated checks)
  } catch (e) {
    reveal();
    showError(e);
    console.error(e);
  }
}

/** The first screen is drawn: show it at once. */
function reveal() {
  if (!document.documentElement.classList.contains("booting")) return;
  document.documentElement.classList.remove("booting");
}

boot();
