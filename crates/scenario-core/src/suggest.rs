//! Data-driven plan suggestions (no AI): three deliberately different plans derived from the
//! opponent's tendencies and both compositions. Evidence is returned as codes + values so the UI
//! can explain each choice in either language.

use crate::plan::*;
use crate::sim::{Comp, Opponent, SIDE};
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
    /// Template id: `punish_gank`, `early_tempo`, `vision_control` (or `standard_control`).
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

pub fn suggest(opp: &Opponent, us: &Comp, them: &Comp) -> Vec<Suggested> {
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
