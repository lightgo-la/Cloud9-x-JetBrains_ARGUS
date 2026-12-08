//! QC, part 4: what coaches save, simulate and load. Every run damages or randomises one of each:
//! a saved series, a request to the simulator, an opponent for the suggestions, draft statistics, a GRID feed, search settings.

use crate::qc::{mutate, random_ctx};
use crate::tally::{Book, guarded};
use argus_domain::Side;
use argus_domain::adapter::grid_to_timeline;
use argus_grid::{convert, feed::read_series, roles::Votes};
use argus_sim::Rng;
use argus_wasm::engine::Engine;
use draft_core::meta::MetaBuilder;
use draft_core::search::{MAX_NODES, SearchConfig, recommend};
use draft_core::series::SavedSeries;
use draft_core::{Action, ChampionDb, FearlessMode, Series};
use macro_core::team_profile;
use scenario_core::suggest::{MIN_CONFIDENCE, suggest, tuned};
use scenario_core::plan::GankLane;
use scenario_core::{Comp, NOTICEABLE, Opponent, Place, Plan, SimInput, SimResult, Traits, simulate};
use serde_json::{Value, json};

#[path = "../../argus-grid/tests/writer/mod.rs"]
mod writer;

/// Prepared once: they are damaged in every run.
pub struct Parts {
    feed: Vec<String>,
    meta: Value,
}

impl Parts {
    pub fn new() -> Parts {
        let db = ChampionDb::builtin();
        let mut m = MetaBuilder::default();
        for g in 0..40usize {
            let name = |k: usize| db.champions()[(g * 7 + k * 11) % db.len()].name.as_str();
            m.add(if g < 20 { "16.1" } else { "16.2" }, (0..10).map(|k| (name(k), k % 5)), (10..20).map(name));
        }
        // Thinned: every run reads the whole feed.
        let feed: Vec<String> = writer::series().1.lines().map(str::to_string).collect();
        let n = feed.len();
        let feed = feed.into_iter().enumerate().filter(|(i, l)| i % 25 == 0 || *i < 5 || *i > n - 5 || !l.contains("player-used-ability")).map(|x| x.1).collect();
        Parts { feed, meta: serde_json::to_value(m.build()).unwrap() }
    }
}

fn finite(v: &Value) -> bool {
    match v {
        Value::Array(a) => a.iter().all(finite),
        Value::Object(m) => m.values().all(finite),
        _ => true,
    }
}

pub fn run(i: u64, rng: &mut Rng, parts: &Parts, db: &ChampionDb, b: &mut Book) {
    for (name, f) in [("saves", saves as fn(u64, &mut Rng, &Parts, &ChampionDb, &mut Book)), ("simulator", simulator), ("suggestions", suggestions), ("statistics", statistics), ("feeds", feeds), ("search", search)] {
        if let Err(p) = guarded(|| f(i, rng, parts, db, b)) {
            b.check(&format!("{name}: no panic"), false, || format!("run {i}: {p}"));
        }
    }
}

fn random_series(rng: &mut Rng, db: &ChampionDb) -> Series {
    let mode = [FearlessMode::Hard, FearlessMode::Soft, FearlessMode::Off][rng.below(3)];
    let side = |rng: &mut Rng| if rng.chance(0.5) { Side::Blue } else { Side::Red };
    let mut s = Series::new(mode, [1, 3, 5][rng.below(3)], side(rng), side(rng));
    for _ in 0..rng.below(130) {
        if s.draft.is_complete() && s.finish_game(side(rng), side(rng)).is_err() {
            break;
        }
        if rng.chance(0.06) {
            s.undo();
        } else if !(rng.chance(0.1) && s.skip_ban().is_ok()) {
            for _ in 0..40 {
                if s.apply(db, rng.below(db.len()) as u8).is_ok() {
                    break;
                }
            }
        }
    }
    s
}

/// Well-formed but wrong: other champions, another mode, games in another order.
fn edit_save(v: &mut Value, rng: &mut Rng, db: &ChampionDb) {
    let games = v["games"].as_array().map_or(0, Vec::len);
    let moves = v["moves"].as_array().map_or(0, Vec::len);
    for _ in 0..1 + rng.below(2) {
        let any = json!(db.champions()[rng.below(db.len())].name);
        let list = ["us_picks", "them_picks", "us_bans", "them_bans"];
        match rng.below(6) {
            0 => v["mode"] = json!(["hard", "soft", "off"][rng.below(3)]),
            1 => v["best_of"] = json!([0, 1, 2, 3, 5, 7, 255][rng.below(7)]),
            2 if moves > 0 => {
                let (a, c) = (rng.below(moves), rng.below(moves));
                v["moves"][a] = if rng.chance(0.5) { any } else { v["moves"][c].clone() };
            }
            3 if games > 1 => {
                let (a, c) = (rng.below(games), rng.below(games));
                v["games"][a] = v["games"][c].clone();
            }
            _ if games > 0 => {
                let g = rng.below(games);
                let from = &v["games"][rng.below(games)][list[rng.below(4)]];
                let other = from.as_array().filter(|x| !x.is_empty()).map(|x| x[rng.below(x.len())].clone());
                if let Some(l) = v["games"][g][list[rng.below(4)]].as_array_mut().filter(|l| !l.is_empty()) {
                    let k = rng.below(l.len());
                    l[k] = other.filter(|_| rng.chance(0.6)).unwrap_or(any);
                }
            }
            _ => {}
        }
    }
}

fn saves(i: u64, rng: &mut Rng, _: &Parts, db: &ChampionDb, b: &mut Book) {
    let s = random_series(rng, db);
    let saved = s.save(db);
    let text = serde_json::to_string(&saved).unwrap();
    let back = serde_json::from_str::<SavedSeries>(&text).map_err(|e| e.to_string()).and_then(|x| Series::restore(db, &x));
    b.check("saves: a restored series is the same", back.as_ref().is_ok_and(|r| r.save(db) == saved && r.draft.seq == s.draft.seq && r.draft.locked == s.draft.locked && r.locks() == s.locks()), || format!("run {i}: {:?} {text}", back.as_ref().err()));
    if let Ok(mut r) = back {
        let mut o = s.clone();
        b.check("saves: undo works after restoring", r.undo() == o.undo() && r.save(db) == o.save(db), || format!("run {i}"));
    }
    // A damaged file is refused or gives a possible series; either way the engine goes on.
    let mut v = serde_json::to_value(&saved).unwrap();
    if rng.chance(0.3) {
        for _ in 0..1 + rng.below(3) {
            mutate(&mut v, rng, 0);
        }
    } else {
        edit_save(&mut v, rng, db);
    }
    let mut e = Engine::new();
    let before = e.series_save_json();
    match e.series_restore(&v.to_string()) {
        Err(_) => b.check("saves: a refused file changes nothing", e.series_save_json() == before, || format!("run {i}: {v}")),
        Ok(_) => {
            let d: Value = serde_json::from_str(&e.draft_state_json()).unwrap();
            let again: SavedSeries = serde_json::from_str(&e.series_save_json()).unwrap();
            let fine = Series::restore(db, &again).is_ok_and(|r| r.save(db) == again) && again.games.len() < again.best_of as usize;
            b.check("saves: an accepted damaged file is a possible series", fine, || format!("run {i}: {v}"));
            // The locks of Fearless hold between the finished games, too.
            let mut seen = [Vec::<String>::new(), Vec::new()];
            let legal = again.games.iter().all(|g| {
                let clash = |p: &[String], mine: usize| p.iter().any(|c| match again.mode {
                    FearlessMode::Off => false,
                    FearlessMode::Soft => seen[mine].contains(c),
                    FearlessMode::Hard => seen[0].contains(c) || seen[1].contains(c),
                });
                let ok = !clash(&g.us_picks, 0) && !clash(&g.them_picks, 1) && !g.us_bans.iter().chain(&g.them_bans).any(|x| g.us_picks.contains(x) || g.them_picks.contains(x));
                seen[0].extend(g.us_picks.clone());
                seen[1].extend(g.them_picks.clone());
                ok
            });
            b.check("saves: finished games of an accepted file obey the rules", legal, || format!("run {i}: {v}"));
            if !d["complete"].as_bool().unwrap_or(true) {
                b.check("saves: the engine recommends on", e.recommend_json(2, 3, 4).is_ok(), || format!("run {i}"));
            }
        }
    }
}

fn random_plan(rng: &mut Rng) -> Plan {
    let mut p = Plan::default();
    for _ in 0..rng.below(8) {
        let n = p.neighbours();
        p = n[rng.below(n.len())].1;
    }
    p
}

fn random_comp(rng: &mut Rng) -> Comp {
    let mut c = Comp::neutral();
    for r in 0..5 {
        c.known[r] = rng.chance(0.7);
        if c.known[r] {
            c.roles[r] = std::array::from_fn(|_| (rng.f32() * 6.0).min(5.0).floor());
        }
    }
    c
}

/// Teams as scouting can produce them, including the edges: one game, nothing seen, always the same.
fn random_opponent(rng: &mut Rng) -> Opponent {
    let share = |rng: &mut Rng| if rng.chance(0.2) { [0.0, 1.0][rng.below(2)] } else { rng.f32() };
    let three = |rng: &mut Rng| {
        let v = [share(rng), share(rng), share(rng)];
        let sum = v.iter().sum::<f32>().max(1.0);
        v.map(|x| x / sum)
    };
    let place = |rng: &mut Rng| Place { z: rng.range(-4.0, 4.0), percentile: rng.f32(), certainty: share(rng) };
    Opponent {
        topside_rate: share(rng),
        invade_rate: share(rng),
        gank_share: three(rng),
        mean_first_gank_s: if rng.chance(0.2) { 0.0 } else { rng.range(100.0, 480.0) },
        dragon_wards_per_window: if rng.chance(0.1) { 0.0 } else { rng.range(0.0, 15.0) },
        lane_swap_rate: share(rng),
        formation: three(rng),
        early_aggression: share(rng),
        ganks_reliable: rng.chance(0.8),
        enough_games: rng.chance(0.8),
        traits: rng.chance(0.6).then(|| Traits { topside_start: place(rng), enemy_jungle: place(rng), early_kills: place(rng), objective_vision: place(rng), side_lanes: place(rng), one_three_one: place(rng), one_four: place(rng), grouped: place(rng) }),
    }
}

fn plausible(r: &SimResult) -> Result<(), &'static str> {
    let unit = |v: f32| (0.0..=1.0).contains(&v);
    if !unit(r.win_rate) || !(unit(r.win_ci95.0) && unit(r.win_ci95.1) && r.win_ci95.0 <= r.win_rate + 1e-4 && r.win_rate <= r.win_ci95.1 + 1e-4) {
        return Err("win rate or interval");
    }
    if ![r.first_blood_us, r.first_blood_any, r.first_dragon_us, r.soul_us, r.soul_them, r.early_end].into_iter().chain([r.level1_invade_success, r.their_gank_success, r.our_gank_success].into_iter().flatten()).chain(r.opponent_gank_lanes).all(unit) {
        return Err("a share is not in 0..1");
    }
    if r.first_blood_us > r.first_blood_any + 1e-4 || r.soul_us + r.soul_them > 1.0 + 1e-4 {
        return Err("shares do not add up");
    }
    if r.gold.iter().any(|g| !(g.p10 <= g.p25 && g.p25 <= g.p50 && g.p50 <= g.p75 && g.p75 <= g.p90) || !g.p10.is_finite() || !g.p90.is_finite()) {
        return Err("gold bands");
    }
    if [r.dragons_us, r.dragons_them, r.barons_us, r.barons_them, r.topside_objectives_us].iter().any(|v| !(0.0..20.0).contains(v)) || r.contributions.iter().any(|c| !c.is_finite()) {
        return Err("objectives or contributions");
    }
    Ok(())
}

fn simulator(i: u64, rng: &mut Rng, _: &Parts, _: &ChampionDb, b: &mut Book) {
    let inp = SimInput { us: random_comp(rng), them: random_comp(rng), opponent: random_opponent(rng), plan: random_plan(rng), runs: 60, seed: rng.below(1 << 30) as u64, blue: [None, Some(true), Some(false)][rng.below(3)] };
    let r = simulate(&inp);
    let p = plausible(&r);
    b.check("simulator: results are possible", p.is_ok(), || format!("run {i}: {p:?} {inp:?}"));
    b.check("simulator: the same seed gives the same result", simulate(&inp) == r, || format!("run {i}"));
    if i.is_multiple_of(10) {
        use scenario_core::scene::{Which, show};
        let which = [Which::Typical, Which::Won, Which::Lost, Which::OnlyPlan, Which::OnlyDefault][rng.below(5)];
        let s = show(&inp, which, &[None, None]);
        let ok = s.as_ref().is_none_or(|s| [&s.plan, &s.default].into_iter().all(|r| !r.events.is_empty() && r.events.iter().all(|e| e.gold.is_finite() && (0.0..=2100.0).contains(&e.t)) && r.positions.len() == 10 * (r.seconds as usize / 5 + 1) && r.positions.iter().all(|c| (0.0..=15_000.0).contains(&c.x) && (0.0..=15_000.0).contains(&c.y))));
        b.check("replay: any plan against any opponent can be shown", ok, || format!("run {i}: {which:?} {inp:?}"));
        b.check("replay: there is a typical game", which != Which::Typical || s.is_some(), || format!("run {i}"));
    }
    // Requests from the page, some of them damaged.
    let mut v = json!({"plans": [{"id": "a", "plan": inp.plan}, {"id": "b", "plan": Plan::default()}], "runs": 100, "seed": 7, "sensitivity": false});
    let damaged = rng.chance(0.7);
    if damaged {
        mutate(&mut v, rng, 0);
    }
    if v["runs"].as_u64().is_some_and(|n| n > 2_000) {
        v["runs"] = json!(100); // a valid wish, but ten thousand of them take a while
    }
    let out = Engine::new().simulate_json(&v.to_string());
    b.check("simulator: a proper request is answered", damaged || out.is_ok(), || format!("run {i}: {:?}", out.as_ref().err()));
    if let Ok(o) = out {
        let o: Value = serde_json::from_str(&o).unwrap();
        // NaN and infinity become null in JSON.
        let win = o["results"].as_array().is_some_and(|r| !r.is_empty() && r.iter().all(|x| x["result"]["win_rate"].as_f64().is_some() && x["delta_win"].as_f64().is_some()));
        b.check("simulator: answers have numbers", win && finite(&o), || format!("run {i}: {v}"));
    }
}

fn suggestions(i: u64, rng: &mut Rng, _: &Parts, _: &ChampionDb, b: &mut Book) {
    let (o, us, them) = (random_opponent(rng), random_comp(rng), random_comp(rng));
    let s = suggest(&o, &us, &them);
    let who = || format!("run {i}: {:?} {o:?}", s.iter().map(|x| (x.template, x.confidence)).collect::<Vec<_>>());
    b.check("suggestions: three different templates", s.len() == 3 && (1..3).all(|k| s[..k].iter().all(|x| x.template != s[k].template)), who);
    b.check("suggestions: three different plans", (1..s.len()).all(|k| s[..k].iter().all(|x| x.plan != s[k].plan)), who);
    b.check("suggestions: every plan has finite evidence", s.iter().all(|x| !x.evidence.is_empty() && x.evidence.iter().all(|e| e.value.is_finite())), who);
    b.check("suggestions: confidence only with evidence for it", s.iter().all(|x| x.confidence.is_none_or(|c| (MIN_CONFIDENCE..=1.0).contains(&c) && o.enough_games && o.traits.is_some())), who);
    b.check("suggestions: every plan has a gank of its own", s.iter().all(|x| x.plan.first_gank != GankLane::None), who);
    if i.is_multiple_of(20) {
        // Fitting simulates a lot of games.
        let f = tuned(&SimInput { us: us.clone(), them: them.clone(), opponent: o, plan: Plan::default(), runs: 1, seed: i, blue: None });
        b.check("fitted plans: the same answers, still three different plans", f.len() == 3 && f.iter().zip(&s).all(|(x, y)| x.template == y.template && x.confidence == y.confidence) && (1..3).all(|k| f[..k].iter().all(|x| x.plan != f[k].plan)), who);
        b.check("fitted plans: every change is named, with its gain", f.iter().zip(&s).all(|(x, y)| (x.plan == y.plan) == x.evidence.iter().all(|e| e.change.is_none()) && x.evidence.iter().all(|e| e.value.is_finite() && e.change.is_none() == (e.code != "tuned") && (e.change.is_none() || e.value >= NOTICEABLE))), who);
        b.check("fitted plans: evidence is left", f.iter().all(|x| !x.evidence.is_empty()), who);
    }
    let names: Vec<&str> = s.iter().map(|x| x.template).collect();
    let both = |a, c| names.contains(&a) && names.contains(&c);
    b.check("suggestions: no two that contradict each other", !both("match_aggression", "press_passive") && !both("avoid_vision", "own_the_river") && !both("break_split", "stretch_group"), who);
}

fn statistics(i: u64, rng: &mut Rng, parts: &Parts, _: &ChampionDb, b: &mut Book) {
    let mut v = parts.meta.clone();
    for _ in 0..rng.below(4) {
        mutate(&mut v, rng, 0);
    }
    let mut e = Engine::new();
    if e.load_draft_meta(&v.to_string()).is_ok() {
        let r = e.recommend_json(2, 3, 5).map(|r| serde_json::from_str::<Value>(&r).unwrap());
        let ok = r.as_ref().is_ok_and(|r| r["recs"].as_array().is_some_and(|a| a.len() == 5 && a.iter().all(|x| x["value"].is_number() && x["presence"].as_f64().is_some_and(|p| (0.0..=1.0).contains(&p)))));
        b.check("statistics: whatever is accepted can be drafted with", ok, || format!("run {i}: {r:?}"));
        b.check("statistics: they can be removed again", e.load_draft_meta("").is_ok() && e.champions_json() == Engine::new().champions_json(), || format!("run {i}"));
    } else {
        b.check("statistics: a refused file changes nothing", e.champions_json() == Engine::new().champions_json(), || format!("run {i}"));
    }
}

fn feeds(i: u64, rng: &mut Rng, parts: &Parts, _: &ChampionDb, b: &mut Book) {
    let mut lines = parts.feed.clone();
    for _ in 0..1 + rng.below(5) {
        let k = rng.below(lines.len());
        match rng.below(6) {
            0 => drop(lines.remove(k)),
            1 => lines.insert(rng.below(lines.len() + 1), lines[k].clone()),
            2 => {
                let j = rng.below(lines.len());
                lines.swap(k, j);
            }
            3 => {
                let cut = rng.below(lines[k].len().max(1));
                let at = (0..=cut).rev().find(|&c| lines[k].is_char_boundary(c)).unwrap_or(0);
                lines[k].truncate(at);
            }
            _ => {
                if let Ok(mut v) = serde_json::from_str::<Value>(&lines[k]) {
                    mutate(&mut v, rng, 0);
                    lines[k] = v.to_string();
                }
            }
        }
    }
    let Ok(games) = read_series(lines.join("\n").as_bytes()) else {
        b.check("feeds: damaged feeds are read or refused", true, String::new);
        return;
    };
    b.check("feeds: damaged feeds are read or refused", true, String::new);
    let votes = Votes::count(&games);
    for g in &games {
        let roles = votes.roles(g);
        let doc = convert::to_doc(g, &roles, ["A", "B"], "");
        if let Ok(m) = grid_to_timeline(&doc) {
            let p = team_profile(std::slice::from_ref(&m), "A");
            let unit = |v: f32| (0.0..=1.0 + 1e-4).contains(&v);
            b.check("feeds: what is read can be analysed", p.as_ref().is_none_or(|p| unit(p.tendency.topside_start_rate) && unit(p.tendency.grouped + p.tendency.split_131 + p.tendency.split_14)), || format!("run {i}"));
        }
    }
}

fn search(i: u64, rng: &mut Rng, _: &Parts, db: &ChampionDb, b: &mut Book) {
    // Wide settings take about a tenth of a second: every fortieth run.
    let wide = i.is_multiple_of(40);
    let s = random_series(rng, db);
    let (x, y) = (random_ctx(rng, db), random_ctx(rng, db));
    let cfg = if wide { SearchConfig { depth: 8, beam: 16, root_width: 30 } } else { SearchConfig { depth: 1 + rng.below(4) as u8, beam: 1 + rng.below(4) as u8, root_width: 1 + rng.below(5) as u8 } };
    let Some(r) = recommend(db, &x, &y, &s.draft, cfg) else {
        b.check("search: only a complete draft has no recommendation", s.draft.is_complete(), || format!("run {i}"));
        return;
    };
    b.check("search: stays within its budget", r.nodes <= MAX_NODES, || format!("run {i}: {} nodes", r.nodes));
    b.check("search: names a depth it can have reached", (1..=cfg.depth).contains(&r.depth) && (r.depth == cfg.depth || wide), || format!("run {i}: {} of {}", r.depth, cfg.depth));
    let legal = r.recs.iter().all(|c| match r.action {
        Action::Pick => s.draft.pickable(r.side, db.all()).contains(c.champ),
        Action::Ban => s.draft.bannable(db.all()).contains(c.champ),
    });
    b.check("search: recommendations are legal at every setting", legal && !r.recs.is_empty() && r.recs.iter().all(|c| c.value.is_finite()), || format!("run {i}"));
}
