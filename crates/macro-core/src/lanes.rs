//! Lane assignment: early lane swaps and the bot laner moving mid after plates fall (14:00).

use crate::{TeamGame, rate};
use argus_domain::{Millis, Role, Zone, zone};
use serde::Serialize;

pub const STEP_MS: Millis = 5_000;
pub const EARLY: (Millis, Millis) = (60_000, 600_000);
pub const MID_GAME: (Millis, Millis) = (840_000, 1_200_000);
/// Bot laner spends more than this share of 1:00–10:00 in the top lane -> lane swap.
pub const LANE_SWAP_SHARE: f32 = 0.4;
/// Bot laner spends more than this share of 14:00–20:00 in the mid lane -> mid shift.
pub const ADC_MID_SHARE: f32 = 0.35;

#[derive(Serialize, Clone, Copy, Debug, Default)]
pub struct ZoneShare {
    pub top: f32,
    pub mid: f32,
    pub bot: f32,
    pub jungle: f32,
    pub river: f32,
    pub base: f32,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct LaneReport {
    pub games: usize,
    pub adc_early: ZoneShare,
    pub adc_mid_game: ZoneShare,
    pub lane_swap_games: Vec<String>,
    pub adc_mid_games: Vec<String>,
    pub lane_swap_rate: f32,
    pub adc_mid_rate: f32,
}

pub fn zone_share(g: TeamGame, role: Role, (from, to): (Millis, Millis)) -> ZoneShare {
    let pid = g.m.participant(g.side, role).id;
    let mut s = ZoneShare::default();
    let mut n = 0usize;
    for t in (from..to.min(g.m.duration)).step_by(STEP_MS as usize) {
        let Some(p) = g.m.position_at(pid, t) else { continue };
        n += 1;
        match zone(p) {
            Zone::TopLane => s.top += 1.0,
            Zone::MidLane => s.mid += 1.0,
            Zone::BotLane => s.bot += 1.0,
            Zone::River => s.river += 1.0,
            Zone::BlueJungle | Zone::RedJungle => s.jungle += 1.0,
            Zone::BlueBase | Zone::RedBase => s.base += 1.0,
        }
    }
    let k = if n == 0 { 0.0 } else { 1.0 / n as f32 };
    ZoneShare { top: s.top * k, mid: s.mid * k, bot: s.bot * k, jungle: s.jungle * k, river: s.river * k, base: s.base * k }
}

fn add(a: &mut ZoneShare, b: ZoneShare, w: f32) {
    a.top += b.top * w;
    a.mid += b.mid * w;
    a.bot += b.bot * w;
    a.jungle += b.jungle * w;
    a.river += b.river * w;
    a.base += b.base * w;
}

pub fn analyze(games: &[TeamGame]) -> LaneReport {
    let mut r = LaneReport { games: games.len(), ..Default::default() };
    let w = if games.is_empty() { 0.0 } else { 1.0 / games.len() as f32 };
    let mut mid_games = 0;
    let mut mid_game = ZoneShare::default();
    for &g in games {
        let early = zone_share(g, Role::Bot, EARLY);
        add(&mut r.adc_early, early, w);
        if early.top > LANE_SWAP_SHARE {
            r.lane_swap_games.push(g.m.match_id.clone());
        }
        if g.m.duration > MID_GAME.0 {
            mid_games += 1;
            let mid = zone_share(g, Role::Bot, MID_GAME);
            add(&mut mid_game, mid, 1.0);
            if mid.mid > ADC_MID_SHARE {
                r.adc_mid_games.push(g.m.match_id.clone());
            }
        }
    }
    // Games that ended before do not count: the shares add up to one.
    add(&mut r.adc_mid_game, mid_game, if mid_games > 0 { 1.0 / mid_games as f32 } else { 0.0 });
    r.lane_swap_rate = rate(r.lane_swap_games.len(), games.len());
    r.adc_mid_rate = rate(r.adc_mid_games.len(), mid_games);
    r
}
