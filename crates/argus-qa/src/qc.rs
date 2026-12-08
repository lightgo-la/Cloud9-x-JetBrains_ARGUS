//! QC: invariants under randomised input. Every run exercises
//! (1) a random Fearless series against an independent oracle,
//! (2) a structurally mutated provider file through the adapters,
//! (3) a malformed timeline through every MacroCore analysis.

use crate::tally::{Book, guarded};
use argus_domain::adapter::parse_any;
use argus_domain::*;
use argus_sim::{Rng, riot_export::to_riot_bundle, sample_league};
use draft_core::draft::NO_BAN;
use draft_core::eval::{OpponentTendency, TeamContext, report, weights_vs};
use draft_core::search::{SearchConfig, Searcher, recommend};
use draft_core::{Action, ChampId, ChampSet, ChampionDb, DraftError, FearlessMode, Series};
use macro_core::heatmap::{CELLS, objective_vision, position_density};
use macro_core::{TeamGame, jungle, team_profile};
use serde_json::Value;

// ------------------------------------------------------------------ oracle

/// Brute force over all 120 role permutations — deliberately independent of `assign_roles`.
fn oracle_roles_ok(db: &ChampionDb, picks: &[ChampId]) -> bool {
    fn perms(k: usize, used: &mut [bool; 5], out: &mut Vec<usize>, picks: &[u8], ok: &mut bool) {
        if *ok {
            return;
        }
        if k == picks.len() {
            *ok = true;
            return;
        }
        for r in 0..5 {
            if !used[r] && picks[k] & (1 << r) != 0 {
                used[r] = true;
                out.push(r);
                perms(k + 1, used, out, picks, ok);
                out.pop();
                used[r] = false;
            }
        }
    }
    if picks.len() > 5 {
        return false;
    }
    let masks: Vec<u8> = picks.iter().map(|&c| db.get(c).roles).collect();
    let mut ok = false;
    perms(0, &mut [false; 5], &mut Vec::new(), &masks, &mut ok);
    ok
}

fn oracle_locks(mode: FearlessMode, hist: &[(Vec<ChampId>, Vec<ChampId>)]) -> (Vec<ChampId>, Vec<ChampId>) {
    let us: Vec<ChampId> = hist.iter().flat_map(|h| h.0.clone()).collect();
    let them: Vec<ChampId> = hist.iter().flat_map(|h| h.1.clone()).collect();
    match mode {
        FearlessMode::Off => (vec![], vec![]),
        FearlessMode::Soft => (us, them),
        FearlessMode::Hard => {
            let all: Vec<ChampId> = us.iter().chain(&them).copied().collect();
            (all.clone(), all)
        }
    }
}

fn set_of(v: &[ChampId]) -> ChampSet {
    v.iter().copied().collect()
}

pub fn random_ctx(rng: &mut Rng, db: &ChampionDb) -> TeamContext {
    let t = OpponentTendency { early_aggression: rng.f32(), split_131: rng.f32(), split_14: rng.f32() * 0.5, gank_top: rng.f32() };
    let weights = if rng.chance(0.7) { weights_vs(&t).0 } else { Default::default() };
    let comfort = if rng.chance(0.6) { (0..db.len()).map(|_| if rng.chance(0.08) { rng.f32() } else { 0.0 }).collect() } else { vec![] };
    TeamContext { weights, comfort, ..Default::default() }
}

type Snap = (u8, [ChampId; 20], [ChampSet; 2], [ChampSet; 2], [ChampSet; 2]);
fn snap(s: &Series) -> Snap {
    (s.draft.step, s.draft.seq, s.draft.bans, s.draft.picks, s.draft.locked)
}

// ------------------------------------------------------------------ (1) draft

pub fn draft_run(run: u64, rng: &mut Rng, db: &ChampionDb, b: &mut Book) {
    let n = db.len();
    let all = db.all();
    let mode = [FearlessMode::Hard, FearlessMode::Soft, FearlessMode::Off][rng.below(3)];
    let bo = [1u8, 3, 5][rng.below(3)];
    let mut us_side = if rng.chance(0.5) { Side::Blue } else { Side::Red };
    let mut s = Series::new(mode, bo, us_side);
    let ctx = [random_ctx(rng, db), random_ctx(rng, db)];
    let games = 1 + rng.below(bo as usize);
    let mut hist: Vec<(Vec<ChampId>, Vec<ChampId>)> = Vec::new();
    let tag = |g: usize, step: u8| format!("run {run} {mode:?} Bo{bo} game {} step {step}", g + 1);

    for g in 0..games {
        let (lu, lt) = oracle_locks(mode, &hist);
        b.check("draft: fearless locks match oracle", s.locks() == (set_of(&lu), set_of(&lt)), || tag(g, 0));
        let locked_for = |side: Side| if side == us_side { &lu } else { &lt };
        let mut bans: Vec<ChampId> = Vec::new();
        let mut picks: [Vec<ChampId>; 2] = Default::default();

        let mut guard = 0;
        while let Some((side, action)) = s.draft.current() {
            guard += 1;
            if guard > 200 {
                b.check("draft: progresses", false, || tag(g, s.draft.step));
                return;
            }
            let step = s.draft.step;
            let taken = |c: ChampId, bans: &[ChampId], picks: &[Vec<ChampId>; 2]| bans.contains(&c) || picks[0].contains(&c) || picks[1].contains(&c);
            let legal_pick = |c: ChampId, sd: Side, bans: &[ChampId], picks: &[Vec<ChampId>; 2]| !taken(c, bans, picks) && !locked_for(sd).contains(&c);
            let legal_ban = |c: ChampId, bans: &[ChampId], picks: &[Vec<ChampId>; 2]| !taken(c, bans, picks) && !(lu.contains(&c) && lt.contains(&c));

            // Availability bitmasks vs oracle.
            let want_pick: Vec<ChampId> = (0..n as u8).filter(|&c| legal_pick(c, side, &bans, &picks)).collect();
            let got_pick: Vec<ChampId> = s.draft.pickable(side, all).iter().collect();
            b.check("draft: pickable set matches oracle", want_pick == got_pick, || format!("{} want {} got {}", tag(g, step), want_pick.len(), got_pick.len()));
            let want_ban: Vec<ChampId> = (0..n as u8).filter(|&c| legal_ban(c, &bans, &picks)).collect();
            let got_ban: Vec<ChampId> = s.draft.bannable(all).iter().collect();
            b.check("draft: bannable set matches oracle", want_ban == got_ban, || tag(g, step));

            // Recommendations.
            let (blue, red) = if us_side == Side::Blue { (&ctx[0], &ctx[1]) } else { (&ctx[1], &ctx[0]) };
            let mut recs: Vec<ChampId> = Vec::new();
            if rng.chance(0.35) {
                let cfg = SearchConfig { depth: 1 + rng.below(3) as u8, beam: 2 + rng.below(5) as u8, root_width: 1 + rng.below(10) as u8 };
                match recommend(db, blue, red, &s.draft, cfg) {
                    None => b.check("recommend: returns a result while draft open", false, || tag(g, step)),
                    Some(r) => {
                        b.check("recommend: side/action match turn", r.side == side && r.action == action, || tag(g, step));
                        b.check("recommend: non-empty", !r.recs.is_empty(), || tag(g, step));
                        b.check("recommend: at most root_width", r.recs.len() <= cfg.root_width as usize, || tag(g, step));
                        b.check("recommend: sorted by value", r.recs.windows(2).all(|w| w[0].value >= w[1].value), || tag(g, step));
                        b.check("recommend: finite values", r.recs.iter().all(|x| x.value.is_finite() && x.immediate.is_finite()), || tag(g, step));
                        let opp = side.other();
                        for rec in &r.recs {
                            let ok = match action {
                                Action::Pick => {
                                    let mut p = picks[side.index()].clone();
                                    p.push(rec.champ);
                                    legal_pick(rec.champ, side, &bans, &picks) && oracle_roles_ok(db, &p)
                                }
                                Action::Ban => legal_ban(rec.champ, &bans, &picks) && legal_pick(rec.champ, opp, &bans, &picks),
                            };
                            b.check("recommend: every candidate is legal (oracle)", ok, || format!("{} {}", tag(g, step), db.get(rec.champ).name));
                            let mut d = s.draft;
                            let line_ok = std::iter::once(rec.champ).chain(rec.line.iter().copied()).all(|c| d.apply_checked(db, c).is_ok());
                            b.check("recommend: principal variation is playable", line_ok, || tag(g, step));
                        }
                        recs = r.recs.iter().map(|x| x.champ).collect();
                    }
                }
            }
            if run.is_multiple_of(10) && rng.chance(0.3) {
                let depth = 1 + rng.below(3) as u8;
                let beam = 2 + rng.below(4);
                let mut a = Searcher::new(db, blue, red);
                let mut z = Searcher::new(db, blue, red);
                z.prune = false;
                let (va, vz) = (a.value(&s.draft, depth, beam), z.value(&s.draft, depth, beam));
                b.check("search: alpha-beta equals plain minimax", (va - vz).abs() < 1e-3, || format!("{} {va} vs {vz}", tag(g, step)));
            }

            // Illegal attempt must be rejected and leave the state untouched.
            if rng.chance(0.15) {
                let illegal: Vec<ChampId> = (0..n as u8)
                    .filter(|&c| match action {
                        Action::Pick => !legal_pick(c, side, &bans, &picks),
                        Action::Ban => !legal_ban(c, &bans, &picks),
                    })
                    .collect();
                if !illegal.is_empty() {
                    let c = illegal[rng.below(illegal.len())];
                    let before = snap(&s);
                    let res = s.apply(db, c);
                    b.check("draft: illegal move rejected", res.is_err(), || format!("{} {} accepted", tag(g, step), db.get(c).name));
                    b.check("draft: rejected move leaves state unchanged", snap(&s) == before, || tag(g, step));
                }
            }
            if action == Action::Pick {
                b.check("draft: skip_ban refused on pick turn", s.skip_ban() == Err(DraftError::NotABanTurn), || tag(g, step));
            }

            // Make a move.
            if action == Action::Ban && rng.chance(0.04) {
                s.skip_ban().unwrap();
            } else {
                let mut applied = false;
                for attempt in 0..60 {
                    let c = if attempt == 0 && !recs.is_empty() && rng.chance(0.5) {
                        recs[rng.below(recs.len().min(3))]
                    } else {
                        let pool = if action == Action::Pick { &want_pick } else { &want_ban };
                        if pool.is_empty() {
                            break;
                        }
                        pool[rng.below(pool.len())]
                    };
                    let fits = |c: ChampId| {
                        let mut p = picks[side.index()].clone();
                        p.push(c);
                        oracle_roles_ok(db, &p)
                    };
                    // Roles may only be overridden when no available champion fits.
                    let feasible = action == Action::Ban || fits(c) || !want_pick.iter().any(|&x| fits(x));
                    let res = s.apply(db, c);
                    b.check("draft: legal move accepted iff roles feasible", res.is_ok() == feasible, || format!("{} {} feasible={feasible} res={res:?}", tag(g, step), db.get(c).name));
                    if res.is_ok() {
                        match action {
                            Action::Ban => bans.push(c),
                            Action::Pick => picks[side.index()].push(c),
                        }
                        applied = true;
                        break;
                    }
                }
                if !applied && action == Action::Pick {
                    // Random sampling can miss a narrow role; scan exhaustively before calling it a deadlock.
                    let feasible: Vec<ChampId> = want_pick
                        .iter()
                        .copied()
                        .filter(|&c| {
                            let mut p = picks[side.index()].clone();
                            p.push(c);
                            oracle_roles_ok(db, &p)
                        })
                        .collect();
                    if let Some(&c) = feasible.first() {
                        applied = s.apply(db, c).is_ok();
                        if applied {
                            picks[side.index()].push(c);
                        }
                    } else {
                        let have: Vec<String> = picks[side.index()].iter().map(|&c| db.get(c).name.clone()).collect();
                        b.check("draft: no role deadlock (a role-feasible pick exists)", false, || format!("{} {side:?} has {have:?}", tag(g, step)));
                        return;
                    }
                }
                b.check("draft: a legal role-feasible move always exists", applied, || tag(g, step));
                if !applied {
                    return;
                }
            }
            // Undo + redo restores the exact state.
            if rng.chance(0.05) {
                let last = *s.history().last().unwrap();
                let after = snap(&s);
                s.undo();
                if last == NO_BAN { s.skip_ban().unwrap() } else { s.apply(db, last).unwrap() }
                b.check("draft: undo+redo is identity", snap(&s) == after, || tag(g, step));
            }
        }

        // Completed game.
        for side in Side::BOTH {
            let p = s.draft.picks(side);
            b.check("game: five picks per side", p.len() == 5, || tag(g, 20));
            b.check("game: picks cover five roles (oracle)", oracle_roles_ok(db, p), || tag(g, 20));
            let c = report(db, p, &ctx[0], None);
            let gauges = [c.gauges.tank, c.gauges.cc, c.gauges.clear, c.gauges.side, c.gauges.early, c.gauges.dmg];
            b.check("game: report values in range", c.score.is_finite() && (0.0..=1.0).contains(&c.ad_share) && gauges.iter().all(|v| (0.0..=1.0).contains(v)) && c.roles.is_some(), || tag(g, 20));
        }
        let dup = (s.draft.picks[0] & s.draft.picks[1]).len() + (s.draft.picks[0] & (s.draft.bans[0] | s.draft.bans[1])).len() + (s.draft.picks[1] & (s.draft.bans[0] | s.draft.bans[1])).len();
        b.check("game: no champion both banned and picked or picked twice", dup == 0, || tag(g, 20));

        hist.push((s.draft.picks(us_side).to_vec(), s.draft.picks(us_side.other()).to_vec()));
        let next = if rng.chance(0.5) { Side::Blue } else { Side::Red };
        let res = s.finish_game(next);
        if g + 1 >= bo as usize {
            b.check("series: last game cannot be finished into another", res == Err(DraftError::SeriesOver), || tag(g, 20));
            break;
        }
        b.check("series: finish_game ok mid-series", res.is_ok(), || format!("{} {res:?}", tag(g, 20)));
        us_side = next;
    }
}

// ------------------------------------------------------------------ (2) adapters

pub struct FuzzPool {
    pub grid: Vec<Value>,
    pub riot: Vec<Value>,
}

impl FuzzPool {
    pub fn new() -> FuzzPool {
        let league = sample_league(1, 77);
        let grid = league.iter().map(|g| serde_json::to_value(&g.doc).unwrap()).collect();
        let riot = league.iter().take(2).map(|g| to_riot_bundle(&g.doc, 60_000)).collect();
        FuzzPool { grid, riot }
    }
}

/// Picks a random node and damages it.
pub fn mutate(v: &mut Value, rng: &mut Rng, depth: usize) {
    let choose_child = rng.chance(0.75) && depth < 8;
    match v {
        Value::Object(m) if choose_child && !m.is_empty() => {
            let keys: Vec<String> = m.keys().cloned().collect();
            let k = &keys[rng.below(keys.len())];
            if rng.chance(0.15) {
                m.remove(k);
            } else {
                mutate(m.get_mut(k).unwrap(), rng, depth + 1);
            }
            return;
        }
        Value::Array(a) if choose_child && !a.is_empty() => {
            match rng.below(10) {
                0 => {
                    let i = rng.below(a.len());
                    a.remove(i);
                }
                1 => {
                    let i = rng.below(a.len());
                    let dup = a[i].clone();
                    a.insert(rng.below(a.len() + 1), dup);
                }
                2 => {
                    for i in (1..a.len()).rev() {
                        a.swap(i, rng.below(i + 1));
                    }
                }
                _ => {
                    let i = rng.below(a.len());
                    mutate(&mut a[i], rng, depth + 1);
                }
            }
            return;
        }
        _ => {}
    }
    *v = match rng.below(12) {
        0 => Value::Null,
        1 => Value::from("x"),
        2 => Value::from(-1),
        3 => Value::from(4_294_967_296u64),
        4 => Value::from(1e12),
        5 => Value::from(-0.5),
        6 => Value::from(true),
        7 => Value::Array(vec![]),
        8 => serde_json::json!({}),
        9 => Value::from(0),
        10 => Value::from(""),
        _ => Value::from(16_000.0),
    };
}

/// Keys whose values the adapters interpret (ids, times, coordinates, enums).
const TARGET_KEYS: &[&str] = &[
    "participantId", "teamId", "teamPosition", "timestamp", "creatorId", "killerId", "killerTeamId", "victimId", "monsterType", "wardType",
    "gameDuration", "frameInterval", "occurredAtMs", "playerId", "side", "role", "x", "y", "durationMs", "type", "teamSide", "monster", "id", "championName",
];

fn boundary(rng: &mut Rng) -> Value {
    let pool: [Value; 22] = [
        0.into(), (-1).into(), 1.into(), 5.into(), 6.into(), 10.into(), 11.into(), 255.into(), 256.into(), 65_535.into(), 4_294_967_295u64.into(),
        (-2_147_483_648i64).into(), 1e15.into(), 0.5.into(), "".into(), "UNKNOWN".into(), "UTILITY".into(), "blue".into(), "red".into(), "100".into(), "b0".into(), Value::Null,
    ];
    pool[rng.below(pool.len())].clone()
}

/// Sets one interpreted field somewhere in the document to a boundary value.
fn targeted(v: &mut Value, rng: &mut Rng) {
    fn walk(v: &Value, path: String, out: &mut Vec<String>) {
        match v {
            Value::Object(m) => {
                for (k, c) in m {
                    let p = format!("{path}/{}", k.replace('~', "~0").replace('/', "~1"));
                    if TARGET_KEYS.contains(&k.as_str()) {
                        out.push(p.clone());
                    }
                    walk(c, p, out);
                }
            }
            Value::Array(a) => {
                for (i, c) in a.iter().enumerate() {
                    walk(c, format!("{path}/{i}"), out);
                }
            }
            _ => {}
        }
    }
    let mut paths = Vec::new();
    walk(v, String::new(), &mut paths);
    if paths.is_empty() {
        return;
    }
    let p = &paths[rng.below(paths.len())];
    let val = boundary(rng);
    if let Some(slot) = v.pointer_mut(p) {
        *slot = val;
    }
}

fn trimmed(base: &Value, rng: &mut Rng, list_key: &[&str]) -> Value {
    let mut v = base.clone();
    // Keep the payload small most of the time: cut the big array to a random prefix.
    if rng.chance(0.97) {
        let mut node = &mut v;
        for k in list_key {
            match node.get_mut(*k) {
                Some(n) => node = n,
                None => return v,
            }
        }
        if let Value::Array(a) = node {
            let keep = rng.below(a.len().min(600) + 1);
            a.truncate(keep);
        }
    }
    v
}

fn check_timeline(m: &MatchTimeline) -> Result<(), String> {
    if m.participants.len() != 10 || m.tracks.len() != 10 {
        return Err("roster/track count".into());
    }
    for (i, p) in m.participants.iter().enumerate() {
        if p.id as usize != i || participant_id(p.side, p.role) != p.id {
            return Err(format!("slot {i}"));
        }
    }
    if m.tracks.iter().any(|t| t.windows(2).any(|w| w[0].t > w[1].t)) || m.events.windows(2).any(|w| w[0].t > w[1].t) {
        return Err("not sorted".into());
    }
    Ok(())
}

pub fn adapter_run(run: u64, rng: &mut Rng, pool: &FuzzPool, b: &mut Book) {
    let riot = rng.chance(0.3);
    let mut v = if riot {
        trimmed(&pool.riot[rng.below(pool.riot.len())], rng, &["timeline", "info", "frames"])
    } else {
        trimmed(&pool.grid[rng.below(pool.grid.len())], rng, &["events"])
    };
    if rng.chance(0.6) {
        for _ in 0..1 + rng.below(3) {
            targeted(&mut v, rng);
        }
    } else {
        for _ in 0..1 + rng.below(3) {
            mutate(&mut v, rng, 0);
        }
    }
    let mut raw = v.to_string();
    if rng.chance(0.1) {
        let cut = rng.below(raw.len().max(1));
        raw.truncate(raw.char_indices().map(|(i, _)| i).take_while(|&i| i <= cut).last().unwrap_or(0));
    }
    let kind = if riot { "riot" } else { "grid" };
    match guarded(|| parse_any(&raw)) {
        Err(p) => b.check("adapter: never panics on malformed input", false, || format!("run {run} {kind}: {p}")),
        Ok(res) => {
            b.check("adapter: never panics on malformed input", true, String::new);
            if let Ok(m) = res {
                let inv = check_timeline(&m);
                b.check("adapter: accepted input satisfies timeline invariants", inv.is_ok(), || format!("run {run} {kind}: {inv:?}"));
                let analysis = guarded(|| {
                    let p = team_profile(std::slice::from_ref(&m), &m.teams[0].clone());
                    p.is_some()
                });
                b.check("adapter: accepted input analyses without panic", analysis.is_ok(), || format!("run {run} {kind}: {:?}", analysis.err()));
            }
        }
    }
}

// ------------------------------------------------------------------ (3) macro robustness

fn random_timeline(rng: &mut Rng) -> MatchTimeline {
    let duration = rng.range_ms(0, 2_600_000);
    let participants = Side::BOTH
        .iter()
        .flat_map(|&side| Role::ALL.iter().map(move |&role| Participant { id: participant_id(side, role), side, role, champion: "Ahri".into(), player: "p".into() }))
        .collect();
    let mut tracks = Vec::new();
    for _ in 0..10 {
        let n = if rng.chance(0.1) { 0 } else { rng.below(400) };
        let step = rng.range_ms(500, 90_000);
        let mut t = rng.range_ms(0, 20_000);
        let mut tr = Vec::with_capacity(n);
        for _ in 0..n {
            tr.push(PositionSample { t, pos: Coord::new(rng.range(-2_000.0, 17_000.0), rng.range(-2_000.0, 17_000.0)) });
            t += if rng.chance(0.05) { 0 } else { step };
        }
        if rng.chance(0.1) {
            tr.reverse();
        }
        tracks.push(tr);
    }
    let mut events = Vec::new();
    for _ in 0..rng.below(250) {
        let t = rng.range_ms(0, duration.saturating_add(200_000).max(1));
        let participant = if rng.chance(0.8) { Some(rng.below(10) as u8) } else { None };
        let side = if rng.chance(0.85) { Some(Side::BOTH[rng.below(2)]) } else { None };
        let pos = rng.chance(0.8).then(|| Coord::new(rng.range(-1_000.0, 16_000.0), rng.range(-1_000.0, 16_000.0)));
        let kind = match rng.below(3) {
            0 => EventKind::WardPlaced { ward: WardKind::Stealth, pos_estimated: rng.chance(0.3) },
            1 => EventKind::MonsterKilled { monster: Monster::ALL[rng.below(4)] },
            _ => EventKind::ChampionKill { victim: rng.below(10) as u8, assists: (0..rng.below(4)).map(|_| rng.below(12) as u8).collect() },
        };
        events.push(GameEvent { t, participant, side, pos, kind });
    }
    let mut m = MatchTimeline { match_id: "fuzz".into(), source: "qc".into(), teams: ["A".into(), "B".into()], participants, tracks, events, duration, info: MatchInfo { patch: ["", "15.2", "15.10", "16.17", "x"][rng.below(5)].into(), control_wards_only: rng.chance(0.3), ..Default::default() } };
    m.finalize().unwrap();
    m
}

fn unit(v: f32) -> bool {
    v.is_finite() && (-1e-4..=1.0 + 1e-4).contains(&v)
}

pub fn macro_run(run: u64, rng: &mut Rng, b: &mut Book) {
    let m = random_timeline(rng);
    let res = guarded(|| {
        let mut problems = Vec::new();
        for team in ["A", "B"] {
            let p = team_profile(std::slice::from_ref(&m), team).unwrap();
            let t = &p.tendency;
            for (name, v) in [
                ("invade_rate", t.invade_rate), ("topside", t.topside_start_rate), ("early_gank", t.early_gank_rate), ("lane_swap", t.lane_swap_rate),
                ("adc_mid", t.adc_mid_rate), ("131", t.split_131), ("14", t.split_14), ("grouped", t.grouped), ("aggr", t.early_aggression),
            ] {
                if !unit(v) {
                    problems.push(format!("{team} {name}={v}"));
                }
            }
            if !t.mean_first_gank_s.is_finite() || !t.dragon_wards_per_window.is_finite() {
                problems.push(format!("{team} non-finite gank/vision"));
            }
            let s = &p.split;
            let sum = s.one_three_one + s.one_four + s.grouped + s.other;
            if s.snapshots > 0 && (sum - 1.0).abs() > 1e-3 {
                problems.push(format!("{team} formation shares sum {sum}"));
            }
            if !s.mean_spread.is_finite() || !unit(s.side_lane_occupancy) {
                problems.push(format!("{team} spread/occupancy"));
            }
            for z in [p.lanes.adc_early, p.lanes.adc_mid_game] {
                let zs = z.top + z.mid + z.bot + z.jungle + z.river + z.base;
                if !(zs.abs() < 1e-4 || (zs - 1.0).abs() < 1e-3) {
                    problems.push(format!("{team} zone share sum {zs}"));
                }
            }
            let side = m.side_of(team).unwrap();
            let games = [TeamGame { m: &m, side }];
            let mut grid = vec![0.0f32; CELLS];
            for mon in [None, Some(Monster::Dragon), Some(Monster::Baron)] {
                let r = objective_vision(&games, mon, 60_000, &mut grid);
                let sum: f32 = grid.iter().sum();
                let with_pos = r.wards; // every ward counted; the grid only holds positioned ones
                if grid.iter().any(|v| !v.is_finite() || *v < 0.0) || sum > r.wards_per_window + 1e-3 || with_pos < r.wards || !unit(r.near_pit_share) {
                    problems.push(format!("{team} vision {mon:?}: sum {sum} wpw {}", r.wards_per_window));
                }
            }
            let n = position_density(&games, Role::Jungle, 0, 240_000, 2_000, &mut grid);
            let sum: f32 = grid.iter().sum();
            if n > 0 && (sum - 1.0).abs() > 1e-3 {
                problems.push(format!("{team} density sum {sum}"));
            }
            let j = jungle::analyze(&games);
            if j.topside + j.botside + j.unknown_start != j.games || j.first_gank.iter().sum::<usize>() + j.no_gank != j.games {
                problems.push(format!("{team} jungle counts"));
            }
        }
        problems
    });
    match res {
        Err(p) => b.check("macro: never panics on malformed timelines", false, || format!("run {run}: {p}")),
        Ok(problems) => {
            b.check("macro: never panics on malformed timelines", true, String::new);
            b.check("macro: outputs finite and in range", problems.is_empty(), || format!("run {run}: {}", problems.join("; ")));
        }
    }
}
