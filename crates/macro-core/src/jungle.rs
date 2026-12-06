//! Early jungle pathing (0:00–4:00), level-1 invades and first gank.

use crate::{TeamGame, rate, resample};
use argus_domain::{Camp, Coord, Half, Lane, Millis, Role, Side, camp_sites, zone};
use serde::Serialize;

pub const PATH_STEP_MS: Millis = 5_000;
pub const PATH_END_MS: Millis = 240_000;
/// Camps spawn at 1:30; jungler positions before this are invade/defence, not the clear.
pub const CLEAR_FROM_MS: Millis = 80_000;
/// Camp detection runs past the 4:00 drawing window: after a level-1 invade plus an
/// early gank the third camp of the clear is often taken around 4:00–5:00 (found by QA).
pub const CLEAR_END_MS: Millis = 330_000;
pub const CAMP_RADIUS: f32 = 900.0;
/// Consecutive 5 s samples at a camp that count as clearing it (walking past is shorter).
pub const CAMP_MIN_SAMPLES: usize = 3;
pub const INVADE_DEADLINE_MS: Millis = 75_000;
/// How far past the river centre line counts as being in the enemy jungle.
pub const INVADE_DEPTH: f32 = 700.0;
pub const INVADE_MIN_PLAYERS: usize = 3;
pub const GANK_FROM_MS: Millis = 150_000;
pub const GANK_TO_MS: Millis = 480_000;
pub const GANK_MIN_SAMPLES: usize = 3;
/// Above this sample spacing, 5 s pathing is mostly interpolation.
pub const LOW_RES_MS: Millis = 10_000;

#[derive(Serialize, Clone, Debug)]
pub struct GamePath {
    pub match_id: String,
    pub side: Side,
    /// Camp labels in clear order; camps of the other team are prefixed `enemy `.
    pub camps: Vec<String>,
    pub start_half: Option<Half>,
    pub invaded: bool,
    pub first_lane: Option<Lane>,
    pub first_lane_ms: Option<Millis>,
    /// Jungler position every 5 s from 0:00 to 4:00.
    pub track: Vec<Coord>,
}

#[derive(Serialize, Clone, Debug)]
pub struct PathCluster {
    pub side: Side,
    pub signature: String,
    pub start_half: Option<Half>,
    pub count: usize,
    pub share: f32,
    pub games: Vec<String>,
    /// Track of the cluster's medoid game — a real path, unlike a per-timestep
    /// average, which invents routes nobody walked when members differ in timing.
    pub track: Vec<Coord>,
    pub medoid_game: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct JungleReport {
    pub games: usize,
    pub topside: usize,
    pub botside: usize,
    pub unknown_start: usize,
    pub invades: usize,
    /// First lane visit per lane (top, mid, bot) in `[2:30, 8:00]`.
    pub first_gank: [usize; 3],
    pub no_gank: usize,
    pub mean_first_gank_s: [f32; 3],
    pub clusters: Vec<PathCluster>,
    pub per_game: Vec<GamePath>,
    /// Worst (largest) median sample spacing among the games.
    pub sample_interval_ms: Millis,
    pub low_resolution: bool,
}

/// Camp clear order from a 5 s track.
fn camp_sequence(track: &[Coord]) -> Vec<(Camp, Option<Side>)> {
    let sites = camp_sites();
    let nearest = |p: Coord| {
        sites
            .iter()
            .filter(|s| s.pos.dist2(p) <= CAMP_RADIUS * CAMP_RADIUS)
            .min_by(|a, b| a.pos.dist2(p).total_cmp(&b.pos.dist2(p)))
            .map(|s| (s.camp, s.owner))
    };
    let mut seq: Vec<(Camp, Option<Side>)> = Vec::new();
    let mut run: Option<((Camp, Option<Side>), usize)> = None;
    for &p in track {
        let here = nearest(p);
        run = match (run, here) {
            (Some((c, n)), Some(h)) if c == h => Some((c, n + 1)),
            (_, Some(h)) => Some((h, 1)),
            (_, None) => None,
        };
        if let Some((c, n)) = run {
            // Camps take 2:15 to respawn, so within 4:00 each is cleared once.
            if n == CAMP_MIN_SAMPLES && !seq.contains(&c) {
                seq.push(c);
            }
        }
    }
    seq
}

fn label(c: (Camp, Option<Side>), side: Side) -> String {
    match c.1 {
        Some(owner) if owner != side => format!("enemy {}", c.0.name()),
        _ => c.0.name().to_string(),
    }
}

pub fn analyze_game(g: TeamGame) -> GamePath {
    let jg = g.m.participant(g.side, Role::Jungle).id;
    let track = resample(g.m, jg, 0, PATH_END_MS, PATH_STEP_MS);
    let clear = resample(g.m, jg, CLEAR_FROM_MS, CLEAR_END_MS, PATH_STEP_MS);
    let seq = camp_sequence(&clear);
    let start_half = seq
        .iter()
        .find(|(_, owner)| *owner == Some(g.side))
        .map(|(camp, owner)| camp.half(owner.unwrap_or(g.side)));

    let invaded = (0..=INVADE_DEADLINE_MS).step_by(PATH_STEP_MS as usize).any(|t| {
        g.m.members(g.side)
            .iter()
            .filter_map(|p| g.m.position_at(p.id, t))
            .filter(|&pos| g.side.enemy_depth(pos) > INVADE_DEPTH)
            .count()
            >= INVADE_MIN_PLAYERS
    });

    let mut first_lane = None;
    let mut run: Option<(Lane, usize, Millis)> = None;
    for t in (GANK_FROM_MS..=GANK_TO_MS.min(g.m.duration)).step_by(PATH_STEP_MS as usize) {
        let Some(p) = g.m.position_at(jg, t) else { break };
        let lane = zone(p).lane().filter(|l| p.dist(l.focus()) <= l.focus_radius());
        run = match (run, lane) {
            (Some((l, n, t0)), Some(h)) if l == h => Some((l, n + 1, t0)),
            (_, Some(h)) => Some((h, 1, t)),
            (_, None) => None,
        };
        if let Some((l, n, t0)) = run
            && n >= GANK_MIN_SAMPLES {
                first_lane = Some((l, t0));
                break;
            }
    }

    GamePath {
        match_id: g.m.match_id.clone(),
        side: g.side,
        camps: seq.iter().map(|&c| label(c, g.side)).collect(),
        start_half,
        invaded,
        first_lane: first_lane.map(|f| f.0),
        first_lane_ms: first_lane.map(|f| f.1),
        track,
    }
}

pub fn analyze(games: &[TeamGame]) -> JungleReport {
    let per_game: Vec<GamePath> = games.iter().map(|&g| analyze_game(g)).collect();
    let mut r = JungleReport { games: games.len(), ..Default::default() };
    let mut gank_time = [0.0f32; 3];
    for p in &per_game {
        match p.start_half {
            Some(Half::Top) => r.topside += 1,
            Some(Half::Bot) => r.botside += 1,
            None => r.unknown_start += 1,
        }
        r.invades += p.invaded as usize;
        match (p.first_lane, p.first_lane_ms) {
            (Some(l), Some(t)) => {
                r.first_gank[l.index()] += 1;
                gank_time[l.index()] += t as f32 / 1000.0;
            }
            _ => r.no_gank += 1,
        }
    }
    for i in 0..3 {
        if r.first_gank[i] > 0 {
            r.mean_first_gank_s[i] = gank_time[i] / r.first_gank[i] as f32;
        }
    }

    // Clusters are per side: the same camp order is a different map half on blue vs red.
    let mut clusters: Vec<PathCluster> = Vec::new();
    for p in &per_game {
        let signature = if p.camps.is_empty() { "(no clear detected)".to_string() } else { p.camps.iter().take(3).cloned().collect::<Vec<_>>().join(" › ") };
        match clusters.iter_mut().find(|c| c.side == p.side && c.signature == signature) {
            Some(c) => {
                c.count += 1;
                c.games.push(p.match_id.clone());
            }
            None => clusters.push(PathCluster {
                side: p.side,
                signature,
                start_half: p.start_half,
                count: 1,
                share: 0.0,
                games: vec![p.match_id.clone()],
                track: Vec::new(),
                medoid_game: String::new(),
            }),
        }
    }
    for c in &mut clusters {
        c.share = rate(c.count, per_game.len());
        let members: Vec<&GamePath> = per_game.iter().filter(|p| c.games.contains(&p.match_id) && p.side == c.side).collect();
        let dist = |a: &GamePath, b: &GamePath| a.track.iter().zip(&b.track).map(|(p, q)| p.dist(*q)).sum::<f32>();
        if let Some(medoid) = members.iter().min_by(|a, b| {
            let da: f32 = members.iter().map(|m| dist(a, m)).sum();
            let db: f32 = members.iter().map(|m| dist(b, m)).sum();
            da.total_cmp(&db)
        }) {
            c.track = medoid.track.clone();
            c.medoid_game = medoid.match_id.clone();
        }
    }
    clusters.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.signature.cmp(&b.signature)));
    r.clusters = clusters;
    r.sample_interval_ms = games.iter().map(|g| g.m.sample_interval_ms()).max().unwrap_or(0);
    r.low_resolution = r.sample_interval_ms > LOW_RES_MS;
    r.per_game = per_game;
    r
}
