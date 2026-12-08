//! MacroCore against the simulator's recorded ground truth, game by game.

use argus_domain::adapter::{grid_to_timeline, parse_any};
use argus_domain::{Half, MatchTimeline, Monster};
use argus_sim::riot_export::to_riot_bundle;
use argus_sim::{GameTruth, SideTruth, sample_league};
use macro_core::heatmap::{CELLS, WINDOW_MS, objective_vision};
use macro_core::split::Shape;
use macro_core::{jungle, lanes, team_games, team_profile, teams};

const TEAMS: [&str; 3] = ["Team Azure", "Red Lynx", "Stormbreak"];

fn league() -> (Vec<MatchTimeline>, Vec<GameTruth>) {
    let games = sample_league(8, 2026);
    let matches = games.iter().map(|g| grid_to_timeline(&g.doc).unwrap()).collect();
    (matches, games.into_iter().map(|g| g.truth).collect())
}

fn truth_for<'a>(truths: &'a [GameTruth], match_id: &str, team: &str) -> &'a SideTruth {
    let g = truths.iter().find(|t| match_id.starts_with(&t.game_id)).expect("truth");
    g.sides.iter().find(|s| s.team == team).expect("side")
}

#[test]
fn dataset_shape() {
    let (matches, _) = league();
    assert_eq!(matches.len(), 24);
    let t = teams(&matches);
    assert_eq!(t.len(), 3);
    assert!(t.iter().all(|t| t.games == 16), "{t:?}");
}

#[test]
fn jungle_pathing_matches_truth_game_by_game() {
    let (matches, truths) = league();
    let mut checked = 0;
    let mut errors = Vec::new();
    for team in TEAMS {
        for g in team_games(&matches, team) {
            let p = jungle::analyze_game(g);
            let t = truth_for(&truths, &g.m.match_id, team);
            let want_half = if t.topside_start { Half::Top } else { Half::Bot };
            if p.start_half != Some(want_half) {
                errors.push(format!("{} {team}: start {:?} want {want_half:?} (camps {:?})", g.m.match_id, p.start_half, p.camps));
            }
            let want_camps: Vec<String> = t.first_camps.iter().map(|c| c.name().to_string()).collect();
            if p.camps.iter().take(3).cloned().collect::<Vec<_>>() != want_camps {
                errors.push(format!("{} {team}: camps {:?} want {want_camps:?}", g.m.match_id, p.camps));
            }
            if p.invaded != t.invaded {
                errors.push(format!("{} {team}: invaded {} want {}", g.m.match_id, p.invaded, t.invaded));
            }
            match (t.gank, p.first_lane, p.first_lane_ms) {
                (None, None, None) => {}
                (Some((lane, arrive)), Some(l), Some(ms)) if l == lane && ms + 20_000 >= arrive && ms <= arrive + 5_000 => {}
                (want, got, ms) => errors.push(format!("{} {team}: gank {got:?}@{ms:?} want {want:?}", g.m.match_id)),
            }
            checked += 1;
        }
    }
    assert_eq!(checked, 48);
    assert!(errors.is_empty(), "{} mismatches:\n{}", errors.len(), errors.join("\n"));
}

#[test]
fn lane_swap_and_mid_shift_match_truth() {
    let (matches, truths) = league();
    let mut errors = Vec::new();
    for team in TEAMS {
        for g in team_games(&matches, team) {
            let t = truth_for(&truths, &g.m.match_id, team);
            let r = lanes::analyze(&[g]);
            if r.lane_swap_games.is_empty() == t.lane_swap {
                errors.push(format!("{} {team}: lane swap detected={} truth={}", g.m.match_id, !r.lane_swap_games.is_empty(), t.lane_swap));
            }
            if r.adc_mid_games.is_empty() == t.adc_mid_after14 {
                errors.push(format!("{} {team}: adc mid detected={} truth={} share={:.2}", g.m.match_id, !r.adc_mid_games.is_empty(), t.adc_mid_after14, r.adc_mid_game.mid));
            }
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

#[test]
fn objective_ward_counts_match_truth_exactly() {
    let (matches, truths) = league();
    let mut grid = vec![0.0; CELLS];
    let mut total = 0;
    for team in TEAMS {
        let games = team_games(&matches, team);
        for monster in Monster::ALL {
            let r = objective_vision(&games, Some(monster), WINDOW_MS, &mut grid);
            for gv in &r.per_game {
                let t = truth_for(&truths, &gv.match_id, team);
                assert_eq!(gv.wards as u32, t.objective_wards[monster as usize], "{} {team} {monster:?}", gv.match_id);
                total += gv.wards;
            }
            let sum: f32 = grid.iter().sum();
            if r.windows > 0 {
                assert!((sum - r.wards_per_window).abs() < 1e-3, "grid sums to wards per window");
            }
        }
    }
    assert!(total > 300, "{total}");
}

#[test]
fn formations_recover_planted_style() {
    let (matches, truths) = league();
    let expect = [("Red Lynx", Shape::OneThreeOne), ("Stormbreak", Shape::OneFour)];
    for (team, shape) in expect {
        // The planted style must actually dominate this team's truth...
        let mut segs = [0u32; 3];
        for t in truths.iter().flat_map(|g| g.sides.iter()).filter(|s| s.team == team) {
            for i in 0..3 {
                segs[i] += t.formation_segments[i];
            }
        }
        let truth_dominant = (0..3).max_by_key(|&i| segs[i]).unwrap();
        assert_eq!(truth_dominant, shape as usize, "{team} truth {segs:?}");
        // ...and the analysis must find it.
        let p = team_profile(&matches, team).unwrap();
        assert_eq!(p.split.dominant, shape, "{team}: {:?}", p.split);
        assert!(p.split.snapshots > 500);
    }
}

#[test]
fn tendencies_separate_the_teams() {
    let (matches, _) = league();
    let lynx = team_profile(&matches, "Red Lynx").unwrap().tendency;
    let storm = team_profile(&matches, "Stormbreak").unwrap().tendency;
    assert!(lynx.early_aggression > storm.early_aggression + 0.15, "{lynx:?}\n{storm:?}");
    assert!(lynx.gank_share[0] > lynx.gank_share[1] && lynx.gank_share[0] > lynx.gank_share[2], "{lynx:?}");
    assert!(storm.gank_share[2] > storm.gank_share[0], "{storm:?}");
    assert!(lynx.dragon_wards_per_window > storm.dragon_wards_per_window * 1.5);
    assert!(lynx.topside_start_rate < 0.5 && storm.topside_start_rate > 0.5);
    assert_eq!(storm.invade_rate, 0.0);
    assert!(storm.lane_swap_rate > lynx.lane_swap_rate);
}

#[test]
fn riot_v5_downsampled_data_is_flagged_but_counts_survive() {
    let games = sample_league(2, 99);
    let mut riot = Vec::new();
    for g in &games {
        let raw = serde_json::to_string(&to_riot_bundle(&g.doc, 60_000)).unwrap();
        riot.push(parse_any(&raw).unwrap());
    }
    let team = "Red Lynx";
    let tg = team_games(&riot, team);
    let r = jungle::analyze(&tg);
    assert!(r.low_resolution && r.sample_interval_ms == 60_000);
    let td = team_profile(&riot, team).unwrap().tendency;
    assert!(!td.ganks_reliable, "60 s frames cannot see ganks");
    assert!(team_profile(&league().0, team).unwrap().tendency.ganks_reliable);
    // Ward counts come from event times, so they survive the missing coordinates.
    let mut grid = vec![0.0; CELLS];
    let v = objective_vision(&tg, Some(Monster::Dragon), WINDOW_MS, &mut grid);
    assert_eq!(v.estimated_positions, v.wards);
    for gv in &v.per_game {
        let truth = games.iter().find(|g| gv.match_id.starts_with(&g.truth.game_id)).unwrap();
        let s = truth.truth.sides.iter().find(|s| s.team == team).unwrap();
        assert_eq!(gv.wards as u32, s.objective_wards[Monster::Dragon as usize]);
    }
}

#[test]
fn cluster_track_is_a_real_member_game() {
    let (matches, _) = league();
    for team in TEAMS {
        let r = jungle::analyze(&team_games(&matches, team));
        for c in &r.clusters {
            assert!(c.games.contains(&c.medoid_game), "{team} {}", c.signature);
            let g = r.per_game.iter().find(|p| p.match_id == c.medoid_game && p.side == c.side).unwrap();
            assert_eq!(g.track.len(), c.track.len());
            assert!(g.track.iter().zip(&c.track).all(|(a, b)| a == b));
        }
    }
}

#[test]
fn seasons_unknown_starts_and_short_games() {
    let (mut matches, _) = league();
    // Half of the games from each season: both are named, and the figures are compared.
    for (i, m) in matches.iter_mut().enumerate() {
        m.info.patch = if i % 2 == 0 { "15.3" } else { "16.3" }.into();
    }
    let p = team_profile(&matches, "Red Lynx").unwrap();
    assert_eq!(p.league_season.as_deref(), Some("2025/2026"));
    assert!(p.vs_league.len() >= 7 && p.vs_league.iter().all(|x| x.z.is_finite()));
    matches[0].info.patch = String::new();
    assert!(team_profile(&matches, &matches[0].teams[0]).unwrap().league_season.is_none(), "one game of an unknown patch");

    // A game that ended before 14:00 says nothing about the bot laner after it.
    let mut two = vec![matches[0].clone(), matches[0].clone()];
    two[1].match_id = "short".into();
    two[1].duration = 700_000;
    let s = team_profile(&two, &two[0].teams[0]).unwrap().lanes.adc_mid_game;
    let sum = s.top + s.mid + s.bot + s.jungle + s.river + s.base;
    assert!((sum - 1.0).abs() < 0.01, "{sum}");

    // Nobody saw the start: that is not "always botside".
    let doc = &sample_league(1, 5)[0].doc;
    let mut bundle = serde_json::to_value(to_riot_bundle(doc, 60_000)).unwrap();
    for f in bundle["timeline"]["info"]["frames"].as_array_mut().unwrap() {
        if f["timestamp"].as_u64().unwrap() <= 120_000 {
            for k in 1..=10 {
                f["participantFrames"][k.to_string()]["position"] = serde_json::json!({"x": 7450, "y": 7450});
            }
        }
    }
    let m = parse_any(&bundle.to_string()).unwrap();
    let p = team_profile(std::slice::from_ref(&m), &m.teams[0]).unwrap();
    assert_eq!((p.jungle.topside + p.jungle.botside, p.tendency.topside_start_rate), (0, 0.5));
}
