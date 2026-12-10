//! Data-driven plan suggestions (no AI): three deliberately different plans derived from the
//! opponent's tendencies and both compositions. Evidence is returned as codes + values so the UI
//! can explain each choice in either language.
//!
//! Against a professional team the plans answer what that team does more or less than the others of its season: the most
//! distinctive traits come first, so different opponents get different plans. Synthetic teams have no league; their planted
//! habits (first-gank lane, invades) are answered directly.
//!
//! Every plan has a gank of its own: in professional games an early gank goes with 260 to 410 gold more at 15:00 (`argus-qa effects`),
//! also for a jungler who waits to counter-gank. What a plan does not need for its answer is then fitted to the two compositions (`tuned`).

use crate::plan::*;
use crate::sim::{Comp, NOTICEABLE, Opponent, Place, SIDE, SimInput, Traits, simulate};
#[cfg(test)]
use crate::sim::near;
use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Evidence {
    pub code: &'static str,
    pub value: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<GankLane>,
    /// `tuned`: what was changed for the compositions; the value is the gain in the model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<Change>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Suggested {
    /// Template id; the UI has a title and a summary for each (`tpl_<id>_title`).
    pub template: &'static str,
    pub plan: Plan,
    pub evidence: Vec<Evidence>,
    /// For plans that answer a trait of a professional team: the probability that the trait is real and not luck of the games seen.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f32>,
}

const LANES: [GankLane; 3] = [GankLane::Top, GankLane::Mid, GankLane::Bot];

/// Their lane that survives a gank worst, if the draft says so: of at least two known lanes, the one clearly below the others. An
/// unknown composition is neutral everywhere, and the first of equal lanes is no weakest lane.
fn weakest_lane(them: &Comp) -> Option<GankLane> {
    let known: Vec<GankLane> = LANES.into_iter().filter(|&l| them.lane_known(l)).collect();
    let low = known.iter().copied().min_by(|a, b| them.lane_survival(*a).total_cmp(&them.lane_survival(*b)))?;
    let clear = known.len() >= 2 && known.iter().all(|&l| l == low || them.lane_survival(l) - them.lane_survival(low) >= 0.1);
    clear.then_some(low)
}

fn ev(code: &'static str, value: f32) -> Evidence {
    Evidence { code, value, lane: None, change: None }
}

fn ev_lane(code: &'static str, value: f32, lane: GankLane) -> Evidence {
    Evidence { lane: Some(lane), ..ev(code, value) }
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

/// A trait gets a plan of its own only if it is real with at least this probability. Chosen on the teams of 2025, checked on those of
/// 2026 (`argus-qa grid`): 72 % of such plans are found again in the other half of the team's games, by chance it would be 30 %.
pub const MIN_CONFIDENCE: f32 = 0.9;
/// With fewer games nothing is called a habit.
pub const MIN_GAMES: usize = 8;

/// Probability that the team really is on this side of the average. `parts` are places with their weights: what is not known
/// about a trait after the games seen is the share `1 - certainty` of the spread between teams.
fn confidence(parts: &[(f32, Place)]) -> f32 {
    let z: f32 = parts.iter().map(|(w, p)| w * p.z).sum();
    let var: f32 = parts.iter().map(|(w, p)| w * w * (1.0 - p.certainty).max(0.02)).sum();
    let x = (z / var.sqrt()).clamp(-4.0, 4.0);
    1.0 / (1.0 + (-(0.07056 * x * x * x + 1.5976 * x)).exp())
}

/// `more:<trait>` with the share of teams that do it less, or `less:<trait>` with the share that do it more.
fn place(more: &'static str, less: &'static str, p: Place) -> Evidence {
    if p.z >= 0.0 { ev(more, p.percentile) } else { ev(less, 1.0 - p.percentile) }
}

fn against_professionals(t: &Traits, opp: &Opponent, us: &Comp, them: &Comp, min_confidence: f32) -> Vec<Suggested> {
    let (late, late_ev) = formation_for(us, them);
    let edge = us.early() - them.early();
    let weak = weakest_lane(them);
    let weakest = weak.unwrap_or(Plan::default().first_gank);
    let weak_ev: Vec<Evidence> = weak.map(|l| ev_lane("weakest_lane", them.lane_survival(l), l)).into_iter().collect();
    let their_top = opp.topside_rate >= 0.5;
    // Clears end on the other half of the map: starting opposite keeps the junglers apart, starting like them leads to the same lane.
    let (away, along) = if their_top { (JungleStart::Botside, JungleStart::Topside) } else { (JungleStart::Topside, JungleStart::Botside) };
    let base = Plan { first_gank: weakest, late_formation: late, ..Plan::default() };
    let jungle = place("more:enemy_jungle", "less:enemy_jungle", t.enemy_jungle);
    let kills = place("more:early_kills", "less:early_kills", t.early_kills);
    let vision = place("more:objective_vision", "less:objective_vision", t.objective_vision);
    let side = place("more:side_lanes", "less:side_lanes", t.side_lanes);
    let aggression = confidence(&[(0.6, t.enemy_jungle), (0.4, t.early_kills)]);
    let more_vision = confidence(&[(1.0, t.objective_vision)]);
    // Side lanes and formations describe the same habit.
    let splits = confidence(&[(0.5, t.side_lanes), (0.25, t.one_four), (0.25, t.one_three_one), (-0.5, t.grouped)]);
    // Only a start that is more one-sided than that of others can be used.
    let start = confidence(&[(if their_top { 1.0 } else { -1.0 }, t.topside_start)]);
    let splitting = if us.splitter() >= 3.5 { LateFormation::OneThreeOne } else if us.splitter() >= 3.0 { LateFormation::OneFour } else { LateFormation::Grouped };

    let mut plans: Vec<(f32, Suggested)> = vec![
        (aggression, Suggested { template: "match_aggression", plan: Plan { jungle_start: along, jungle_focus: JungleFocus::CounterGank, vision: Level3::High, tempo: if edge > 0.2 { Tempo::Balanced } else { Tempo::Scaling }, ..base }, evidence: vec![jungle.clone(), kills.clone(), ev("early_edge", edge)], confidence: None }),
        (1.0 - aggression, Suggested { template: "press_passive", plan: Plan { jungle_start: away, first_gank: weakest, gank_timing: Timing::Early, jungle_focus: JungleFocus::Gank, objective_focus: ObjectiveFocus::TopSide, tempo: if edge > -0.2 { Tempo::Early } else { Tempo::Balanced }, ..base }, evidence: [vec![jungle, kills], weak_ev.clone()].concat(), confidence: None }),
        (more_vision, Suggested { template: "avoid_vision", plan: Plan { vision: Level3::High, objective_focus: ObjectiveFocus::TopSide, jungle_focus: JungleFocus::Farm, ..base }, evidence: vec![vision.clone(), late_ev.clone()], confidence: None }),
        (1.0 - more_vision, Suggested { template: "own_the_river", plan: Plan { vision: Level3::High, objective_focus: ObjectiveFocus::Dragon, first_gank: weakest, ..base }, evidence: [vec![vision], weak_ev.clone()].concat(), confidence: None }),
        (splits, Suggested { template: "break_split", plan: Plan { late_formation: LateFormation::Grouped, objective_focus: ObjectiveFocus::Dragon, jungle_focus: JungleFocus::Farm, ..base }, evidence: vec![side.clone(), place("more:grouped", "less:grouped", t.grouped), ev("teamfight_edge", us.fight() - them.fight())], confidence: None }),
        (1.0 - splits, Suggested { template: "stretch_group", plan: Plan { first_gank: GankLane::Top, jungle_focus: JungleFocus::Gank, late_formation: splitting, objective_focus: ObjectiveFocus::TopSide, vision: Level3::High, ..base }, evidence: vec![place("more:grouped", "less:grouped", t.grouped), side, ev("our_splitter", us.splitter())], confidence: None }),
        (start, Suggested { template: "path_away", plan: Plan { jungle_start: away, first_gank: if their_top { GankLane::Top } else { GankLane::Bot }, jungle_focus: JungleFocus::Gank, ..base }, evidence: vec![place("more:topside_start", "less:topside_start", t.topside_start), ev("their_topside_rate", opp.topside_rate)], confidence: None }),
    ];
    plans.retain(|p| p.0 >= min_confidence && opp.enough_games);
    plans.sort_by(|a, b| b.0.total_cmp(&a.0));
    plans.truncate(2);
    let mut out: Vec<Suggested> = plans.into_iter().map(|(c, p)| Suggested { confidence: Some(c), ..p }).collect();
    // The rest comes from the two compositions.
    let mut rest = vec![Suggested { template: "standard_control", plan: base, evidence: vec![late_ev.clone()], confidence: None }, Suggested { template: "vision_control", plan: Plan { vision: Level3::High, jungle_focus: JungleFocus::Farm, tempo: if edge < -0.2 { Tempo::Scaling } else { Tempo::Balanced }, ..base }, evidence: vec![ev("early_edge", edge), late_ev], confidence: None }];
    let early = Suggested { template: "early_tempo", plan: Plan { jungle_start: away, first_gank: weakest, gank_timing: Timing::Early, jungle_focus: JungleFocus::Gank, objective_focus: ObjectiveFocus::Dragon, tempo: Tempo::Early, ..base }, evidence: [vec![ev("early_edge", edge)], weak_ev].concat(), confidence: None };
    rest.insert(if edge > 0.2 { 0 } else { rest.len() }, early);
    if edge < -0.2 {
        rest.swap(0, 1);
    }
    out.extend(rest);
    out.truncate(3);
    out
}

pub fn suggest(opp: &Opponent, us: &Comp, them: &Comp) -> Vec<Suggested> {
    suggest_from(opp, us, them, MIN_CONFIDENCE)
}

/// `suggest` with another threshold for professional teams (for checks: 0.5 shows where a team leans at all).
pub fn suggest_from(opp: &Opponent, us: &Comp, them: &Comp, min_confidence: f32) -> Vec<Suggested> {
    if let Some(t) = &opp.traits {
        return against_professionals(t, opp, us, them, min_confidence);
    }
    let mut out = Vec::new();
    let (late, late_ev) = formation_for(us, them);
    let early_edge = us.early() - them.early();
    let weak = weakest_lane(them);
    let weakest = weak.unwrap_or(Plan::default().first_gank);
    let base = Plan { level1: if opp.invade_rate >= 0.35 { Level1::Defend } else { Level1::Standard }, first_gank: weakest, late_formation: late, ..Plan::default() };

    // 1) Punish their first gank: clear towards that side, counter-gank, and gank there ourselves if they do not come.
    let (main_i, &main_share) = opp.gank_share.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
    // A lane they gank as often as another is no habit to answer.
    let alone = opp.gank_share.iter().enumerate().all(|(i, &x)| i == main_i || x < main_share);
    if opp.enough_games && opp.ganks_reliable && main_share >= 0.5 && alone {
        let lane = LANES[main_i];
        let start = match lane {
            GankLane::Top => JungleStart::Botside,
            GankLane::Bot => JungleStart::Topside,
            _ => if opp.topside_rate >= 0.5 { JungleStart::Topside } else { JungleStart::Botside }, // mid: along with them
        };
        out.push(Suggested {
            template: "punish_gank",
            plan: Plan { jungle_start: start, first_gank: lane, jungle_focus: JungleFocus::CounterGank, ..base },
            evidence: vec![
                ev_lane("gank_share", main_share, lane),
                ev("mean_first_gank_s", opp.mean_first_gank_s),
                ev("invade_rate", opp.invade_rate),
                late_ev.clone(),
            ],
            confidence: None,
        });
    } else {
        out.push(Suggested {
            template: "standard_control",
            plan: base,
            evidence: vec![ev("ganks_unclear", main_share), ev("invade_rate", opp.invade_rate), late_ev.clone()],
            confidence: None,
        });
    }

    // 2) Other habits that are strong enough to answer (there is no league to compare with).
    let splits = opp.formation[0] + opp.formation[1];
    if opp.enough_games && splits >= 0.7 {
        out.push(Suggested {
            template: "break_split",
            plan: Plan { late_formation: LateFormation::Grouped, objective_focus: ObjectiveFocus::Dragon, ..base },
            evidence: vec![ev("their_split_share", splits), ev("teamfight_edge", us.fight() - them.fight())],
            confidence: None,
        });
    }
    if opp.enough_games && opp.dragon_wards_per_window >= 6.0 {
        out.push(Suggested {
            template: "avoid_vision",
            plan: Plan { vision: Level3::High, objective_focus: ObjectiveFocus::TopSide, ..base },
            evidence: vec![ev("their_dragon_wards", opp.dragon_wards_per_window), late_ev.clone()],
            confidence: None,
        });
    }

    // 3) Out-tempo them early: hit their weakest laner first, invade if we are stronger.
    let invade = early_edge > 0.2 && opp.invade_rate < 0.5;
    // Path away from their usual start so our gank meets no jungler.
    let their_start_top = opp.topside_rate >= 0.5;
    out.push(Suggested {
        template: "early_tempo",
        plan: Plan {
            jungle_start: if their_start_top { JungleStart::Botside } else { JungleStart::Topside },
            level1: if invade { Level1::Invade } else { base.level1 },
            gank_timing: Timing::Early,
            jungle_focus: JungleFocus::Gank,
            objective_focus: ObjectiveFocus::Dragon,
            late_formation: if us.fight() >= them.fight() { LateFormation::Grouped } else { LateFormation::OneFour },
            tempo: Tempo::Early,
            ..base
        },
        evidence: [vec![ev("early_edge", early_edge)], weak.map(|l| ev_lane("weakest_lane", them.lane_survival(l), l)).into_iter().collect(), vec![ev("their_topside_rate", opp.topside_rate)]].concat(),
        confidence: None,
    });

    // 4) Vision and scaling.
    out.push(Suggested {
        template: "vision_control",
        plan: Plan {
            jungle_start: if their_start_top { JungleStart::Topside } else { JungleStart::Botside },
            vision: Level3::High,
            objective_focus: ObjectiveFocus::Dragon,
            late_formation: if us.roles[0][SIDE] >= 4.0 { LateFormation::OneThreeOne } else { late },
            // Waiting for the late game pays only for a composition that is better in it.
            tempo: if early_edge < -0.2 { Tempo::Scaling } else { Tempo::Balanced },
            ..base
        },
        evidence: vec![ev("their_dragon_wards", opp.dragon_wards_per_window), ev("early_edge", early_edge), late_ev],
        confidence: None,
    });
    out.truncate(3);
    out
}

/// What a template leaves open. The rest is its answer to the opponent, or rests on assumptions of the model (level 1, tempo, objective
/// side) that must not decide a suggestion.
fn open_fields(template: &str) -> &'static [&'static str] {
    match template {
        "standard_control" => &["late_formation", "vision", "first_gank"],
        "punish_gank" | "early_tempo" | "press_passive" | "path_away" => &["late_formation", "vision"],
        "avoid_vision" | "own_the_river" | "vision_control" | "match_aggression" => &["late_formation", "first_gank"],
        "break_split" => &["vision", "first_gank"],
        _ => &[], // stretch_group: gank top, high vision and the formation are its answer
    }
}

/// `suggest`, with the open parts of every plan fitted to the two compositions: a change is made if the model finds it noticeably better,
/// and it is named in the evidence. Uses luck of its own, so that a later simulation is not the one the plan was chosen on.
pub fn tuned(base: &SimInput) -> Vec<Suggested> {
    let win = |plan: Plan| simulate(&SimInput { plan, runs: 4000, seed: 0x007E_57ED, ..base.clone() }).win_rate;
    let mut out = suggest(&base.opponent, &base.us, &base.them);
    for i in 0..out.len() {
        let open = open_fields(out[i].template);
        let mut now = win(out[i].plan);
        let mut changed: Vec<&str> = Vec::new();
        while changed.len() < open.len() {
            let better = out[i]
                .plan
                .neighbours()
                .into_iter()
                .filter(|(c, p)| open.contains(&c.field) && !changed.contains(&c.field) && p.first_gank != GankLane::None && out.iter().all(|o| o.plan != *p))
                .map(|(c, p)| (win(p), c, p))
                .max_by(|a, b| a.0.total_cmp(&b.0));
            let Some((w, change, plan)) = better.filter(|b| b.0 - now >= NOTICEABLE) else { break };
            if change.field == "late_formation" {
                out[i].evidence.retain(|e| e.code != "teamfight_edge" && e.code != "our_splitter"); // the reason for the other formation
            }
            changed.push(change.field);
            out[i].evidence.push(Evidence { change: Some(change), ..ev("tuned", w - now) });
            out[i].plan = plan;
            now = w;
        }
    }
    // A general plan that is still the default plan is the baseline every plan is compared with: as a suggestion it would only repeat it.
    out.retain(|s| s.plan != Plan::default());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_weakest_lane_without_their_picks() {
        let opp = Opponent { gank_share: [0.3, 0.3, 0.3], ..Opponent::default() };
        for s in suggest(&opp, &Comp::neutral(), &Comp::neutral()) {
            assert!(s.evidence.iter().all(|e| e.code != "weakest_lane"), "{}", s.template);
            assert_eq!(s.plan.first_gank, Plan::default().first_gank, "{}", s.template);
        }
        // Their bot carry is fragile, the others are known and sturdy: bot is the weakest lane.
        let mut them = Comp { roles: [[3.5; 7]; 5], known: [true; 5] };
        them.roles[3] = [1.0; 7];
        let early = suggest(&opp, &Comp::neutral(), &them).into_iter().find(|s| s.template == "early_tempo").unwrap();
        assert_eq!(early.plan.first_gank, GankLane::Bot);
        assert!(early.evidence.iter().any(|e| e.code == "weakest_lane" && e.lane == Some(GankLane::Bot)));
    }

    #[test]
    fn three_distinct_plans_with_evidence() {
        let opp = Opponent { gank_share: [0.69, 0.13, 0.13], invade_rate: 0.5, dragon_wards_per_window: 7.0, topside_rate: 0.2, ..Opponent::default() };
        let s = suggest(&opp, &Comp::neutral(), &Comp::neutral());
        assert_eq!(s.iter().map(|x| x.template).collect::<Vec<_>>(), ["punish_gank", "avoid_vision", "early_tempo"]);
        assert_ne!(s[0].plan, s[1].plan);
        assert_ne!(s[1].plan, s[2].plan);
        let p = &s[0];
        assert_eq!(p.plan.jungle_start, JungleStart::Botside, "their gank goes top, and a clear ends on the other half");
        assert_eq!(p.plan.jungle_focus, JungleFocus::CounterGank);
        assert_eq!(p.plan.level1, Level1::Defend, "they invade half their games");
        assert_eq!(p.evidence[0].lane, Some(GankLane::Top));
        assert_eq!(s[1].plan.objective_focus, ObjectiveFocus::TopSide, "they ward dragon heavily → trade top side");
        assert_eq!(s[2].plan.jungle_start, JungleStart::Topside, "they start botside 80% of games, so path away from them: topside");
        assert!(s.iter().all(|x| !x.evidence.is_empty()));
    }

    #[test]
    fn professional_teams_are_answered_by_what_sets_them_apart() {
        let n = Comp::neutral();
        let names = |t: Traits, us: &Comp| suggest(&Opponent { traits: Some(t), ..Opponent::default() }, us, &n).iter().map(|s| s.template).collect::<Vec<_>>();
        let p = |z: f32| Place { z, percentile: if z > 0.0 { 0.9 } else { 0.1 }, certainty: 0.8 };
        assert_eq!(names(Traits::default(), &n)[0], "standard_control", "an average team gets a standard plan");
        assert_eq!(names(Traits { enemy_jungle: p(1.5), objective_vision: p(0.8), ..Default::default() }, &n)[..2], ["match_aggression", "avoid_vision"]);
        assert_eq!(names(Traits { enemy_jungle: p(-1.5), early_kills: p(-1.0), ..Default::default() }, &n)[0], "press_passive");
        assert_eq!(names(Traits { objective_vision: p(-2.0), ..Default::default() }, &n)[0], "own_the_river");
        assert_eq!(names(Traits { side_lanes: p(1.0), one_four: p(1.0), one_three_one: p(0.3), grouped: p(-0.8), topside_start: p(2.0), ..Default::default() }, &n)[..2], ["path_away", "break_split"]);
        // Splitting against a grouping team needs somebody who can split.
        let group = Traits { grouped: p(1.2), side_lanes: p(-1.2), one_four: p(-0.5), one_three_one: p(-0.5), ..Default::default() };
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
    fn little_evidence_gives_no_plan_of_its_own() {
        let n = Comp::neutral();
        let own = |o: Opponent| suggest(&o, &n, &n).iter().filter(|s| s.confidence.is_some()).count();
        // The same distance from the average: sure after many games, a guess after few.
        let vision = |certainty: f32| Traits { objective_vision: Place { z: 0.9, percentile: 0.82, certainty }, ..Default::default() };
        assert_eq!(own(Opponent { traits: Some(vision(0.8)), ..Opponent::default() }), 1);
        assert_eq!(own(Opponent { traits: Some(vision(0.2)), ..Opponent::default() }), 0);
        assert_eq!(own(Opponent { traits: Some(vision(0.8)), enough_games: false, ..Opponent::default() }), 0);
        // A start that is closer to a coin flip than that of others cannot be used, however unusual that is.
        let start = Traits { topside_start: Place { z: -2.0, percentile: 0.02, certainty: 0.8 }, ..Default::default() };
        assert_eq!(own(Opponent { traits: Some(start), topside_rate: 0.55, ..Opponent::default() }), 0);
        assert_eq!(own(Opponent { traits: Some(start), topside_rate: 0.2, ..Opponent::default() }), 1);
        // Teams without a league: habits need games, too.
        let planted = Opponent { gank_share: [0.9, 0.0, 0.0], dragon_wards_per_window: 8.0, formation: [0.7, 0.1, 0.2], ..Opponent::default() };
        let names = |o: &Opponent| suggest(o, &n, &n).iter().map(|s| s.template).collect::<Vec<_>>();
        assert_eq!(names(&planted), ["punish_gank", "break_split", "avoid_vision"]);
        assert_eq!(names(&Opponent { enough_games: false, ..planted }), ["standard_control", "early_tempo", "vision_control"]);
    }

    #[test]
    fn unclear_ganks_fall_back_to_standard_control() {
        let opp = Opponent { gank_share: [0.3, 0.3, 0.3], ..Opponent::default() };
        assert_eq!(suggest(&opp, &Comp::neutral(), &Comp::neutral())[0].template, "standard_control");
        let even = Opponent { gank_share: [0.5, 0.5, 0.0], ..Opponent::default() };
        assert_eq!(suggest(&even, &Comp::neutral(), &Comp::neutral())[0].template, "standard_control", "top as often as mid");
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

    #[test]
    fn plans_and_model_agree_where_a_jungler_is() {
        let n = Comp::neutral();
        let p = |z: f32| Place { z, percentile: 0.95, certainty: 0.9 };
        for their_top in [true, false] {
            let start = if their_top { p(2.0) } else { Place { percentile: 0.05, ..p(-2.0) } };
            let opp = Opponent { topside_rate: if their_top { 0.95 } else { 0.05 }, traits: Some(Traits { topside_start: start, ..Default::default() }), ..Opponent::default() };
            let s = &suggest(&opp, &n, &n)[0];
            assert_eq!(s.template, "path_away");
            let theirs = if their_top { JungleStart::Topside } else { JungleStart::Botside };
            assert!(near(s.plan.jungle_start, s.plan.first_gank) > near(theirs, s.plan.first_gank), "we are there and they are not");
            // Waiting for them works where they go, not where they come from.
            let fight = Opponent { traits: Some(Traits { enemy_jungle: p(2.0), ..Default::default() }), ..opp };
            let m = &suggest(&fight, &n, &n)[0];
            assert_eq!((m.template, m.plan.jungle_start), ("match_aggression", theirs));
        }
        // The plan against a lane habit beats the same plan with the other start.
        for (lane, share) in [(GankLane::Top, [0.8, 0.1, 0.1]), (GankLane::Bot, [0.1, 0.1, 0.8])] {
            let opp = Opponent { gank_share: share, ..Opponent::default() };
            let plan = suggest(&opp, &n, &n)[0].plan;
            assert_eq!(plan.first_gank, lane);
            let run = |jungle_start| simulate(&SimInput { us: n.clone(), them: n.clone(), opponent: opp, plan: Plan { jungle_start, ..plan }, runs: 20_000, seed: 5, blue: None }).contributions[1];
            let (ours, other) = (run(plan.jungle_start), run(if plan.jungle_start == JungleStart::Topside { JungleStart::Botside } else { JungleStart::Topside }));
            assert!(ours > other + 20.0, "{lane:?}: {ours} vs {other}");
        }
    }

    #[test]
    fn no_suggestion_repeats_the_default_plan() {
        // Their mid laner is the easiest to gank and grouping suits us: the general plan is the default plan itself.
        let mut them = Comp::neutral();
        them.roles[2][crate::sim::EARLY] = 1.0;
        let opponent = Opponent { gank_share: [0.34, 0.33, 0.33], enough_games: true, ..Opponent::default() };
        let base = SimInput { us: Comp::neutral(), them: them.clone(), opponent, plan: Plan::default(), runs: 100, seed: 1, blue: None };
        assert!(suggest(&opponent, &base.us, &them).iter().any(|s| s.plan == Plan::default()), "the case this test is about");
        let fitted = tuned(&base);
        assert!(!fitted.is_empty() && fitted.iter().all(|s| s.plan != Plan::default()), "{:?}", fitted.iter().map(|s| s.template).collect::<Vec<_>>());
    }

    #[test]
    fn plans_are_fitted_to_the_compositions_without_losing_their_answer() {
        let mut splitter = Comp::neutral();
        splitter.roles[0][SIDE] = 5.0;
        let opponent = Opponent { gank_share: [0.69, 0.13, 0.13], invade_rate: 0.5, dragon_wards_per_window: 7.0, formation: [0.7, 0.1, 0.2], ..Opponent::default() };
        // Both teams have a split-pusher: compared with each other ours is nothing special, but the model would use it.
        let base = SimInput { us: splitter.clone(), them: splitter, opponent, plan: Plan::default(), runs: 100, seed: 1, blue: None };
        let (plain, fitted) = (suggest(&opponent, &base.us, &base.them), tuned(&base));
        assert_eq!(fitted.iter().map(|s| s.template).collect::<Vec<_>>(), ["punish_gank", "break_split", "avoid_vision"]);
        let mut changes = 0;
        for (a, b) in plain.iter().zip(&fitted) {
            let named: Vec<&Change> = b.evidence.iter().filter_map(|e| e.change.as_ref()).collect();
            changes += named.len();
            assert!(named.iter().all(|c| open_fields(b.template).contains(&c.field)), "{}: {named:?}", b.template);
            let differ = |x: &Plan, y: &Plan| {
                let (x, y) = (serde_json::to_value(x).unwrap(), serde_json::to_value(y).unwrap());
                x.as_object().unwrap().iter().filter(|(k, v)| y[k.as_str()] != **v).count()
            };
            assert_eq!(differ(&a.plan, &b.plan), named.len(), "{}: every change is named", b.template);
        }
        assert!(changes > 0, "nothing was fitted");
        assert_eq!(fitted[1].plan.late_formation, LateFormation::Grouped, "grouping is the answer to a split, whatever the model prefers");
        assert!(fitted.iter().all(|s| s.plan.first_gank != GankLane::None && s.plan.level1 == Level1::Defend));
    }
}
