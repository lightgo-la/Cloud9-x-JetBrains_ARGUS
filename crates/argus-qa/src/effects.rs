//! Which choices of a game plan make a measurable difference in professional games?
//!
//!   argus-qa effects [DATA_DIR]
//!
//! Every team game of the GRID data is one observation: what the team did (read by the same analyses the app uses),
//! how strong both teams were *before* the game (Elo), the side, and what came of it (gold at 15:00, dragons, win).
//! Regressions with these controls say how much a choice goes with the outcome. This is evidence, not proof of
//! cause: a team that is ahead wards more. Behaviour is therefore measured before the outcome wherever possible.

use argus_domain::adapter::grid_to_timeline;
use argus_domain::rules::objective_spawns;
use argus_domain::{EventKind, Half, Lane, MatchTimeline, Monster, Side};
use argus_grid::{Game, convert, library::read_corpus};
use macro_core::{TeamGame, jungle, lanes, split};
use std::collections::HashMap;
use std::path::Path;

/// Least squares with standard errors clustered by game (both teams of a game are one draw of luck).
/// `x` without intercept. Returns coefficient and standard error per column.
fn regress(x: &[Vec<f64>], y: &[f64], cluster: &[usize]) -> Vec<(f64, f64)> {
    let k = x[0].len() + 1;
    let row = |i: usize| std::iter::once(1.0).chain(x[i].iter().copied()).collect::<Vec<f64>>();
    let mut a = vec![vec![0.0; 2 * k]; k];
    let mut b = vec![0.0; k];
    for i in 0..y.len() {
        let r = row(i);
        for p in 0..k {
            b[p] += r[p] * y[i];
            for q in 0..k {
                a[p][q] += r[p] * r[q];
            }
        }
    }
    for (p, r) in a.iter_mut().enumerate() {
        r[p] += 1e-9;
        r[k + p] = 1.0;
    }
    for c in 0..k {
        let best = (c..k).max_by(|&p, &q| a[p][c].abs().total_cmp(&a[q][c].abs())).unwrap();
        a.swap(c, best);
        let d = a[c][c];
        a[c].iter_mut().for_each(|v| *v /= d);
        let pivot = a[c].clone();
        for (p, r) in a.iter_mut().enumerate() {
            if p != c {
                let f = r[c];
                r.iter_mut().zip(&pivot).for_each(|(v, w)| *v -= f * w);
            }
        }
    }
    let inv: Vec<Vec<f64>> = a.iter().map(|r| r[k..].to_vec()).collect();
    let beta: Vec<f64> = inv.iter().map(|r| r.iter().zip(&b).map(|(u, v)| u * v).sum()).collect();
    let mut scores: HashMap<usize, Vec<f64>> = HashMap::new();
    for i in 0..y.len() {
        let r = row(i);
        let e = y[i] - r.iter().zip(&beta).map(|(u, v)| u * v).sum::<f64>();
        let s = scores.entry(cluster[i]).or_insert_with(|| vec![0.0; k]);
        s.iter_mut().zip(&r).for_each(|(s, r)| *s += e * r);
    }
    (1..k)
        .map(|p| {
            let var: f64 = scores.values().map(|s| inv[p].iter().zip(s).map(|(u, v)| u * v).sum::<f64>().powi(2)).sum();
            (beta[p], var.sqrt())
        })
        .collect()
}

struct Obs {
    game: usize,
    elo: f64,
    blue: f64,
    gold10: f64,
    gold15: f64,
    win: f64,
    start_top: f64,
    same_half: f64,
    invaded: f64,
    gank: Option<(Lane, f64)>,
    contacts: f64,
    enemy_jungle: f64,
    swap: f64,
    shares: Option<[f64; 3]>,
}

fn observe(i: usize, g: &Game, m: &MatchTimeline, elo: f64) -> Vec<Obs> {
    let paths = Side::BOTH.map(|side| jungle::analyze_game(TeamGame { m, side }));
    Side::BOTH
        .iter()
        .map(|&side| {
            let s = side.index();
            let sign = if side == Side::Blue { 1.0 } else { -1.0 };
            let gold = |min: usize| g.gold_diff.get(min).map_or(0.0, |d| sign * *d as f64);
            let (p, o) = (&paths[s], &paths[1 - s]);
            let sp = split::analyze(&[TeamGame { m, side }]);
            Obs {
                game: i,
                elo: sign * elo,
                blue: (sign + 1.0) / 2.0,
                gold10: gold(10),
                gold15: gold(15),
                win: (g.winner == Some(side)) as u8 as f64,
                start_top: (p.start_half == Some(Half::Top)) as u8 as f64,
                same_half: (p.start_half.is_some() && p.start_half == o.start_half) as u8 as f64,
                invaded: p.invaded as u8 as f64,
                gank: p.first_lane.zip(p.first_lane_ms).map(|(l, t)| (l, (t - m.timers().camps) as f64 / 1000.0)),
                contacts: jungle::contacts_before_10(TeamGame { m, side }) as f64,
                enemy_jungle: p.enemy_jungle as f64,
                swap: !lanes::analyze(&[TeamGame { m, side }]).lane_swap_games.is_empty() as u8 as f64,
                shares: (sp.snapshots >= 20).then_some([sp.one_three_one as f64, sp.one_four as f64, sp.grouped as f64]),
            }
        })
        .collect()
}

fn line(name: &str, (b, se): (f64, f64), unit: &str, n: usize) {
    let t = b / se.max(1e-12);
    println!("  {name:<46} {b:>+8.2} {unit:<5} (± {:>6.2})  t {t:>+5.1} {}  n={n}", 1.96 * se, if t.abs() > 3.0 { "***" } else if t.abs() > 2.0 { " * " } else { "   " });
}

pub fn run(dir: &Path) -> Result<(), String> {
    let corpus = read_corpus(dir)?;
    for (season, major) in [("2025", "15."), ("2026", "16."), ("2025 and 2026", "1")] {
        let mut elo: HashMap<&str, f64> = HashMap::new();
        let mut obs: Vec<Obs> = Vec::new();
        // Per objective: (game, blue takes it, gold difference, control-ward difference, elo)
        let mut dragons: Vec<(usize, f64, f64, f64, f64)> = Vec::new();
        for (i, (g, roles)) in corpus.games.iter().zip(&corpus.roles).enumerate() {
            let [b, r] = [0, 1].map(|s| *elo.get(g.teams[s].id.as_str()).unwrap_or(&1500.0));
            let diff = (b - r) / 400.0;
            if g.patch.starts_with(major) && i > 150 {
                let m = grid_to_timeline(&convert::to_doc(g, roles, ["b", "r"], "")).map_err(|e| e.to_string())?;
                obs.extend(observe(i, g, &m, diff));
                let kills: Vec<(u32, Side)> = m.events.iter().filter_map(|e| if matches!(e.kind, EventKind::MonsterKilled { monster: Monster::Dragon }) { Some((e.t, e.side?)) } else { None }).collect();
                for (spawn, (t, taker)) in objective_spawns(&m).into_iter().filter(|s| s.0 == Monster::Dragon).map(|s| s.1).zip(kills) {
                    let wards = |s: Side| m.events.iter().filter(|e| e.side == Some(s) && matches!(e.kind, EventKind::WardPlaced { .. }) && e.t + 60_000 >= spawn && e.t < spawn).count() as f64;
                    let gold = g.gold_diff.get((spawn / 60_000) as usize).copied().unwrap_or(0.0) as f64;
                    let _ = t;
                    dragons.push((i, (taker == Side::Blue) as u8 as f64, gold / 1000.0, wards(Side::Blue) - wards(Side::Red), diff));
                }
            }
            let expect = 1.0 / (1.0 + 10f64.powf((r - b) / 400.0));
            let d = 32.0 * ((g.winner == Some(Side::Blue)) as u8 as f64 - expect);
            *elo.entry(&g.teams[0].id).or_insert(1500.0) += d;
            *elo.entry(&g.teams[1].id).or_insert(1500.0) -= d;
        }
        println!("\n=== {season}: {} team games ===   (controls: strength before the game, side)", obs.len());
        let fit = |name: &str, f: &dyn Fn(&Obs) -> Option<Vec<f64>>, y: &dyn Fn(&Obs) -> f64, unit: &str, names: &[&str]| {
            let (mut x, mut t, mut c) = (Vec::new(), Vec::new(), Vec::new());
            for o in &obs {
                if let Some(v) = f(o) {
                    x.push(v.into_iter().chain([o.elo, o.blue]).collect());
                    t.push(y(o));
                    c.push(o.game);
                }
            }
            if x.len() < 100 {
                return;
            }
            println!("{name}");
            for (n, r) in names.iter().zip(regress(&x, &t, &c)) {
                line(n, r, unit, t.len());
            }
        };
        let gold15 = |o: &Obs| o.gold15;
        let win = |o: &Obs| 100.0 * o.win;
        let start: &dyn Fn(&Obs) -> Option<Vec<f64>> = &|o| Some(vec![o.start_top, o.same_half, o.invaded]);
        fit("Jungle start and level 1 -> gold at 15:00", start, &gold15, "gold", &["start topside (vs botside)", "start on the same half as the enemy jungler", "level-1 invade"]);
        fit("Jungle start and level 1 -> win", start, &win, "pp", &["start topside (vs botside)", "start on the same half as the enemy jungler", "level-1 invade"]);
        let gank: &dyn Fn(&Obs) -> Option<Vec<f64>> = &|o| {
            let l = |k: Lane| o.gank.is_some_and(|g| g.0 == k) as u8 as f64;
            Some(vec![l(Lane::Top), l(Lane::Mid), l(Lane::Bot)])
        };
        fit("First gank (vs none before 8:00) -> gold at 15:00", gank, &gold15, "gold", &["top", "mid", "bot"]);
        fit("Time of the first gank, per minute later -> gold at 15:00", &|o| o.gank.map(|g| vec![g.1 / 60.0]), &gold15, "gold", &["one minute later"]);
        fit("Jungle style -> gold at 15:00", &|o| Some(vec![o.contacts, 10.0 * o.enemy_jungle]), &gold15, "gold", &["per lane contact before 10:00", "per 10 % more time in the enemy half"]);
        fit("Jungle style -> win", &|o| Some(vec![o.contacts, 10.0 * o.enemy_jungle]), &win, "pp", &["per lane contact before 10:00", "per 10 % more time in the enemy half"]);
        fit("Lane swap -> gold at 15:00", &|o| Some(vec![o.swap]), &gold15, "gold", &["lane swap"]);
        fit("Early fighting -> win (gold at 10:00 fixed)", &|o| Some(vec![o.gold10 / 1000.0]), &win, "pp", &["per 1,000 gold at 10:00"]);
        fit("Late formation -> win (gold at 15:00 fixed)", &|o| o.shares.map(|s| vec![10.0 * s[0], 10.0 * s[1], 10.0 * s[2], o.gold15 / 1000.0]), &win, "pp", &["per 10 % more 1-3-1", "per 10 % more 1-4", "per 10 % more grouped", "per 1,000 gold at 15:00"]);
        let x: Vec<Vec<f64>> = dragons.iter().map(|d| vec![d.3, d.2, d.4]).collect();
        let r = regress(&x, &dragons.iter().map(|d| 100.0 * d.1).collect::<Vec<_>>(), &dragons.iter().map(|d| d.0).collect::<Vec<_>>());
        // Where does a clear end? Lift: first ganks before 4:30 per start and lane, relative to what start and lane have anyway.
        let early: Vec<(bool, usize)> = obs.iter().filter_map(|o| o.gank.filter(|g| g.1 < 270.0).map(|g| (o.start_top > 0.5, g.0.index()))).collect();
        let lift = |top: bool, lane: usize| {
            let n = |f: &dyn Fn(&(bool, usize)) -> bool| early.iter().filter(|x| f(x)).count() as f64;
            n(&|x| *x == (top, lane)) * early.len() as f64 / (n(&|x| x.0 == top) * n(&|x| x.1 == lane)).max(1.0)
        };
        println!("First gank before 4:30 by start ({} ganks; 1.00: the start does not matter)", early.len());
        println!("  topside start: top {:.2}, mid {:.2}, bot {:.2}   botside start: top {:.2}, mid {:.2}, bot {:.2}", lift(true, 0), lift(true, 1), lift(true, 2), lift(false, 0), lift(false, 1), lift(false, 2));
        println!("Dragons -> taken by blue");
        line("per control ward more in the minute before", r[0], "pp", x.len());
        line("per 1,000 gold ahead", r[1], "pp", x.len());
    }
    Ok(())
}
