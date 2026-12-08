// The introduction on the first visit, and the demo that fills all four steps with one click.
import { $, clearError, S, showError } from "./core.js";
import { local } from "./dom.js";
import { t } from "./i18n.js";

const SEEN_KEY = "argus.intro";
let demo = false; // the panel explains the demo instead of the app
let tab = "macro";
let fill = async () => false;

function render() {
  $("intro-title").textContent = demo ? t("demo_title", { step: t(`tab_${tab}`) }) : t("intro_title");
  $("intro-body").textContent = t(demo ? `demo_${tab}` : "intro_body", { team: S.team, implications: t("implications") });
  $("intro-data").hidden = demo || !S.synthetic;
  $("intro-demo").hidden = demo;
}

export function showIntro(on) {
  $("intro").hidden = !on;
  if (!on) demo = false;
  render();
}

/** Runs the demo and shows step `to`. True if it ran. */
export async function startDemo(to = "macro") {
  clearError();
  $("intro-demo").disabled = true;
  $("intro-demo").textContent = t("intro_filling");
  // Let the button repaint first: the draft takes a moment and runs on this thread.
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
  try {
    demo = await fill(to);
    if (demo) $("intro").hidden = false; // it now says what to look at
  } catch (e) {
    showError(e);
  }
  $("intro-demo").disabled = false;
  $("intro-demo").textContent = t("intro_demo");
  render();
  return demo;
}

/** Called before the engine has loaded, so that a slow line shows something to read. */
export function initIntro() {
  const seen = local.get(SEEN_KEY) === "0";
  $("intro-close").onclick = () => {
    showIntro(false);
    local.set(SEEN_KEY, "0");
  };
  $("intro-open").onclick = () => {
    demo = false;
    showIntro(true);
    $("intro").scrollIntoView({ block: "center" });
    $("intro-demo").focus({ preventScroll: true });
  };
  $("intro-demo").onclick = () => startDemo();
  showIntro(!seen);
}

/** `fillSteps` does the work of the demo and returns false if the coach declined it. */
export function enableDemo(fillSteps) {
  fill = fillSteps;
  $("intro-demo").disabled = false;
}

export function onIntroTab(name) {
  tab = name;
  render();
}

export const relabelIntro = render;
