//! Data-driven plan suggestions (no AI): three deliberately different plans derived from the
//! opponent's tendencies and both compositions. Evidence is returned as codes + values so the UI
//! can explain each choice in either language.
//!
//! Against a professional team the plans answer what that team does more or less than the others of its season: the most
//! distinctive traits come first, so different opponents get different plans. Synthetic teams have no league; their planted
//! habits (first-gank lane, invades) are answered directly.

use crate::plan::*;
use crate::sim::{Comp, Opponent, Place, SIDE, Traits};
use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Evidence {
    pub code: &'static str,
    pub value: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<GankLane>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Suggested {
    /// Template id; the UI has a title and a summary for each (`tpl_<id>_title`).
    pub template: &'static str,
    pub plan: Plan,
    pub evidence: Vec<Evidence>,
}

const LANES: [GankLane; 3] = [GankLane::Top, GankLane::Mid, GankLane::Bot];

fn ev(code: &'static str, value: f32) -> Evidence {
    Evidence { code, value, lane: None }
}

fn formation_for(us: &Comp, them: &Comp) -> (LateFormation, Evidence) {
    let side = us.splitter() - them.splitter();
    let fight = us.fight() - them.fight();
    if us.splitter() >= 3.5 && side > 0.3 {
        (LateFormation::OneThreeOne, ev("our_splitter", us.splitter()))
    } else if fight >= 0.0 {
        (LateFormation::Grouped, ev("teamfight_edge", fight))
    } else {
        (LateFormation::OneFour, ev("teamfight_edge", fight))
    }
}

/// A trait has to stand out by this much (standard deviations between teams) to be worth a plan of its own.
const DISTINCT: f32 = 0.35;

/// `more:<trait>` with the share of teams that do it less, or `less:<trait>` with the share that do it more.
fn place(more: &'static str, less: &'static str, p: Place) -> Evidence {
    if p.z >= 0.0 { ev(more, p.percentile) } else { ev(less, 1.0 - p.percentile) }
}

fn against_professionals(t: &Traits, opp: &Opponent, us: &Comp, them: &Comp) -> Vec<Suggested> {
    let (late, late_ev) = formation_for(us, them);
    let edge = us.early() - them.early();
    let weakest = LANES.into_iter().min_by(|a, b| them.lane_survival(*a).total_cmp(&them.lane_survival(*b))).unwrap_or(GankLane::Mid);
    let weak_ev = Evidence { code: "weakest_lane", value: them.lane_survival(weakest), lane: Some(weakest) };
    let their_top = opp.topside_rate >= 0.5;
    let away = if their_top { JungleStart::Botside } else { JungleStart::Topside };
    let base = Plan { first_gank: weakest, late_formation: late, ..Plan::default() };
    let jungle = place("more:enemy_jungle", "less:enemy_jungle", t.enemy_jungle);
    let kills = place("more:early_kills", "less:early_kills", t.early_kills);
    let vision = place("more:objective_vision", "less:objective_vision", t.objective_vision);
    let side = place("more:side_lanes", "less:side_lanes", t.side_lanes);
    let aggression = 0.6 * t.enemy_jungle.z + 0.4 * t.early_kills.z;
    let (split, split_ev) = [(t.one_three_one, place("more:one_three_one", "less:one_three_one", t.one_three_one)), (t.one_four, place("more:one_four", "less:one_four", t.one_four)), (t.side_lanes, side.clone())]
        .into_iter()
        .max_by(|a, b| a.0.z.total_cmp(&b.0.z))
        .map(|(p, e)| (p.z, e))
        .unwrap_or((0.0, side.clone()));
    let splitting = if us.splitter() >= 3.5 { LateFormation::OneThreeOne } else if us.splitter() >= 3.0 { LateFormation::OneFour } else { LateFormation::Grouped };

    let mut plans: Vec<(f32, Suggested)> = vec![
        (aggression, Suggested { template: "match_aggression", plan: Plan { jungle_start: away, first_gank: GankLane::None, jungle_focus: JungleFocus::CounterGank, vision: Level3::High, tempo: if edge > 0.2 { Tempo::Balanced } else { Tempo::Scaling }, ..base }, evidence: vec![jungle.clone(), kills.clone(), ev("early_edge", edge)] }),
        (-aggression, Suggested { template: "press_passive", plan: Plan { jungle_start: away, first_gank: weakest, gank_timing: Timing::Early, jungle_focus: JungleFocus::Gank, objective_focus: ObjectiveFocus::TopSide, tempo: if edge > -0.2 { Tempo::Early } else { Tempo::Balanced }, ..base }, evidence: vec![jungle, kills, weak_ev.clone()] }),
        (t.objective_vision.z, Suggested { template: "avoid_vision", plan: Plan { vision: Level3::High, objective_focus: ObjectiveFocus::TopSide, jungle_focus: JungleFocus::Farm, ..base }, evidence: vec![vision.clone(), late_ev.clone()] }),
        (-t.objective_vision.z, Suggested { template: "own_the_river", plan: Plan { vision: Level3::High, objective_focus: ObjectiveFocus::Dragon, first_gank: weakest, ..base }, evidence: vec![vision, weak_ev.clone()] }),
        (split, Suggested { template: "break_split", plan: Plan { late_formation: LateFormation::Grouped, objective_focus: ObjectiveFocus::Dragon, jungle_focus: JungleFocus::Farm, ..base }, evidence: vec![split_ev, ev("teamfight_edge", us.fight() - them.fight())] }),
        (t.grouped.z.max(-t.side_lanes.z), Suggested { template: "stretch_group", plan: Plan { late_formation: splitting, objective_focus: ObjectiveFocus::TopSide, vision: Level3::High, ..base }, evidence: vec![place("more:grouped", "less:grouped", t.grouped), side, ev("our_splitter", us.splitter())] }),
        (t.topside_start.z.abs(), Suggested { template: "path_away", plan: Plan { jungle_start: away, first_gank: if their_top { GankLane::Top } else { GankLane::Bot }, jungle_focus: JungleFocus::Gank, ..base }, evidence: vec![place("more:topside_start", "less:topside_start", t.topside_start), ev("their_topside_rate", opp.topside_rate)] }),
    ];
    plans.retain(|p| p.0 >= DISTINCT);
    plans.sort_by(|a, b| b.0.total_cmp(&a.0));
    plans.truncate(2);
    let mut out: Vec<Suggested> = plans.into_iter().map(|p| p.1).collect();
    // The rest comes from the two compositions.
    let mut rest = vec![Suggested { template: "standard_control", plan: base, evidence: vec![late_ev.clone()] }, Suggested { template: "vision_control", plan: Plan { vision: Level3::High, jungle_focus: JungleFocus::Farm, tempo: if edge < -0.2 { Tempo::Scaling } else { Tempo::Balanced }, ..base }, evidence: vec![ev("early_edge", edge), late_ev] }];
    let early = Suggested { template: "early_tempo", plan: Plan { jungle_start: away, first_gank: weakest, gank_timing: Timing::Early, jungle_focus: JungleFocus::Gank, objective_focus: ObjectiveFocus::Dragon, tempo: Tempo::Early, ..base }, evidence: vec![ev("early_edge", edge), weak_ev] };
    rest.insert(if edge > 0.2 { 0 } else { rest.len() }, early);
    if edge < -0.2 {
        rest.swap(0, 1);
    }
    out.extend(rest);
    out.truncate(3);
    out
}

pub fn suggest(opp: &Opponent, us: &Comp, them: &Comp) -> Vec<Suggested> {
    if let Some(t) = &opp.traits {
        return against_professionals(t, opp, us, them);
    }
    let mut out = Vec::new();
    let (late, late_ev) = formation_for(us, them);
    let early_edge = us.early() - them.early();

    // 1) Punish their first gank: start on that side and counter-gank.
    let (main_i, &main_share) = opp.gank_share.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
    if opp.ganks_reliable && main_share >= 0.35 {
        let lane = LANES[main_i];
        let start = match lane {
            GankLane::Bot => JungleStart::Botside,
            _ => JungleStart::Topside,
        };
        out.push(Suggested {
            template: "punish_gank",
            plan: Plan {
                jungle_start: start,
                level1: if opp.invade_rate >= 0.35 { Level1::Defend } else { Level1::Standard },
                first_gank: GankLane::None,
                gank_timing: Timing::Standard,
                jungle_focus: JungleFocus::CounterGank,
                vision: Level3::Medium,
                objective_focus: ObjectiveFocus::Balanced,
                lane_swap: false,
                late_formation: late,
                tempo: Tempo::Balanced,
            },
            evidence: vec![
                Evidence { code: "gank_share", value: main_share, lane: Some(lane) },
                ev("mean_first_gank_s", opp.mean_first_gank_s),
                ev("invade_rate", opp.invade_rate),
                late_ev.clone(),
            ],
        });
    } else {
        out.push(Suggested {
            template: "standard_control",
            plan: Plan { level1: if opp.invade_rate >= 0.35 { Level1::Defend } else { Level1::Standard }, late_formation: late, ..Plan::default() },
            evidence: vec![ev("ganks_unclear", main_share), ev("invade_rate", opp.invade_rate), late_ev.clone()],
        });
    }

    // 2) Out-tempo them early: hit their weakest laner first, invade if we are stronger.
    let weakest = *LANES.iter().min_by(|a, b| them.lane_survival(**a).total_cmp(&them.lane_survival(**b))).unwrap();
    let invade = early_edge > 0.2 && opp.invade_rate < 0.5;
    // Path away from their usual start so our gank meets no jungler.
    let their_start_top = opp.topside_rate >= 0.5;
    out.push(Suggested {
        template: "early_tempo",
        plan: Plan {
            jungle_start: if their_start_top { JungleStart::Botside } else { JungleStart::Topside },
            level1: if invade { Level1::Invade } else { Level1::Standard },
            first_gank: weakest,
            gank_timing: Timing::Early,
            jungle_focus: JungleFocus::Gank,
            vision: Level3::Medium,
            objective_focus: ObjectiveFocus::Dragon,
            lane_swap: false,
            late_formation: if us.fight() >= them.fight() { LateFormation::Grouped } else { LateFormation::OneFour },
            tempo: Tempo::Early,
        },
        evidence: vec![
            ev("early_edge", early_edge),
            Evidence { code: "weakest_lane", value: them.lane_survival(weakest), lane: Some(weakest) },
            ev("their_topside_rate", opp.topside_rate),
        ],
    });

    // 3) Vision and scaling: contest the side of the map they invest less vision in.
    let they_ward_dragon = opp.dragon_wards_per_window >= 6.0;
    out.push(Suggested {
        template: "vision_control",
        plan: Plan {
            jungle_start: if their_start_top { JungleStart::Topside } else { JungleStart::Botside },
            level1: if opp.invade_rate >= 0.35 { Level1::Defend } else { Level1::Standard },
            first_gank: GankLane::None,
            gank_timing: Timing::Standard,
            jungle_focus: JungleFocus::Farm,
            vision: Level3::High,
            objective_focus: if they_ward_dragon { ObjectiveFocus::TopSide } else { ObjectiveFocus::Dragon },
            lane_swap: false,
            late_formation: if us.roles[0][SIDE] >= 4.0 { LateFormation::OneThreeOne } else { late },
            tempo: Tempo::Scaling,
        },
        evidence: vec![ev("their_dragon_wards", opp.dragon_wards_per_window), ev("early_edge", early_edge), late_ev],
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sim::{SimInput, simulate};

    #[test]
    fn three_distinct_plans_with_evidence() {
        let opp = Opponent { gank_share: [0.69, 0.13, 0.13], invade_rate: 0.5, dragon_wards_per_window: 7.0, topside_rate: 0.2, ..Opponent::default() };
        let s = suggest(&opp, &Comp::neutral(), &Comp::neutral());
        assert_eq!(s.iter().map(|x| x.template).collect::<Vec<_>>(), ["punish_gank", "early_tempo", "vision_control"]);
        assert_ne!(s[0].plan, s[1].plan);
        assert_ne!(s[1].plan, s[2].plan);
        let p = &s[0];
        assert_eq!(p.plan.jungle_start, JungleStart::Topside, "their gank goes top");
        assert_eq!(p.plan.jungle_focus, JungleFocus::CounterGank);
        assert_eq!(p.plan.level1, Level1::Defend, "they invade half their games");
        assert_eq!(p.evidence[0].lane, Some(GankLane::Top));
        assert_eq!(s[2].plan.objective_focus, ObjectiveFocus::TopSide, "they ward dragon heavily → trade top side");
        assert_eq!(s[1].plan.jungle_start, JungleStart::Topside, "they start botside 80% of games, so path away from them: topside");
        assert!(s.iter().all(|x| !x.evidence.is_empty()));
    }

    #[test]
    fn professional_teams_are_answered_by_what_sets_them_apart() {
        let n = Comp::neutral();
        let names = |t: Traits, us: &Comp| suggest(&Opponent { traits: Some(t), ..Opponent::default() }, us, &n).iter().map(|s| s.template).collect::<Vec<_>>();
        let p = |z: f32| Place { z, percentile: if z > 0.0 { 0.9 } else { 0.1 } };
        assert_eq!(names(Traits::default(), &n)[0], "standard_control", "an average team gets a standard plan");
        assert_eq!(names(Traits { enemy_jungle: p(1.5), objective_vision: p(0.8), ..Default::default() }, &n)[..2], ["match_aggression", "avoid_vision"]);
        assert_eq!(names(Traits { enemy_jungle: p(-1.5), early_kills: p(-1.0), ..Default::default() }, &n)[0], "press_passive");
        assert_eq!(names(Traits { objective_vision: p(-2.0), ..Default::default() }, &n)[0], "own_the_river");
        assert_eq!(names(Traits { one_four: p(1.0), topside_start: p(-2.0), ..Default::default() }, &n)[..2], ["path_away", "break_split"]);
        // Splitting against a grouping team needs somebody who can split.
        let group = Traits { grouped: p(1.2), ..Default::default() };
        let late = |us: &Comp| suggest(&Opponent { traits: Some(group), ..Opponent::default() }, us, &n)[0].plan.late_formation;
        let mut splitter = n.clone();
        splitter.roles[0][SIDE] = 5.0;
        assert_eq!((late(&n), late(&splitter)), (LateFormation::Grouped, LateFormation::OneThreeOne));
        for t in [Traits::default(), group] {
            let s = suggest(&Opponent { traits: Some(t), ..Opponent::default() }, &n, &n);
            assert_eq!(s.len(), 3);
            assert!(s.iter().enumerate().all(|(i, a)| !a.evidence.is_empty() && s[..i].iter().all(|b| b.template != a.template)));
        }
        let e = &suggest(&Opponent { traits: Some(Traits { objective_vision: p(-2.0), ..Default::default() }), ..Opponent::default() }, &n, &n)[0].evidence[0];
        assert_eq!((e.code, e.value), ("less:objective_vision", 0.9), "less than 90 % of teams");
    }

    #[test]
    fn unclear_ganks_fall_back_to_standard_control() {
        let opp = Opponent { gank_share: [0.3, 0.3, 0.3], ..Opponent::default() };
        assert_eq!(suggest(&opp, &Comp::neutral(), &Comp::neutral())[0].template, "standard_control");
        let lowres = Opponent { gank_share: [0.9, 0.0, 0.0], ganks_reliable: false, ..Opponent::default() };
        assert_eq!(suggest(&lowres, &Comp::neutral(), &Comp::neutral())[0].template, "standard_control", "60 s data cannot see ganks");
    }

    #[test]
    fn punish_gank_beats_the_baseline_against_a_predictable_ganker() {
        let opp = Opponent { gank_share: [0.85, 0.05, 0.05], topside_rate: 0.5, ..Opponent::default() };
        let s = suggest(&opp, &Comp::neutral(), &Comp::neutral());
        let run = |plan| simulate(&SimInput { us: Comp::neutral(), them: Comp::neutral(), opponent: opp, plan, runs: 4000, seed: 11, blue: None });
        let base = run(Plan::default());
        let punish = run(s[0].plan);
        assert!(punish.their_gank_success.unwrap() < base.their_gank_success.unwrap() - 0.1);
        assert!(punish.contributions[1] > base.contributions[1]);
    }
}
