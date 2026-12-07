//! QA: does the product give the right answer? 1 run = 1 simulated game between
//! two teams with *random* tendencies, analysed and compared with the recorded
//! truth, re-read through the Riot Match-V5 adapter, and drafted by the engine.

use crate::tally::{Book, guarded};
use argus_domain::adapter::{grid_to_timeline, parse_any};
use argus_domain::*;
use argus_sim::riot_export::to_riot_bundle;
use argus_sim::{Rng, TeamStyle, sample_teams, simulate};
use draft_core::eval::{OpponentTendency, TeamContext, report, weights_vs};
use draft_core::search::{SearchConfig, recommend};
use draft_core::{ChampSet, ChampionDb, DraftState};
use macro_core::heatmap::{CELLS, WINDOW_MS, objective_vision};
use macro_core::split::Shape;
use macro_core::{TeamGame, jungle, lanes, split};
use serde::Serialize;

fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

fn normalized(rng: &mut Rng, n: usize) -> Vec<f32> {
    let v: Vec<f32> = (0..n).map(|_| rng.f32() + 0.05).collect();
    let s: f32 = v.iter().sum();
    v.into_iter().map(|x| x / s).collect()
}

pub fn random_style(rng: &mut Rng, name: String) -> TeamStyle {
    let base = sample_teams();
    let g = normalized(rng, 4); // top, mid, bot, no early gank
    let f = normalized(rng, 3);
    let start = 130 + rng.below(100) as u32;
    TeamStyle {
        name: leak(name),
        players: base[rng.below(3)].players,
        pools: std::array::from_fn(|r| base[rng.below(3)].pools[r]),
        topside_start: rng.f32(),
        alt_route: rng.f32(),
        invade: rng.range(0.0, 0.6),
        gank: [g[0], g[1], g[2]],
        gank_window_s: (start, start + 10 + rng.below(60) as u32),
        lane_swap: rng.range(0.0, 0.7),
        adc_mid_after14: rng.f32(),
        formation: [f[0], f[1], f[2]],
        vision: rng.range(1.0, 8.0),
    }
}

#[derive(Serialize, Default, Debug)]
pub struct DraftStats {
    pub games: u64,
    pub engine_score: f64,
    pub random_score: f64,
    pub engine_wins_vs_random: u64,
    pub engine_warnings: u64,
    pub random_warnings: u64,
    pub warning_counts: Vec<(String, u64)>,
    pub link_side_gain: f64,
    pub link_side_cases: u64,
    pub link_early_gain: f64,
    pub link_early_cases: u64,
    pub counter_warn_linked: u64,
    pub counter_warn_unlinked: u64,
    pub counter_cases: u64,
    pub recommend_ms: Vec<f64>,
}

#[derive(Serialize, Default, Debug)]
pub struct QaExtra {
    pub gank_time_error_s: Vec<f64>,
    pub draft: DraftStats,
}

fn shape_index(s: Shape) -> Option<usize> {
    match s {
        Shape::OneThreeOne => Some(0),
        Shape::OneFour => Some(1),
        Shape::Grouped => Some(2),
        Shape::Other => None,
    }
}

pub fn game_run(run: u64, seed: u64, b: &mut Book, riot: &mut Book, extra: &mut QaExtra) {
    let mut rng = Rng::new(seed);
    let blue = random_style(&mut rng, format!("QA{run}-A"));
    let red = random_style(&mut rng, format!("QA{run}-B"));
    let id = format!("QA-{run:04}");
    let g = match guarded(|| simulate(&id, "QA", &blue, &red, seed)) {
        Ok(g) => g,
        Err(p) => {
            b.check("sim: generates", false, || format!("{id}: {p}"));
            return;
        }
    };
    let m = grid_to_timeline(&g.doc).unwrap();
    let raw = serde_json::to_string(&to_riot_bundle(&g.doc, 60_000)).unwrap();
    let rm = parse_any(&raw).unwrap();
    let mut grid = vec![0.0; CELLS];

    for (si, side) in Side::BOTH.into_iter().enumerate() {
        let truth = &g.truth.sides[si];
        let who = || format!("{id} {side:?}");
        let tg = TeamGame { m: &m, side };
        let p = jungle::analyze_game(tg);

        let want_half = if truth.topside_start { Half::Top } else { Half::Bot };
        b.check("jungle: start side", p.start_half == Some(want_half), || format!("{} got {:?} camps {:?}", who(), p.start_half, p.camps));
        let want: Vec<String> = truth.first_camps.iter().map(|c| c.name().to_string()).collect();
        let got: Vec<String> = p.camps.iter().take(3).cloned().collect();
        b.check("jungle: first three camps", got == want, || format!("{} got {got:?} want {want:?} (truth gank {:?}, invaded {})", who(), truth.gank, truth.invaded));
        b.check("jungle: level-1 invade", p.invaded == truth.invaded, || format!("{} got {} want {}", who(), p.invaded, truth.invaded));
        b.check("jungle: first gank lane (or none)", p.first_lane == truth.gank.map(|x| x.0), || format!("{} got {:?}@{:?} want {:?}", who(), p.first_lane, p.first_lane_ms, truth.gank));
        if let (Some((l, arrive)), Some(gl), Some(ms)) = (truth.gank, p.first_lane, p.first_lane_ms)
            && l == gl {
                let err = (ms as f64 - arrive as f64) / 1000.0;
                extra.gank_time_error_s.push(err);
                b.check("jungle: first gank time within 20 s", err.abs() <= 20.0, || format!("{} err {err:.1}s", who()));
            }
        let lr = lanes::analyze(&[tg]);
        b.check("lanes: lane swap", lr.lane_swap_games.is_empty() != truth.lane_swap, || format!("{} top share {:.2} truth {}", who(), lr.adc_early.top, truth.lane_swap));
        b.check("lanes: ADC mid after 14:00", lr.adc_mid_games.is_empty() != truth.adc_mid_after14, || format!("{} mid share {:.2} truth {}", who(), lr.adc_mid_game.mid, truth.adc_mid_after14));
        for mon in Monster::ALL {
            let r = objective_vision(&[tg], Some(mon), WINDOW_MS, &mut grid);
            b.check("vision: objective ward count exact", r.wards as u32 == truth.objective_wards[mon as usize], || format!("{} {mon:?} got {} want {}", who(), r.wards, truth.objective_wards[mon as usize]));
        }
        // Per-game formation. Truth = the planted formation at each snapshot the analyser could
        // classify (a raw segment count over-weights truncated last segments and segments where
        // someone was dead — found by tracing QA-0087). Compared only on clear majorities (>= 30 s).
        let segs = observable_truth(&m, side, &truth.formation_timeline);
        let (ti, &tmax) = segs.iter().enumerate().max_by_key(|x| *x.1).unwrap();
        let second = segs.iter().enumerate().filter(|(i, _)| *i != ti).map(|x| *x.1).max().unwrap_or(0);
        if tmax >= second + 3 {
            let sr = split::analyze(&[tg]);
            let ok = shape_index(sr.dominant) == Some(ti);
            let detail = || format!("{} got {:?} truth snapshots {segs:?} shares {:.2}/{:.2}/{:.2}/{:.2}", who(), sr.dominant, sr.one_three_one, sr.one_four, sr.grouped, sr.other);
            b.check("formation (informational): dominant shape, majority >= 30 s", ok, detail);
        }
        // Players need up to ~30 s to walk into a new formation (traced on QA-0065), so the hard
        // checks compare only "settled" snapshots: those >= 30 s after a segment started.
        let rows = formation_rows(&m, side, &truth.formation_timeline);
        let settled: Vec<&(u32, Option<argus_sim::Formation>, Option<Shape>)> = rows.iter().filter(|r| r.1.is_some() && r.2.is_some()).collect();
        let mut planted = [0u32; 3];
        let mut seen = [0u32; 3];
        for r in &settled {
            let p = r.1.unwrap() as usize;
            planted[p] += 1;
            if let Some(i) = shape_index(r.2.unwrap()) {
                seen[i] += 1;
            }
            b.check("formation (snapshot): settled snapshot classified as planted", shape_index(r.2.unwrap()) == Some(p), || format!("{} t={}s planted {:?} got {:?}", who(), r.0 / 1000, r.1, r.2));
        }
        let (pi, &pmax) = planted.iter().enumerate().max_by_key(|x| *x.1).unwrap();
        let p2 = planted.iter().enumerate().filter(|(i, _)| *i != pi).map(|x| *x.1).max().unwrap_or(0);
        if pmax >= p2 + 3 {
            let si = seen.iter().enumerate().max_by_key(|x| *x.1).map(|x| x.0);
            b.check("formation: dominant shape per game (settled snapshots)", si == Some(pi), || format!("{} planted {planted:?} seen {seen:?}", who()));
        }

        // Same game through the Riot adapter (60 s frames, no ward coordinates).
        let rt = TeamGame { m: &rm, side };
        for mon in Monster::ALL {
            let r = objective_vision(&[rt], Some(mon), WINDOW_MS, &mut grid);
            riot.check("riot: objective ward count exact", r.wards as u32 == truth.objective_wards[mon as usize], || format!("{} {mon:?}", who()));
        }
        let rp = jungle::analyze_game(rt);
        riot.check("riot: low-resolution flag raised", jungle::analyze(&[rt]).low_resolution, who);
        riot.check("riot: start side (informational)", rp.start_half == Some(want_half), who);
        riot.check("riot: level-1 invade (informational)", rp.invaded == truth.invaded, who);
        riot.check("riot: first gank lane (informational)", rp.first_lane == truth.gank.map(|x| x.0), who);
        let rl = lanes::analyze(&[rt]);
        riot.check("riot: lane swap (informational)", rl.lane_swap_games.is_empty() != truth.lane_swap, who);
        riot.check("riot: ADC mid after 14:00 (informational)", rl.adc_mid_games.is_empty() != truth.adc_mid_after14, who);
    }
}

/// Per snapshot: time, planted formation if the segment has settled (>= 30 s old), and the
/// analyser's smoothed shape if it could classify the snapshot.
fn formation_rows(m: &MatchTimeline, side: Side, timeline: &[(u32, argus_sim::Formation)]) -> Vec<(u32, Option<argus_sim::Formation>, Option<Shape>)> {
    let own_base = Zone::base_of(side);
    let mut times = Vec::new();
    let mut raw = Vec::new();
    for t in (split::FROM_MS..=m.duration).step_by(split::STEP_MS as usize) {
        let pts: Vec<Coord> = m.members(side).iter().filter_map(|p| m.position_at(p.id, t)).filter(|&p| zone(p) != own_base).collect();
        let c = split::classify(&pts);
        if let Some(s) = c {
            raw.push(s);
        }
        times.push((t, c.is_some()));
    }
    let sm = split::smooth(&raw);
    let mut k = 0;
    times
        .into_iter()
        .map(|(t, has)| {
            let shape = has.then(|| {
                k += 1;
                sm[k - 1]
            });
            let planted = timeline.iter().rev().find(|s| s.0 <= t).filter(|s| t >= s.0 + 30_000).map(|s| s.1);
            (t, planted, shape)
        })
        .collect()
}

/// Planted formation counted at every snapshot where `split::classify` produced a shape.
fn observable_truth(m: &MatchTimeline, side: Side, timeline: &[(u32, argus_sim::Formation)]) -> [u32; 3] {
    let own_base = Zone::base_of(side);
    let mut out = [0u32; 3];
    for t in (split::FROM_MS..=m.duration).step_by(split::STEP_MS as usize) {
        let pts: Vec<Coord> = m.members(side).iter().filter_map(|p| m.position_at(p.id, t)).filter(|&p| zone(p) != own_base).collect();
        if split::classify(&pts).is_some()
            && let Some(&(_, f)) = timeline.iter().rev().find(|s| s.0 <= t) {
                out[f as usize] += 1;
            }
    }
    out
}

/// Prints per-snapshot formation classification next to the planted segments.
pub fn trace(run: u64, seed: u64, side: Side) {
    let mut rng = Rng::new(seed);
    let blue = random_style(&mut rng, format!("QA{run}-A"));
    let red = random_style(&mut rng, format!("QA{run}-B"));
    let g = simulate(&format!("QA-{run:04}"), "QA", &blue, &red, seed);
    let m = grid_to_timeline(&g.doc).unwrap();
    let truth = &g.truth.sides[side.index()];
    let own_base = Zone::base_of(side);
    println!("duration {}s, truth {:?}", m.duration / 1000, truth.formation_segments);
    let mut raw = Vec::new();
    let mut rows = Vec::new();
    for t in (split::FROM_MS..=m.duration).step_by(split::STEP_MS as usize) {
        let pts: Vec<Coord> = m.members(side).iter().filter_map(|p| m.position_at(p.id, t)).filter(|&p| zone(p) != own_base).collect();
        let planted = truth.formation_timeline.iter().rev().find(|s| s.0 <= t).map(|s| s.1);
        let zones: Vec<String> = m.members(side).iter().map(|p| format!("{:?}", m.position_at(p.id, t).map(zone).unwrap())).collect();
        let c = split::classify(&pts);
        if let Some(s) = c {
            raw.push(s);
        }
        rows.push((t, planted, c, pts.len(), zones));
    }
    let sm = split::smooth(&raw);
    let mut k = 0;
    for (t, planted, c, n, zones) in rows {
        let smoothed = c.map(|_| {
            k += 1;
            sm[k - 1]
        });
        println!("{:>5}s planted {:<12} raw {:<12} smooth {:<12} active {n} {}", t / 1000, format!("{planted:?}"), format!("{c:?}"), format!("{smoothed:?}"), zones.join(","));
    }
}

fn random_tendency(rng: &mut Rng) -> OpponentTendency {
    OpponentTendency { early_aggression: rng.f32(), split_131: rng.f32() * 0.8, split_14: rng.f32() * 0.5, gank_top: rng.f32() }
}

fn auto_draft(db: &ChampionDb, blue: &TeamContext, red: &TeamContext, cfg: SearchConfig, ms: &mut Vec<f64>) -> DraftState {
    let mut st = DraftState::new([ChampSet::EMPTY; 2]);
    while !st.is_complete() {
        let t0 = std::time::Instant::now();
        let r = recommend(db, blue, red, &st, cfg).unwrap();
        ms.push(t0.elapsed().as_secs_f64() * 1e3);
        st.apply_checked(db, r.recs[0].champ).unwrap();
    }
    st
}

fn random_draft(db: &ChampionDb, rng: &mut Rng) -> DraftState {
    let mut st = DraftState::new([ChampSet::EMPTY; 2]);
    while !st.is_complete() {
        let (side, action) = st.current().unwrap();
        let pool: Vec<u8> = match action {
            draft_core::Action::Ban => st.bannable(db.all()).iter().collect(),
            draft_core::Action::Pick => st.pickable(side, db.all()).iter().collect(),
        };
        loop {
            let c = pool[rng.below(pool.len())];
            if st.apply_checked(db, c).is_ok() {
                break;
            }
        }
    }
    st
}

pub fn draft_run(run: u64, seed: u64, db: &ChampionDb, b: &mut Book, stats: &mut DraftStats) {
    let mut rng = Rng::new(seed ^ 0xD4AF7);
    let opp = random_tendency(&mut rng);
    let our_t = random_tendency(&mut rng);
    let (w_link, _) = weights_vs(&opp);
    let comfort = |rng: &mut Rng| (0..db.len()).map(|_| if rng.chance(0.06) { 1.0 } else { 0.0 }).collect::<Vec<f32>>();
    let us = TeamContext { weights: w_link, comfort: comfort(&mut rng), ..Default::default() };
    let them = TeamContext { weights: weights_vs(&our_t).0, comfort: comfort(&mut rng), ..Default::default() };
    let cfg = SearchConfig { depth: 3, beam: 5, root_width: 6 };
    let engine = auto_draft(db, &us, &them, cfg, &mut stats.recommend_ms);
    let random = random_draft(db, &mut rng);
    let id = format!("QA-{run:04}");

    for (label, st) in [("engine", &engine), ("random", &random)] {
        for side in Side::BOTH {
            let ok = report(db, st.picks(side), &us, None).roles.is_some();
            b.check(if label == "engine" { "draft: engine comps cover five roles" } else { "draft: random baseline comps cover five roles" }, ok, || format!("{id} {side:?}"));
        }
    }
    let ours = report(db, engine.picks(Side::Blue), &us, Some(&opp));
    let rand = report(db, random.picks(Side::Blue), &us, Some(&opp));
    stats.games += 1;
    stats.engine_score += ours.score as f64;
    stats.random_score += rand.score as f64;
    stats.engine_wins_vs_random += (ours.score > rand.score) as u64;
    stats.engine_warnings += ours.warnings.len() as u64;
    stats.random_warnings += rand.warnings.len() as u64;
    for w in &ours.warnings {
        match stats.warning_counts.iter_mut().find(|x| x.0 == w.code) {
            Some(x) => x.1 += 1,
            None => stats.warning_counts.push((w.code.to_string(), 1)),
        }
    }
    b.check("draft: engine comp has no critical warning", ours.warnings.iter().all(|w| w.level < 3), || id.to_string());
    b.check("draft: engine comp has no frontline/CC/damage-mix warning", !ours.warnings.iter().any(|w| matches!(w.code, "ad_heavy" | "ap_heavy" | "no_frontline" | "low_cc")), || {
        format!("{id} {:?} picks {:?}", ours.warnings.iter().map(|w| w.code).collect::<Vec<_>>(), engine.picks(Side::Blue).iter().map(|&c| db.get(c).name.clone()).collect::<Vec<_>>())
    });
    b.check("draft: engine beats a random legal draft", ours.score > rand.score, || format!("{id} {:.1} vs {:.1}", ours.score, rand.score));

    // Closed loop: same draft without the macro link.
    if opp.split_131 > 0.5 || opp.early_aggression > 0.6 || opp.gank_top > 0.5 {
        let plain = TeamContext { weights: Default::default(), comfort: us.comfort.clone(), ..Default::default() };
        let mut scratch = Vec::new();
        let unlinked = auto_draft(db, &plain, &them, cfg, &mut scratch);
        let counter = |st: &DraftState| report(db, st.picks(Side::Blue), &us, Some(&opp)).warnings.iter().filter(|w| w.code.starts_with("vs_")).count() as u64;
        let (cl, cu) = (counter(&engine), counter(&unlinked));
        stats.counter_cases += 1;
        stats.counter_warn_linked += cl;
        stats.counter_warn_unlinked += cu;
        let names = |st: &DraftState| st.picks(Side::Blue).iter().map(|&c| db.get(c).name.clone()).collect::<Vec<_>>().join("/");
        let codes = |st: &DraftState| report(db, st.picks(Side::Blue), &us, Some(&opp)).warnings.iter().map(|w| w.code).collect::<Vec<_>>();
        b.check("closed loop: linked draft has no more counter-warnings than unlinked", cl <= cu, || {
            format!("{id} opp {opp:?} linked {} {:?} vs unlinked {} {:?}", names(&engine), codes(&engine), names(&unlinked), codes(&unlinked))
        });
        let avg = |st: &DraftState, k: usize| st.picks(Side::Blue).iter().map(|&c| db.get(c).attrs[k]).sum::<f32>() / 5.0;
        if opp.split_131 > 0.5 {
            stats.link_side_cases += 1;
            stats.link_side_gain += (avg(&engine, 5) - avg(&unlinked, 5)) as f64;
            b.check("closed loop (informational): vs 1-3-1 teams, linked draft has >= side-lane strength", avg(&engine, 5) >= avg(&unlinked, 5) - 0.2, || format!("{id} {:.2} vs {:.2}", avg(&engine, 5), avg(&unlinked, 5)));
        }
        if opp.early_aggression > 0.6 {
            stats.link_early_cases += 1;
            stats.link_early_gain += (avg(&engine, 6) - avg(&unlinked, 6)) as f64;
            b.check("closed loop (informational): vs aggressive teams, linked draft has >= early strength", avg(&engine, 6) >= avg(&unlinked, 6) - 0.2, || format!("{id} {:.2} vs {:.2}", avg(&engine, 6), avg(&unlinked, 6)));
        }
    }
}
