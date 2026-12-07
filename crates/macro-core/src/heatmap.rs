//! Density matrices on a 64×64 grid, row 0 = top of the map (high y),
//! so the buffer can be blitted to a canvas without flipping.

use crate::{TeamGame, rate};
use argus_domain::rules::objective_spawns;
use argus_domain::{Coord, EventKind, MAP_SIZE, Millis, Monster, Role, WardKind};
use serde::Serialize;

pub const GRID: usize = 64;
pub const CELLS: usize = GRID * GRID;
pub const WINDOW_MS: Millis = 60_000;
pub const NEAR_PIT: f32 = 3_000.0;

pub fn cell_of(c: Coord) -> usize {
    let gx = ((c.x / MAP_SIZE) * GRID as f32).clamp(0.0, (GRID - 1) as f32) as usize;
    let gy = ((c.y / MAP_SIZE) * GRID as f32).clamp(0.0, (GRID - 1) as f32) as usize;
    (GRID - 1 - gy) * GRID + gx
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct GameVision {
    pub match_id: String,
    pub windows: usize,
    pub wards: usize,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct VisionReport {
    /// `None` = all objectives.
    pub monster: Option<Monster>,
    pub window_s: u32,
    pub windows: usize,
    pub wards: usize,
    pub wards_per_window: f32,
    /// Share of window wards placed within 3000 units of the objective pit.
    pub near_pit_share: f32,
    pub control_share: f32,
    /// Wards whose position was estimated from the placer (Riot data).
    pub estimated_positions: usize,
    /// The source knows control wards only (GRID), so counts cannot be compared with other sources.
    pub control_only: bool,
    /// Highest cell value (wards per window) — for colour scaling.
    pub peak: f32,
    pub per_game: Vec<GameVision>,
}

/// Wards a team placed in `[spawn - window, spawn)` before each objective spawn.
/// `grid` (len [`CELLS`]) receives wards-per-window per cell.
pub fn objective_vision(games: &[TeamGame], monster: Option<Monster>, window_ms: Millis, grid: &mut [f32]) -> VisionReport {
    assert_eq!(grid.len(), CELLS);
    grid.fill(0.0);
    let mut r = VisionReport { monster, window_s: window_ms / 1000, ..Default::default() };
    r.control_only = !games.is_empty() && games.iter().all(|g| g.m.info.control_wards_only);
    let (mut near, mut control) = (0usize, 0usize);
    for g in games {
        let spawns: Vec<(Monster, Millis)> = objective_spawns(g.m).into_iter().filter(|(m, _)| monster.is_none_or(|x| x == *m)).collect();
        let mut gv = GameVision { match_id: g.m.match_id.clone(), windows: spawns.len(), wards: 0 };
        for &(mon, spawn) in &spawns {
            let from = spawn.saturating_sub(window_ms);
            let start = g.m.events.partition_point(|e| e.t < from);
            for e in g.m.events[start..].iter().take_while(|e| e.t < spawn) {
                let EventKind::WardPlaced { ward, pos_estimated } = e.kind else { continue };
                if e.side != Some(g.side) {
                    continue;
                }
                gv.wards += 1;
                r.estimated_positions += pos_estimated as usize;
                control += (ward == WardKind::Control) as usize;
                if let Some(p) = e.pos {
                    grid[cell_of(p)] += 1.0;
                    near += (p.dist(mon.pit()) <= NEAR_PIT) as usize;
                }
            }
        }
        r.windows += gv.windows;
        r.wards += gv.wards;
        r.per_game.push(gv);
    }
    if r.windows > 0 {
        let k = 1.0 / r.windows as f32;
        grid.iter_mut().for_each(|v| *v *= k);
    }
    r.wards_per_window = rate(r.wards, r.windows);
    r.near_pit_share = rate(near, r.wards);
    r.control_share = rate(control, r.wards);
    r.peak = grid.iter().copied().fold(0.0, f32::max);
    r
}

/// Where one role spends `[from, to)`, sampled every `step` ms. Cells hold the
/// share of samples, so the grid sums to 1. Returns the number of samples.
pub fn position_density(games: &[TeamGame], role: Role, from: Millis, to: Millis, step: Millis, grid: &mut [f32]) -> usize {
    assert_eq!(grid.len(), CELLS);
    grid.fill(0.0);
    let mut n = 0usize;
    for g in games {
        let pid = g.m.participant(g.side, role).id;
        for t in (from..to.min(g.m.duration)).step_by(step as usize) {
            if let Some(p) = g.m.position_at(pid, t) {
                grid[cell_of(p)] += 1.0;
                n += 1;
            }
        }
    }
    if n > 0 {
        let k = 1.0 / n as f32;
        grid.iter_mut().for_each(|v| *v *= k);
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cells_map_top_left_to_row_zero() {
        assert_eq!(cell_of(Coord::new(0.0, MAP_SIZE)), 0);
        assert_eq!(cell_of(Coord::new(MAP_SIZE, 0.0)), CELLS - 1);
        assert_eq!(cell_of(Coord::new(-50.0, -50.0)), (GRID - 1) * GRID);
    }
}
