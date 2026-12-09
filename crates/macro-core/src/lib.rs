//! MacroCore — spatial and temporal pattern extraction from match timelines.
//!
//! The analyses take the games of one team (`team_games`), on whichever side it played them;
//! `team_profile` takes the full match list and a team name.

pub mod baseline;
pub mod heatmap;
pub mod jungle;
pub mod lanes;
pub mod profile;
pub mod split;

use argus_domain::{Coord, MatchTimeline, Millis, Side};
use serde::Serialize;

pub use profile::{BanUse, PlayerUse, TeamProfile, Tendency, team_profile};

#[derive(Clone, Copy)]
pub struct TeamGame<'a> {
    pub m: &'a MatchTimeline,
    pub side: Side,
}

pub fn team_games<'a>(matches: &'a [MatchTimeline], team: &str) -> Vec<TeamGame<'a>> {
    matches
        .iter()
        .filter_map(|m| m.side_of(team).map(|side| TeamGame { m, side }))
        .collect()
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct TeamCount {
    pub team: String,
    pub games: usize,
}

/// Every team in the dataset, most games first.
pub fn teams(matches: &[MatchTimeline]) -> Vec<TeamCount> {
    let mut out: Vec<TeamCount> = Vec::new();
    for m in matches {
        for name in &m.teams {
            match out.iter_mut().find(|t| t.team.eq_ignore_ascii_case(name)) {
                Some(t) => t.games += 1,
                None => out.push(TeamCount { team: name.clone(), games: 1 }),
            }
        }
    }
    out.sort_by(|a, b| b.games.cmp(&a.games).then_with(|| a.team.cmp(&b.team)));
    out
}

/// Interpolated positions at a fixed step over `[from, to]` inclusive.
pub fn resample(m: &MatchTimeline, pid: u8, from: Millis, to: Millis, step: Millis) -> Vec<Coord> {
    let to = to.min(m.duration);
    (from..=to).step_by(step as usize).filter_map(|t| m.position_at(pid, t)).collect()
}

pub(crate) fn rate(n: usize, d: usize) -> f32 {
    if d == 0 { 0.0 } else { n as f32 / d as f32 }
}

pub(crate) fn centroid(points: &[Coord]) -> Coord {
    let n = points.len().max(1) as f32;
    let (sx, sy) = points.iter().fold((0.0, 0.0), |(x, y), p| (x + p.x, y + p.y));
    Coord::new(sx / n, sy / n)
}
