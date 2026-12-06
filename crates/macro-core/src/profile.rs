//! Team profile: every analysis plus a compact tendency vector that the
//! draft engine consumes (the closed loop between the two engines).

use crate::heatmap::{CELLS, VisionReport, WINDOW_MS, objective_vision};
use crate::jungle::{self, JungleReport};
use crate::lanes::{self, LaneReport};
use crate::split::{self, SplitReport};
use crate::{rate, team_games};
use argus_domain::{MatchTimeline, Monster, Role};
use serde::{Deserialize, Serialize};

/// First lane visit at or before this counts as an early gank.
pub const EARLY_GANK_S: f32 = 270.0;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Tendency {
    pub team: String,
    pub games: usize,
    pub invade_rate: f32,
    pub topside_start_rate: f32,
    pub early_gank_rate: f32,
    /// Share of games whose first gank went top / mid / bot.
    pub gank_share: [f32; 3],
    pub mean_first_gank_s: f32,
    pub dragon_wards_per_window: f32,
    pub lane_swap_rate: f32,
    pub adc_mid_rate: f32,
    pub split_131: f32,
    pub split_14: f32,
    pub grouped: f32,
    /// 0..1 composite of invades, early ganks and pre-objective vision.
    pub early_aggression: f32,
    /// False when positions are too sparse (e.g. Riot 60 s frames) to see ganks:
    /// QA measured 48 % first-gank-lane accuracy there, so gank-derived fields are
    /// left out of `early_aggression` and must not drive the draft.
    pub ganks_reliable: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct ChampionUse {
    pub champion: String,
    pub role: Role,
    pub games: usize,
}

#[derive(Serialize, Clone, Debug)]
pub struct TeamProfile {
    pub team: String,
    pub games: usize,
    pub blue_games: usize,
    pub red_games: usize,
    pub jungle: JungleReport,
    pub lanes: LaneReport,
    pub split: SplitReport,
    pub dragon_vision: VisionReport,
    pub tendency: Tendency,
    pub champion_pool: Vec<ChampionUse>,
}

pub fn team_profile(matches: &[MatchTimeline], team: &str) -> Option<TeamProfile> {
    let games = team_games(matches, team);
    if games.is_empty() {
        return None;
    }
    let name = games[0].m.teams[games[0].side.index()].clone();
    let jungle = jungle::analyze(&games);
    let lanes = lanes::analyze(&games);
    let split = split::analyze(&games);
    let mut scratch = vec![0.0f32; CELLS];
    let dragon_vision = objective_vision(&games, Some(Monster::Dragon), WINDOW_MS, &mut scratch);

    let n = games.len();
    let early = jungle
        .per_game
        .iter()
        .filter(|p| p.first_lane_ms.is_some_and(|t| t as f32 / 1000.0 <= EARLY_GANK_S))
        .count();
    let ganks: usize = jungle.first_gank.iter().sum();
    let mean_first_gank_s = if ganks == 0 {
        0.0
    } else {
        (0..3).map(|i| jungle.mean_first_gank_s[i] * jungle.first_gank[i] as f32).sum::<f32>() / ganks as f32
    };
    let invade_rate = rate(jungle.invades, n);
    let early_gank_rate = rate(early, n);
    let dragon_wards_per_window = dragon_vision.wards_per_window;
    let ganks_reliable = !jungle.low_resolution;
    let vision_term = (dragon_wards_per_window / 8.0).min(1.0);
    let early_aggression = if ganks_reliable {
        0.4 * invade_rate + 0.4 * early_gank_rate + 0.2 * vision_term
    } else {
        (0.4 * invade_rate + 0.2 * vision_term) / 0.6
    }
    .clamp(0.0, 1.0);
    let tendency = Tendency {
        team: name.clone(),
        games: n,
        invade_rate,
        topside_start_rate: rate(jungle.topside, jungle.topside + jungle.botside),
        early_gank_rate,
        gank_share: std::array::from_fn(|i| rate(jungle.first_gank[i], n)),
        mean_first_gank_s,
        dragon_wards_per_window,
        lane_swap_rate: lanes.lane_swap_rate,
        adc_mid_rate: lanes.adc_mid_rate,
        split_131: split.one_three_one,
        split_14: split.one_four,
        grouped: split.grouped,
        early_aggression,
        ganks_reliable,
    };

    let mut pool: Vec<ChampionUse> = Vec::new();
    for g in &games {
        for p in g.m.members(g.side) {
            match pool.iter_mut().find(|c| c.champion == p.champion && c.role == p.role) {
                Some(c) => c.games += 1,
                None => pool.push(ChampionUse { champion: p.champion.clone(), role: p.role, games: 1 }),
            }
        }
    }
    pool.sort_by(|a, b| b.games.cmp(&a.games).then(a.role.cmp(&b.role)).then_with(|| a.champion.cmp(&b.champion)));

    Some(TeamProfile {
        team: name,
        games: n,
        blue_games: games.iter().filter(|g| g.side == argus_domain::Side::Blue).count(),
        red_games: games.iter().filter(|g| g.side == argus_domain::Side::Red).count(),
        jungle,
        lanes,
        split,
        dragon_vision,
        tendency,
        champion_pool: pool,
    })
}
