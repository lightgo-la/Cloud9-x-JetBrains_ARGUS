//! QA of the suggested plans: a plan that answers the opponent must not throw the game away elsewhere. One run = two made-up
//! compositions of real champions and one opponent; the plans are compared with the default plan on luck they were not made with.

use crate::tally::Book;
use argus_domain::Role;
use argus_sim::Rng;
use draft_core::ChampionDb;
use scenario_core::{Comp, NOTICEABLE, Opponent, Place, SimInput, Traits, simulate, suggest};
use serde::Serialize;
use std::collections::BTreeMap;

/// What one template is worth against the default plan: plans, sum of the differences, noticeably better, noticeably worse.
#[derive(Serialize, Default, Debug)]
pub struct PlanStats(pub BTreeMap<&'static str, (u32, f64, u32, u32)>);

fn comp(rng: &mut Rng, db: &ChampionDb) -> Comp {
    let mut c = Comp::neutral();
    for role in Role::ALL {
        let able: Vec<_> = db.champions().iter().filter(|x| x.roles & (1 << role.index()) != 0).collect();
        c.roles[role.index()] = able[rng.below(able.len())].attrs;
        c.known[role.index()] = true;
    }
    c
}

fn opponent(rng: &mut Rng) -> Opponent {
    let three = |rng: &mut Rng, rest: f32| {
        let v = [rng.f32(), rng.f32(), rng.f32()];
        let sum = v.iter().sum::<f32>() + rest;
        v.map(|x| x / sum)
    };
    let place = |rng: &mut Rng| {
        let z = (rng.f32() + rng.f32() + rng.f32() - 1.5) * 2.0;
        Place { z, percentile: 1.0 / (1.0 + (-1.7 * z).exp()), certainty: rng.range(0.4, 0.9) }
    };
    let professional = rng.chance(0.5);
    Opponent {
        topside_rate: rng.f32(),
        invade_rate: if professional { 0.0 } else { rng.range(0.0, 0.6) },
        gank_share: three(rng, 0.4),
        mean_first_gank_s: rng.range(150.0, 290.0),
        dragon_wards_per_window: rng.range(2.0, 8.0),
        lane_swap_rate: rng.range(0.0, 0.3),
        formation: three(rng, 0.0),
        early_aggression: rng.f32(),
        traits: professional.then(|| Traits { topside_start: place(rng), enemy_jungle: place(rng), early_kills: place(rng), objective_vision: place(rng), side_lanes: place(rng), one_three_one: place(rng), one_four: place(rng), grouped: place(rng) }),
        ..Opponent::default()
    }
}

/// Two compositions of real champions and an opponent.
pub fn matchup(rng: &mut Rng, db: &ChampionDb, seed: u64) -> SimInput {
    SimInput { us: comp(rng, db), them: comp(rng, db), opponent: opponent(rng), plan: Default::default(), runs: 4000, seed, blue: Some(rng.chance(0.5)) }
}

pub fn run(run: u64, seed: u64, db: &ChampionDb, b: &mut Book, stats: &mut PlanStats) {
    let mut rng = Rng::new(seed ^ 0x51A4_17E5);
    let base = matchup(&mut rng, db, seed);
    let default = simulate(&base).win_rate;
    for s in suggest::tuned(&base) {
        let d = simulate(&SimInput { plan: s.plan, ..base.clone() }).win_rate - default;
        let e = stats.0.entry(s.template).or_default();
        *e = (e.0 + 1, e.1 + d as f64, e.2 + (d >= NOTICEABLE) as u32, e.3 + (d <= -NOTICEABLE) as u32);
        b.gate("plans: not noticeably worse than the default plan", 0.98, d > -NOTICEABLE, || format!("run {run}: {} {:+.1} points", s.template, d * 100.0));
    }
}
