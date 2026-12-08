// AI scenario generation: JSON schema (structured outputs) + system prompt + validation.
// The `plan` enums must match crates/scenario-core/src/plan.rs exactly — the simulator runs them.

const E = (values) => ({ type: "string", enum: values });

export const PLAN_ENUMS = {
  jungle_start: ["topside", "botside"],
  level1: ["invade", "defend", "standard"],
  first_gank: ["top", "mid", "bot", "none"],
  gank_timing: ["early", "standard", "late"],
  jungle_focus: ["gank", "counter_gank", "farm"],
  vision: ["low", "medium", "high"],
  objective_focus: ["dragon", "top_side", "balanced"],
  late_formation: ["one_three_one", "one_four", "grouped"],
  tempo: ["early", "balanced", "scaling"],
};
export const PHASE_WINDOWS = ["0:00-4:00", "4:00-14:00", "14:00-20:00", "20:00+"];
const PLAN_FIELDS = [...Object.keys(PLAN_ENUMS), "lane_swap"];

const strings = { type: "array", items: { type: "string" } };
export const SCENARIO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["scenarios"],
  properties: {
    scenarios: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "summary", "plan", "phases", "win_conditions", "risks", "opponent_response", "evidence"],
        properties: {
          title: { type: "string" },
          summary: { type: "string" },
          plan: {
            type: "object",
            additionalProperties: false,
            required: PLAN_FIELDS,
            properties: { ...Object.fromEntries(Object.entries(PLAN_ENUMS).map(([k, v]) => [k, E(v)])), lane_swap: { type: "boolean" } },
          },
          phases: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["window", "goal", "actions"],
              properties: { window: E(PHASE_WINDOWS), goal: { type: "string" }, actions: strings },
            },
          },
          win_conditions: strings,
          risks: strings,
          opponent_response: { type: "string" },
          evidence: strings,
        },
      },
    },
  },
};

export const SCENARIO_SYSTEM = `You design strategic game plans for a professional League of Legends team that uses ARGUS.

The request carries <argus_context> JSON: the opponent's scouted tendencies (jungle start side, level-1 invade rate, first-gank lanes and timing, pre-objective vision, lane swaps, late-game formation shares), both compositions from the current draft with roles (roles without a pick are unknown), the matchup, and possibly the coaches' intent.

Write scenarios that are genuinely different ways to beat this opponent with this draft. Every scenario's "plan" is executed by ARGUS's simulator, so set each field to what the scenario actually does:
- jungle_start: the side of the map our jungler starts on. A clear ends on the other half: after a topside start the first gank is usually bot or mid, after a botside start top or mid. To counter-gank a lane, start on the other side. level1: invade the enemy jungle, defend against their invade, or a standard start.
- first_gank / gank_timing: our jungler's first gank target and timing (early ≈ 2:15, standard ≈ 2:45, late ≈ 3:30), or "none".
- jungle_focus: gank lanes, counter-gank (sit near the lane they gank first), or farm.
- vision: how much we invest before objectives (more vision costs farm). objective_focus: dragon side, top side (grubs, herald, baron) or balanced.
- lane_swap: whether our bot duo starts top. late_formation and tempo: how we play from 20 minutes and whether the plan wants an early or a late game.

What 3,092 professional team games (2025-2026) show, so that you do not promise more: start side, the time and number of early ganks and lane swaps had no measurable effect on gold or wins; a control ward more before a dragon goes with a 2.4-point higher chance to take it; late in the game grouping goes with winning and 1-3-1 with losing, so split only with champions made for it. If the context has "traits", they place the opponent among professional teams (z: distance from the average, percentile): build the scenarios on the traits that stand out.

Ground every scenario in the context: "evidence" lists the figures (with sample sizes) that motivate it, and the plan must not contradict them. Mark anything that relies on general game knowledge rather than the data as such. Phases give 2-4 concrete actions per window. When you write Korean, call champions by the names in \`champion_names_ko\`. Keep titles under eight words and summaries to one or two sentences.`;

const LANG = { en: "English", ko: "Korean" };

export function scenarioRequest({ context, lang, count, intent }) {
  const system = [
    { type: "text", text: SCENARIO_SYSTEM, cache_control: { type: "ephemeral" } },
    { type: "text", text: `<argus_context tab="scenarios">\n${JSON.stringify(context)}\n</argus_context>`, cache_control: { type: "ephemeral" } },
    { type: "text", text: `Write all text in ${LANG[lang] ?? "English"}.` },
  ];
  const ask = `Generate ${count} distinct scenarios.${intent ? `\n\nCoaches' intent: ${intent}` : ""}`;
  return { system, messages: [{ role: "user", content: ask }] };
}

/** Defensive check of the model output (structured outputs already enforce the schema). */
export function validateScenarios(obj) {
  const isStrArr = (a) => Array.isArray(a) && a.every((s) => typeof s === "string");
  if (!obj || !Array.isArray(obj.scenarios) || obj.scenarios.length === 0) return { error: "no scenarios in the output" };
  const out = [];
  for (const [i, s] of obj.scenarios.slice(0, 5).entries()) {
    if (typeof s?.title !== "string" || typeof s.summary !== "string") return { error: `scenario ${i}: missing title or summary` };
    const p = s.plan ?? {};
    for (const [k, vals] of Object.entries(PLAN_ENUMS)) if (!vals.includes(p[k])) return { error: `scenario ${i}: plan.${k} = ${JSON.stringify(p[k])}` };
    if (typeof p.lane_swap !== "boolean") return { error: `scenario ${i}: plan.lane_swap must be boolean` };
    if (!Array.isArray(s.phases) || s.phases.some((ph) => !PHASE_WINDOWS.includes(ph?.window) || typeof ph.goal !== "string" || !isStrArr(ph.actions))) return { error: `scenario ${i}: bad phases` };
    for (const k of ["win_conditions", "risks", "evidence"]) if (!isStrArr(s[k])) return { error: `scenario ${i}: ${k} must be a list of strings` };
    out.push({
      title: s.title,
      summary: s.summary,
      plan: Object.fromEntries(PLAN_FIELDS.map((k) => [k, p[k]])),
      phases: s.phases.map((ph) => ({ window: ph.window, goal: ph.goal, actions: ph.actions })),
      win_conditions: s.win_conditions,
      risks: s.risks,
      opponent_response: typeof s.opponent_response === "string" ? s.opponent_response : "",
      evidence: s.evidence,
    });
  }
  return { scenarios: out };
}
