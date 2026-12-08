//! Composition scoring (fast, allocation-free) and the detailed report the UI shows.

use crate::champions::*;
use crate::champset::ChampId;
use crate::draft::{assign_roles, likely_roles};
use argus_domain::Role;
use serde::{Deserialize, Serialize};

/// Full-team targets (5 champions) for the saturating components.
pub const T_DMG: f32 = 20.0;
pub const T_TANK: f32 = 7.0;
pub const T_CC: f32 = 9.0;
pub const T_CLEAR: f32 = 14.0;
pub const ROLE_PENALTY: f32 = 40.0;
/// Score of an empty team, so partial drafts compare sensibly.
pub const NEUTRAL: f32 = 50.0;
/// Points for a fully comfortable composition (champions the team has played a lot).
pub const COMFORT_WEIGHT: f32 = 12.0;

/// Counter-requirements shared by the score (as floors) and the report (as warnings), so the
/// engine never recommends a composition it then warns about (QA: 34 % of engine comps did).
pub const VS_SPLIT_RATE: f32 = 0.4;
pub const VS_SIDE_AVG: f32 = 2.5;
pub const VS_EARLY_RATE: f32 = 0.5;
pub const VS_EARLY_AVG: f32 = 2.8;
pub const VS_TOP_GANK: f32 = 0.5;
pub const VS_TOP_SUM: f32 = 5.0;
/// Points lost per attribute point an average falls below its floor...
pub const FLOOR_PENALTY: f32 = 8.0;
/// ...plus a flat step, because the matching warning is binary (QA: a 0.1 shortfall cost only
/// 0.8 points, so linked drafts still tripped the warning in 2 % of games).
pub const FLOOR_STEP: f32 = 4.0;

/// Composition warning thresholds (from 3 picks), also enforced as score steps.
pub const AD_HEAVY: f32 = 0.75;
pub const AP_HEAVY: f32 = 0.25;
pub const FRONTLINE_FRAC: f32 = 0.5;
pub const CC_FRAC: f32 = 0.5;
pub const CLEAR_FRAC: f32 = 0.6;
/// Flat cost of tripping a composition warning (QA: once the counter floors existed, 0.5 % of
/// engine comps went AD/AP-heavy because the smooth balance term costs only ~3 points at 75 %).
pub const WARN_STEP: f32 = 8.0;

fn floor_penalty(floor: f32, value: f32) -> f32 {
    if floor > 0.0 && value < floor { FLOOR_STEP + FLOOR_PENALTY * (floor - value) } else { 0.0 }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Weights {
    pub tank: f32,
    pub cc: f32,
    pub clear: f32,
    pub side: f32,
    pub early: f32,
    /// Extra weight on early+tank for whoever plays top (counter to topside ganks).
    pub top_early: f32,
    /// Floors (0 = off): minimum average side-lane / early strength, minimum early+tank of the top laner.
    #[serde(default)]
    pub side_min: f32,
    #[serde(default)]
    pub early_min: f32,
    #[serde(default)]
    pub top_min: f32,
}

impl Default for Weights {
    fn default() -> Self {
        Weights { tank: 1.0, cc: 1.0, clear: 1.0, side: 1.0, early: 1.0, top_early: 0.0, side_min: 0.0, early_min: 0.0, top_min: 0.0 }
    }
}

/// Macro tendencies of the opponent that the draft reacts to (fed from MacroCore).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct OpponentTendency {
    pub early_aggression: f32,
    pub split_131: f32,
    pub split_14: f32,
    /// Share of games whose first gank went top.
    pub gank_top: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct Adjustment {
    pub code: &'static str,
    pub factor: f32,
    pub cause: f32,
}

/// Turns opponent tendencies into weights for *our* composition.
pub fn weights_vs(t: &OpponentTendency) -> (Weights, Vec<Adjustment>) {
    let w = Weights {
        tank: 1.0,
        cc: 1.0 + 0.3 * t.early_aggression,
        clear: 1.0 + 1.0 * t.split_131 + 0.5 * t.split_14,
        side: 1.0 + 1.5 * t.split_131 + 0.6 * t.split_14,
        early: 1.0 + 1.2 * t.early_aggression,
        top_early: ((t.gank_top - 0.3).max(0.0) / 0.7 * 2.0).min(2.0),
        side_min: if t.split_131 >= VS_SPLIT_RATE { VS_SIDE_AVG } else { 0.0 },
        early_min: if t.early_aggression >= VS_EARLY_RATE { VS_EARLY_AVG } else { 0.0 },
        top_min: if t.gank_top >= VS_TOP_GANK { VS_TOP_SUM } else { 0.0 },
    };
    let mut adj = Vec::new();
    let mut push = |code, factor: f32, cause| {
        if (factor - 1.0).abs() > 0.05 {
            adj.push(Adjustment { code, factor, cause });
        }
    };
    push("early_weight", w.early, t.early_aggression);
    push("cc_weight", w.cc, t.early_aggression);
    push("side_weight", w.side, t.split_131.max(t.split_14));
    push("clear_weight", w.clear, t.split_131.max(t.split_14));
    if w.top_early > 0.05 {
        adj.push(Adjustment { code: "top_early_weight", factor: 1.0 + w.top_early, cause: t.gank_top });
    }
    for (code, floor, cause) in [("side_floor", w.side_min, t.split_131), ("early_floor", w.early_min, t.early_aggression), ("top_floor", w.top_min, t.gank_top)] {
        if floor > 0.0 {
            adj.push(Adjustment { code, factor: floor, cause });
        }
    }
    (w, adj)
}

#[derive(Clone, Debug, Default)]
pub struct TeamContext {
    pub weights: Weights,
    /// Per-champion comfort 0..1 (e.g. from the team's match history). May be empty.
    pub comfort: Vec<f32>,
    /// Per-champion presence in professional drafts 0..1 (see `meta`). Empty: draft by composition alone.
    pub meta: Vec<f32>,
}

/// Points per pick for a champion that is in every professional draft. Chosen on 2025 drafts, checked on 2026 (`argus-qa grid`).
pub const META_POINTS: f32 = 60.0;

impl TeamContext {
    fn comfort(&self, id: ChampId) -> f32 {
        self.comfort.get(id as usize).copied().unwrap_or(0.0)
    }
}

/// Hot path used by the search: the composition plus how contested its champions are.
pub fn score(db: &ChampionDb, picks: &[ChampId], ctx: &TeamContext) -> f32 {
    let meta = if ctx.meta.is_empty() { 0.0 } else { picks.iter().map(|&c| ctx.meta.get(c as usize).copied().unwrap_or(0.0)).sum::<f32>() };
    composition(db, picks, ctx) + META_POINTS * meta
}

/// How well the picks fit together, for this team and against this opponent. `picks.len() <= 5`.
pub fn composition(db: &ChampionDb, picks: &[ChampId], ctx: &TeamContext) -> f32 {
    let n = picks.len();
    if n == 0 {
        return NEUTRAL;
    }
    let mut t = [0.0f32; 7];
    let mut masks = [0u8; 5];
    let mut comfort = 0.0;
    for (i, &c) in picks.iter().enumerate() {
        let ch = db.get(c);
        for k in 0..7 {
            t[k] += ch.attrs[k];
        }
        masks[i] = ch.roles;
        comfort += ctx.comfort(c);
    }
    let nf = n as f32;
    let k = nf / 5.0;
    let sat = |v: f32, target: f32| (v / (target * k)).min(1.0);
    let dmg = t[PHYS] + t[MAGIC];
    let ad = if dmg > 0.0 { t[PHYS] / dmg } else { 0.5 };
    let balance = 1.0 - ((ad - 0.5).abs() - 0.2).max(0.0) / 0.3;
    // One champion has no "damage mix"; phase the penalty in from two picks to three.
    let balance_weight = ((nf - 1.0) / 2.0).clamp(0.0, 1.0);
    let w = &ctx.weights;
    let mut s = 18.0 * (1.0 - balance_weight * (1.0 - balance))
        + 12.0 * sat(dmg, T_DMG)
        + 16.0 * w.tank * sat(t[TANK], T_TANK)
        + 16.0 * w.cc * sat(t[CC], T_CC)
        + 12.0 * w.clear * sat(t[CLEAR], T_CLEAR)
        + 8.0 * w.side * t[SIDE] / (5.0 * nf)
        + 8.0 * w.early * t[EARLY] / (5.0 * nf)
        + COMFORT_WEIGHT * comfort / nf;
    if n >= 3 {
        let mut warned = 0.0;
        warned += (ad >= AD_HEAVY || ad <= AP_HEAVY) as u8 as f32;
        warned += (t[TANK] < FRONTLINE_FRAC * T_TANK * k) as u8 as f32;
        warned += (t[CC] < CC_FRAC * T_CC * k) as u8 as f32;
        s -= WARN_STEP * warned;
    }
    // Who plays what matters only against an opponent; otherwise it is enough (and faster) to know that it fits.
    let fitted = w.side_min > 0.0 || w.early_min > 0.0 || w.top_early > 0.0 || w.top_min > 0.0;
    let (roles, fits) = if fitted { likely_roles(db, picks) } else { ([0; 5], assign_roles(&masks[..n]).is_some()) };
    if n >= 2 && (w.side_min > 0.0 || w.early_min > 0.0) {
        // Judge the team as it can still become: a bot laner and a support to come will not add much in the side lanes, a top laner will.
        // (QA: the average so far let the engine run into picks that could no longer lift the team over the floor.)
        let (mut side, mut early) = (t[SIDE], t[EARLY]);
        let open = (0..5).filter(|i| !roles[..n].iter().any(|x| *x as usize == *i));
        for p in open.map(|i| db.prospect(i)) {
            side += p[0];
            early += p[1];
        }
        // Ramp in with the number of picks: much can still change after two.
        let ramp = (nf - 1.0) / 4.0;
        s -= ramp * (floor_penalty(w.side_min, side / 5.0) + floor_penalty(w.early_min, early / 5.0));
    }
    if !fits {
        s -= ROLE_PENALTY;
    }
    if (w.top_early > 0.0 || w.top_min > 0.0)
        && let Some(i) = (0..n).find(|&i| roles[i] as usize == Role::Top.index())
    {
        let a = &db.get(picks[i]).attrs;
        s += 3.0 * w.top_early * (a[EARLY] + a[TANK]) / 10.0;
        s -= floor_penalty(w.top_min, a[EARLY] + a[TANK]);
    }
    s
}

#[derive(Clone, Debug, Serialize)]
pub struct Warning {
    pub code: &'static str,
    /// 1 = info, 2 = warning, 3 = critical.
    pub level: u8,
    pub value: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct Gauges {
    pub tank: f32,
    pub cc: f32,
    pub clear: f32,
    pub side: f32,
    pub early: f32,
    pub dmg: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct CompReport {
    pub n: usize,
    pub score: f32,
    pub totals: [f32; 7],
    pub ad_share: f32,
    /// The likeliest roles, also if the table does not know a champion there (`role_conflict`).
    pub roles: Vec<(Role, ChampId)>,
    /// Fill relative to full-team targets, 0..1 (side/early: average 0..5 scaled).
    pub gauges: Gauges,
    pub warnings: Vec<Warning>,
}

pub fn report(db: &ChampionDb, picks: &[ChampId], ctx: &TeamContext, opponent: Option<&OpponentTendency>) -> CompReport {
    let n = picks.len();
    let mut t = [0.0f32; 7];
    for &c in picks {
        for (k, v) in db.get(c).attrs.iter().enumerate() {
            t[k] += v;
        }
    }
    let (assigned, fits) = likely_roles(db, picks);
    let roles: Vec<(Role, ChampId)> = assigned.iter().zip(picks).map(|(&r, &c)| (Role::from_index(r as usize), c)).collect();
    let dmg = t[PHYS] + t[MAGIC];
    let ad_share = if dmg > 0.0 { t[PHYS] / dmg } else { 0.5 };
    let avg = |v: f32| if n == 0 { 0.0 } else { v / n as f32 };
    let gauges = Gauges {
        tank: (t[TANK] / T_TANK).min(1.0),
        cc: (t[CC] / T_CC).min(1.0),
        clear: (t[CLEAR] / T_CLEAR).min(1.0),
        side: avg(t[SIDE]) / 5.0,
        early: avg(t[EARLY]) / 5.0,
        dmg: (dmg / T_DMG).min(1.0),
    };
    let mut warnings = Vec::new();
    if !fits && n > 0 {
        warnings.push(Warning { code: "role_conflict", level: 2, value: 0.0 });
    }
    if n >= 3 {
        let k = n as f32 / 5.0;
        if ad_share >= AD_HEAVY {
            warnings.push(Warning { code: "ad_heavy", level: 2, value: ad_share });
        } else if ad_share <= AP_HEAVY {
            warnings.push(Warning { code: "ap_heavy", level: 2, value: 1.0 - ad_share });
        }
        if t[TANK] < FRONTLINE_FRAC * T_TANK * k {
            warnings.push(Warning { code: "no_frontline", level: 2, value: t[TANK] });
        }
        if t[CC] < CC_FRAC * T_CC * k {
            warnings.push(Warning { code: "low_cc", level: 2, value: t[CC] });
        }
        if t[CLEAR] < CLEAR_FRAC * T_CLEAR * k {
            warnings.push(Warning { code: "low_waveclear", level: 1, value: t[CLEAR] });
        }
    }
    if let (Some(o), true) = (opponent, n >= 2) {
        if o.split_131 >= VS_SPLIT_RATE && avg(t[SIDE]) < VS_SIDE_AVG {
            warnings.push(Warning { code: "vs_split", level: 2, value: o.split_131 });
        }
        if o.early_aggression >= VS_EARLY_RATE && avg(t[EARLY]) < VS_EARLY_AVG {
            warnings.push(Warning { code: "vs_early", level: 2, value: o.early_aggression });
        }
        if o.gank_top >= VS_TOP_GANK
            && let Some((_, top)) = roles.iter().find(|(role, _)| *role == Role::Top) {
                let a = &db.get(*top).attrs;
                if a[EARLY] + a[TANK] < VS_TOP_SUM {
                    warnings.push(Warning { code: "vs_top_ganks", level: 2, value: o.gank_top });
                }
            }
    }
    CompReport { n, score: composition(db, picks, ctx), totals: t, ad_share, roles, gauges, warnings }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(db: &ChampionDb, names: &[&str]) -> Vec<ChampId> {
        names.iter().map(|n| db.lookup(n).unwrap_or_else(|| panic!("{n}"))).collect()
    }

    #[test]
    fn balanced_beats_stacked() {
        let db = ChampionDb::builtin();
        let ctx = TeamContext::default();
        let balanced = ids(&db, &["K'Sante", "Sejuani", "Orianna", "Kai'Sa", "Rakan"]);
        let all_ad = ids(&db, &["Fiora", "Kha'Zix", "Zed", "Draven", "Senna"]);
        let (b, a) = (score(&db, &balanced, &ctx), score(&db, &all_ad, &ctx));
        assert!(b > a + 15.0, "balanced {b} vs all-AD {a}");
        let r = report(&db, &all_ad, &ctx, None);
        let codes: Vec<_> = r.warnings.iter().map(|w| w.code).collect();
        assert!(codes.contains(&"ad_heavy") && codes.contains(&"no_frontline") && codes.contains(&"low_cc"), "{codes:?}");
        assert!(report(&db, &balanced, &ctx, None).warnings.is_empty());
    }

    #[test]
    fn role_conflict_is_penalised_and_reported() {
        let db = ChampionDb::builtin();
        let ctx = TeamContext::default();
        let two_adc = ids(&db, &["Jinx", "Aphelios"]);
        let ok = ids(&db, &["Jinx", "Rell"]);
        assert!(score(&db, &ok, &ctx) > score(&db, &two_adc, &ctx) + 30.0);
        assert_eq!(report(&db, &two_adc, &ctx, None).warnings[0].code, "role_conflict");
    }

    #[test]
    fn tendency_weights_change_preferences() {
        let db = ChampionDb::builtin();
        let (w, adj) = weights_vs(&OpponentTendency { early_aggression: 1.0, split_131: 0.0, split_14: 0.0, gank_top: 0.0 });
        assert!(w.early > 2.0 && adj.iter().any(|a| a.code == "early_weight"));
        let aggressive = TeamContext { weights: w, comfort: vec![], ..Default::default() };
        let neutral = TeamContext::default();
        // Same three champs plus either an early jungler or a late one.
        let base = ids(&db, &["K'Sante", "Orianna", "Kai'Sa", "Rakan"]);
        let mut early = base.clone();
        early.push(db.lookup("Xin Zhao").unwrap());
        let mut late = base.clone();
        late.push(db.lookup("Karthus").unwrap());
        let gap = |ctx: &TeamContext| score(&db, &early, ctx) - score(&db, &late, ctx);
        assert!(gap(&aggressive) > gap(&neutral) + 1.0, "{} vs {}", gap(&aggressive), gap(&neutral));
        assert_eq!(weights_vs(&OpponentTendency::default()).1.len(), 0);
    }

    #[test]
    fn floors_follow_the_warning_thresholds() {
        let db = ChampionDb::builtin();
        let opp = OpponentTendency { early_aggression: 0.0, split_131: 0.6, split_14: 0.0, gank_top: 0.0 };
        let (w, adj) = weights_vs(&opp);
        assert_eq!(w.side_min, VS_SIDE_AVG);
        assert!(adj.iter().any(|a| a.code == "side_floor"));
        let ctx = TeamContext { weights: w, comfort: vec![], ..Default::default() };
        // Same comp except the top laner: a split-push duelist vs a tank.
        let base = ids(&db, &["Sejuani", "Orianna", "Kai'Sa", "Rakan"]);
        let mut duelist = base.clone();
        duelist.insert(0, db.lookup("Fiora").unwrap());
        let mut tank = base.clone();
        tank.insert(0, db.lookup("Ornn").unwrap());
        let warns = |p: &[ChampId]| report(&db, p, &ctx, Some(&opp)).warnings.iter().any(|w| w.code == "vs_split");
        assert!(warns(&tank), "the tank comp sits below the side floor");
        let gap = score(&db, &duelist, &ctx) - score(&db, &tank, &ctx);
        let neutral_gap = score(&db, &duelist, &TeamContext::default()) - score(&db, &tank, &TeamContext::default());
        assert!(gap > neutral_gap + 2.0, "floor should favour the side-laner vs a 1-3-1 team ({gap} vs {neutral_gap})");
    }
}
