//! Team profile: every analysis plus a compact tendency vector that the
//! draft engine consumes (the closed loop between the two engines).

use crate::baseline::{Baseline, Place, Trait};
use crate::heatmap::{CELLS, VisionReport, WINDOW_MS, objective_vision};
use crate::jungle::{self, GamePath, JungleReport};
use crate::lanes::{self, LaneReport};
use crate::split::{self, SplitReport};
use crate::{TeamGame, rate, team_games};
use argus_domain::{EventKind, Half, MatchTimeline, Monster, Role};
use serde::{Deserialize, Serialize};

/// First lane visit at or before this counts as an early gank.
pub const EARLY_GANK_MS: u32 = 180_000; // after the first camps spawn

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
    /// 0..1. With a league to compare with: how much more than the average professional team the jungler is in the
    /// enemy's half and the game is fought early (0 = average or less). Without: a composite of
    /// invades, early ganks and pre-objective vision.
    pub early_aggression: f32,
    /// 1-3-1 and 1-4 on the same scale as `early_aggression`, if there is a league to compare with.
    #[serde(default)]
    pub split_index: Option<[f32; 2]>,
    /// Kills of both teams before 10:00, per game.
    #[serde(default)]
    pub early_kills: f32,
    /// Share of 2:00-14:00 the jungler spends in the enemy's half.
    #[serde(default)]
    pub enemy_jungle: f32,
    /// False when positions are too sparse (e.g. Riot 60 s frames) to see ganks:
    /// QA measured 48 % first-gank-lane accuracy there, so gank-derived fields are
    /// left out of `early_aggression` and must not drive the draft.
    pub ganks_reliable: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct ChampionUse {
    pub champion: String,
    pub role: Role,
    pub player: String,
    pub games: usize,
}

/// How often a team banned a champion, or had it banned against it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct BanUse {
    pub champion: String,
    pub games: usize,
}

/// Somebody who has missed this many games in a row is shown as a former player.
pub const RECENT_GAMES: usize = 5;

/// Who has played a role, and in how many of the games.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PlayerUse {
    pub player: String,
    pub role: Role,
    pub games: usize,
    /// In one of the team's last games (`RECENT_GAMES`), in any role.
    pub recent: bool,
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
    /// By role, present players first.
    pub roster: Vec<PlayerUse>,
    /// Games whose draft is known (GRID records it; Riot files and the samples do not).
    pub drafts: usize,
    /// Champions the team banned, most often first; and those its opponents banned against it.
    pub bans: Vec<BanUse>,
    pub bans_against: Vec<BanUse>,
    /// Season(s) the team is compared with, e.g. `2026` or `2025/2026`; `None` for games of unknown patches (synthetic ones).
    pub league_season: Option<String>,
    pub vs_league: Vec<Place>,
}

/// How strongly a distance from the average (in standard deviations between teams) moves the draft: the
/// most extreme teams of a season (about 2) get half of the effect a planted synthetic style had.
const INDEX_PER_SD: f32 = 0.3;
/// Control wards are about this share of all wards placed before dragons (Riot files of 35 tournament games).
pub const CONTROL_WARD_SHARE: f32 = 0.33;

/// The figures the league is compared by, of any set of games.
/// `paths`: the jungle paths of these games, from the analysis of all games of the team (it is per game, so a season needs no second one).
fn traits(games: &[TeamGame], paths: &[&GamePath], split: &SplitReport) -> [Option<f32>; 8] {
    let n = games.len().max(1) as f32;
    let starts = |h: Half| paths.iter().filter(|p| p.start_half == Some(h)).count();
    let (topside, known) = (starts(Half::Top), starts(Half::Top) + starts(Half::Bot));
    let vision = objective_vision(games, None, WINDOW_MS, &mut vec![0.0f32; CELLS]);
    Trait::ALL.map(|t| match t {
        Trait::TopsideStart => (known > 0).then(|| rate(topside, known)),
        Trait::EnemyJungle => Some(paths.iter().map(|p| p.enemy_jungle).sum::<f32>() / n),
        Trait::EarlyKills => Some(early_kills(games)),
        Trait::ObjectiveVision => vision.control_only.then_some(vision.wards_per_window),
        Trait::SideLanes => Some(split.side_lane_occupancy),
        Trait::OneThreeOne => Some(split.one_three_one),
        Trait::OneFour => Some(split.one_four),
        Trait::Grouped => Some(split.grouped),
    })
}

/// Kills of both teams before 10:00, per game.
fn early_kills(games: &[TeamGame]) -> f32 {
    games.iter().map(|g| g.m.events.iter().filter(|e| e.t < 600_000 && matches!(e.kind, EventKind::ChampionKill { .. })).count()).sum::<usize>() as f32 / games.len().max(1) as f32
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
        .zip(&games)
        .filter(|(p, g)| p.first_lane_ms.is_some_and(|t| t <= g.m.timers().camps + EARLY_GANK_MS))
        .count();
    let ganks: usize = jungle.first_gank.iter().sum();
    let mean_first_gank_s = if ganks == 0 {
        0.0
    } else {
        (0..3).map(|i| jungle.mean_first_gank_s[i] * jungle.first_gank[i] as f32).sum::<f32>() / ganks as f32
    };
    let invade_rate = rate(jungle.invades, n);
    let early_gank_rate = rate(early, n);
    // All wards, also where only the control wards are known: the models downstream think in those.
    let dragon_wards_per_window = dragon_vision.wards_per_window / if dragon_vision.control_only { CONTROL_WARD_SHARE } else { 1.0 };
    let enemy_jungle = jungle.per_game.iter().map(|p| p.enemy_jungle).sum::<f32>() / n as f32;
    let early_kills = early_kills(&games);
    let ganks_reliable = !jungle.low_resolution;
    let vision_term = (dragon_wards_per_window / 8.0).min(1.0);
    let early_aggression = if ganks_reliable {
        0.4 * invade_rate + 0.4 * early_gank_rate + 0.2 * vision_term
    } else {
        (0.4 * invade_rate + 0.2 * vision_term) / 0.6
    }
    .clamp(0.0, 1.0);
    // Sparse positions are read differently, so only dense sources (GRID) are placed; the baselines were measured on them.
    // What is normal changes from year to year (wards fell by a third), so every season's games are held against their own.
    let mut by_season: Vec<(&Baseline, Vec<TeamGame>, Vec<&GamePath>)> = Vec::new();
    for (&g, path) in games.iter().zip(&jungle.per_game) {
        if let Some(b) = Baseline::for_patch(&g.m.info.patch) {
            match by_season.iter_mut().find(|(x, _, _)| x.season == b.season) {
                Some((_, list, paths)) => (list.push(g), paths.push(path)).1,
                None => by_season.push((b, vec![g], vec![path])),
            }
        }
    }
    by_season.sort_by_key(|(b, _, _)| b.season);
    let compared = !jungle.low_resolution && by_season.iter().map(|(_, g, _)| g.len()).sum::<usize>() == n;
    let vs_league: Vec<Place> = if compared {
        let all = traits(&games, &jungle.per_game.iter().collect::<Vec<_>>(), &split);
        let parts: Vec<(&Baseline, usize, [Option<f32>; 8])> = match &by_season[..] {
            [(b, g, _)] => vec![(*b, g.len(), all)],
            many => many.iter().map(|(b, g, paths)| (*b, g.len(), traits(g, paths, &split::analyze(g)))).collect(),
        };
        Trait::ALL.iter().enumerate().filter_map(|(i, &t)| Place::among(t, all[i]?, &parts.iter().filter_map(|(b, n, v)| Some((b.norm(t), *n, v[i]?))).collect::<Vec<_>>())).collect()
    } else {
        Vec::new()
    };
    let league_season = compared.then(|| by_season.iter().map(|(b, _, _)| b.season.to_string()).collect::<Vec<_>>().join("/"));
    let z = |t: Trait| vs_league.iter().find(|p| p.code == t).map(|p| p.z).unwrap_or(0.0);
    let index = |z: f32| (INDEX_PER_SD * z).clamp(0.0, 1.0);
    let early_aggression = if compared { index(0.6 * z(Trait::EnemyJungle) + 0.4 * z(Trait::EarlyKills)) } else { early_aggression };
    let split_index = compared.then(|| [index(z(Trait::OneThreeOne)), index(z(Trait::OneFour))]);
    let tendency = Tendency {
        team: name.clone(),
        games: n,
        invade_rate,
        // Nothing seen is no habit, neither for one side nor for the other.
        topside_start_rate: if jungle.topside + jungle.botside == 0 { 0.5 } else { rate(jungle.topside, jungle.topside + jungle.botside) },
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
        split_index,
        early_kills,
        enemy_jungle,
        ganks_reliable,
    };

    // Who plays at present? Without dates nobody can tell, and nobody is called a former player.
    let dated = games.iter().all(|g| !g.m.info.date.is_empty());
    let mut newest: Vec<&TeamGame> = games.iter().collect();
    newest.sort_by(|a, b| b.m.info.date.cmp(&a.m.info.date));
    newest.truncate(if dated { RECENT_GAMES } else { n });
    let recent = |player: &str| newest.iter().any(|g| g.m.members(g.side).iter().any(|p| p.player.eq_ignore_ascii_case(player)));
    let mut pool: Vec<ChampionUse> = Vec::new();
    let mut roster: Vec<PlayerUse> = Vec::new();
    for g in &games {
        for p in g.m.members(g.side) {
            match pool.iter_mut().find(|c| c.champion == p.champion && c.role == p.role && c.player.eq_ignore_ascii_case(&p.player)) {
                Some(c) => c.games += 1,
                None => pool.push(ChampionUse { champion: p.champion.clone(), role: p.role, player: p.player.clone(), games: 1 }),
            }
            match roster.iter_mut().find(|x| x.role == p.role && x.player.eq_ignore_ascii_case(&p.player)) {
                Some(x) => x.games += 1,
                None => roster.push(PlayerUse { player: p.player.clone(), role: p.role, games: 1, recent: recent(&p.player) }),
            }
        }
    }
    pool.sort_by(|a, b| b.games.cmp(&a.games).then(a.role.cmp(&b.role)).then_with(|| a.champion.cmp(&b.champion)).then_with(|| a.player.cmp(&b.player)));
    let (mut drafts, mut bans, mut against) = (0, Vec::<BanUse>::new(), Vec::<BanUse>::new());
    for g in games.iter().filter(|g| !g.m.info.draft.is_empty()) {
        drafts += 1;
        for d in g.m.info.draft.iter().filter(|d| d.ban && !d.champion.is_empty()) {
            let list = if d.side == g.side { &mut bans } else { &mut against };
            match list.iter_mut().find(|b| b.champion == d.champion) {
                Some(b) => b.games += 1,
                None => list.push(BanUse { champion: d.champion.clone(), games: 1 }),
            }
        }
    }
    for list in [&mut bans, &mut against] {
        list.sort_by(|a, b| b.games.cmp(&a.games).then_with(|| a.champion.cmp(&b.champion)));
    }
    roster.sort_by(|a, b| a.role.cmp(&b.role).then(b.recent.cmp(&a.recent)).then(b.games.cmp(&a.games)).then_with(|| a.player.cmp(&b.player)));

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
        roster,
        drafts,
        bans,
        bans_against: against,
        league_season,
        vs_league,
    })
}
