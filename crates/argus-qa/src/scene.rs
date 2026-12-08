//! `argus-qa scene`: do the games that step 4 draws move like professional ones? Every figure is an average over teams and time. Nothing in the app is
//! calculated from this; it only keeps the drawing honest.

use crate::plans;
use crate::tally::Book;
use argus_domain::adapter::grid_to_timeline;
use argus_domain::terrain::{in_wall, walls};
use argus_domain::*;
use argus_grid::{convert, library::read_corpus};
use argus_sim::Rng;
use draft_core::ChampionDb;
use scenario_core::scene::{STEP_S, Which, show};
use scenario_core::{Plan, suggest};
use std::path::Path;

const WINDOWS: [(u32, u32); 6] = [(150, 300), (300, 600), (600, 840), (840, 1200), (1200, 1500), (1500, 1950)];
const NAMES: [&str; 4] = ["walked in 5 s", "mates apart", "at home %", "in the river %"];

#[derive(Default, Clone, Copy)]
struct Sum([f64; 4], f64);

impl Sum {
    fn add(&mut self, now: &[Coord], next: &[Coord]) {
        let share = |f: &dyn Fn(Zone) -> bool| 20.0 * now.iter().filter(|c| f(zone(**c))).count() as f64;
        let pairs = (0..5).flat_map(|i| (0..i).map(move |j| (i, j)));
        let v = [
            // A recall or a death is not walking.
            now.iter().zip(next).map(|(a, b)| a.dist(*b) as f64).filter(|d| *d < 2_500.0).sum::<f64>() / 5.0,
            pairs.map(|(i, j)| now[i].dist(now[j]) as f64).sum::<f64>() / 10.0,
            share(&|z| matches!(z, Zone::BlueBase | Zone::RedBase)),
            share(&|z| z == Zone::River),
        ];
        self.0.iter_mut().zip(v).for_each(|(s, v)| *s += v);
        self.1 += 1.0;
    }
    fn mean(&self, k: usize) -> f64 {
        self.0[k] / self.1.max(1.0)
    }
}

pub fn run(dir: &Path) -> Result<bool, String> {
    let corpus = read_corpus(dir)?;
    let walls = walls();
    let (mut real, mut inside, mut all, mut games) = ([Sum::default(); 6], 0u64, 0u64, 0);
    for (g, roles) in corpus.games.iter().zip(&corpus.roles).filter(|(g, _)| g.patch.starts_with("16.")).step_by(2) {
        let m = grid_to_timeline(&convert::to_doc(g, roles, ["b", "r"], "")).map_err(|e| e.to_string())?;
        games += 1;
        // The recorded points, not what is interpolated between them.
        for p in m.tracks.iter().flatten() {
            all += 1;
            inside += in_wall(&walls, p.pos) as u64;
        }
        for side in Side::BOTH {
            let at = |t: u32| Role::ALL.iter().map(|r| m.position_at(m.participant(side, *r).id, t * 1000)).collect::<Option<Vec<Coord>>>();
            for (w, sum) in WINDOWS.iter().zip(&mut real) {
                for t in (w.0..w.1.min((m.duration / 1000).saturating_sub(10))).step_by(STEP_S) {
                    if let (Some(a), Some(b)) = (at(t), at(t + STEP_S as u32)) {
                        sum.add(&a, &b);
                    }
                }
            }
        }
    }

    let db = ChampionDb::builtin();
    let (mut drawn, mut shown) = ([Sum::default(); 6], 0);
    for i in 0..60u64 {
        let mut inp = plans::matchup(&mut Rng::new(i * 7919 + 1), &db, i);
        inp.runs = 100;
        inp.plan = suggest::suggest(&inp.opponent, &inp.us, &inp.them).get(i as usize % 3).map_or(Plan::default(), |s| s.plan);
        let Some(s) = show(&inp, [Which::Typical, Which::Won, Which::Lost][i as usize % 3], &[None, None]) else { continue };
        shown += 1;
        for (w, sum) in WINDOWS.iter().zip(&mut drawn) {
            for k in w.0 as usize / STEP_S..(w.1 as usize / STEP_S).min(s.plan.positions.len() / 10 - 1) {
                for team in 0..2 {
                    let row = |k: usize| &s.plan.positions[k * 10 + team * 5..][..5];
                    sum.add(row(k), row(k + 1));
                }
            }
        }
    }

    println!("{games} professional games of 2026 and {shown} drawn ones: real / drawn");
    let mut book = Book::default();
    for (i, w) in WINDOWS.iter().enumerate() {
        println!("  {:>4.1}-{:<4.1} min  {}", w.0 as f32 / 60.0, w.1 as f32 / 60.0, (0..4).map(|k| format!("{} {:>5.0} / {:<5.0}", NAMES[k], real[i].mean(k), drawn[i].mean(k))).collect::<Vec<_>>().join("  "));
        for (k, name) in NAMES.iter().enumerate() {
            let (a, b) = (real[i].mean(k), drawn[i].mean(k));
            // A drawing may be calmer than a game, but not another game. Small shares may be off by a few points.
            let ok = b > 0.6 * a && b < 1.4 * a || (k >= 2 && (a - b).abs() < 5.0);
            book.check("drawn games move like professional ones", ok, || format!("{name} in minutes {}-{}: {a:.0} vs {b:.0}", w.0 / 60, w.1 / 60));
        }
    }
    let share = inside as f64 / all.max(1) as f64;
    println!("  professionals are inside the drawn walls in {:.2} % of their positions", 100.0 * share);
    book.check("the walls are where nobody walks", share < 0.02, || format!("{share}"));
    book.print("Drawn games");
    Ok(book.failures() == 0)
}
