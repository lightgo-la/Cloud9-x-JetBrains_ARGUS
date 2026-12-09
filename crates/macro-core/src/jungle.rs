//! Early jungle pathing (0:00–4:00), level-1 invades and first gank.

use crate::{TeamGame, rate, resample};
use argus_domain::{Camp, Coord, EventKind, Half, Lane, Millis, Role, Side, camp_sites, zone};
use serde::Serialize;

pub const PATH_STEP_MS: Millis = 5_000;
pub const PATH_END_MS: Millis = 240_000;
/// All windows below are relative to the first camp spawn of the game's patch; before it, the jungler
/// invades, defends or waits. Camp detection runs past the drawing window: after a level-1 invade plus an early gank the
/// third camp of the clear is taken late (found by QA).
pub const CLEAR_MS: Millis = 240_000;
pub const CAMP_RADIUS: f32 = 900.0;
/// Consecutive 5 s samples at a camp that count as clearing it (walking past is shorter). With 2, the
/// sequence holds 96 % of the camps where real junglers reached levels 3 and 4; with 3, 83 % (GRID data).
pub const CAMP_MIN_SAMPLES: usize = 2;
pub const INVADE_LEAD_MS: Millis = 10_000;
/// How far past the river centre line counts as being in the enemy jungle.
pub const INVADE_DEPTH: f32 = 700.0;
pub const INVADE_MIN_PLAYERS: usize = 3;
pub const GANK_AFTER_MS: Millis = 60_000;
pub const GANK_TO_MS: Millis = 480_000;
/// A gank is the jungler coming this close to an enemy laner who stands in a lane. Of the lane kills real
/// junglers took part in, 89 % fall into such a contact (held-out half of 1,738 GRID games); waiting near the middle of
/// the lane for 15 s, the rule before, found 27 %.
pub const GANK_REACH: f32 = 1_200.0;
/// Above this sample spacing, 5 s pathing is mostly interpolation.
pub const LOW_RES_MS: Millis = 10_000;
/// The first camp is where the jungler was shortly before level 2, if the source reports levels: at level 2 itself the
/// jungler is already on the way to the neighbouring camp. Chosen on 11 games that Riot's files show at 1:00, checked on 19 others:
/// right camp in 32 of 37 cases, right half of the map in 36.
pub const LEVEL_2_LEAD_MS: Millis = 8_000;
/// Otherwise it is read in the first real sample of this window after the camps spawned (compared with the level mark in 3,475 GRID
/// team games: see `argus-qa grid`). With sparse frames (Riot: 60 s) the window is wider, and nothing later is called a camp of the clear: three
/// camps die between two frames.
pub const START_WINDOW_MS: (Millis, Millis) = (0, 25_000);
pub const SPARSE_START_WINDOW_MS: (Millis, Millis) = (0, 35_000);
pub const DENSE_START_SAMPLES: usize = 5;
pub const START_CAMP_RADIUS: f32 = 1_300.0;

#[derive(Serialize, Clone, Debug)]
pub struct GamePath {
    pub match_id: String,
    pub opponent: String,
    /// ISO date (and time); empty if the source has none.
    pub date: String,
    pub won: Option<bool>,
    pub side: Side,
    /// Camp labels in clear order; camps of the other team are prefixed `enemy `.
    pub camps: Vec<String>,
    pub start_half: Option<Half>,
    pub invaded: bool,
    pub first_lane: Option<Lane>,
    pub first_lane_ms: Option<Millis>,
    /// Share of 2:00-14:00 the jungler spends in the enemy's half.
    pub enemy_jungle: f32,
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
    /// First lane visit per lane (top, mid, bot), from a minute after the camps spawn until 8:00.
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

/// The camp the jungler starts at.
fn start_camp(g: TeamGame, jg: u8, sparse: bool) -> Option<(Camp, Option<Side>)> {
    let camps = g.m.timers().camps;
    let nearest = |pos: Coord| {
        let sites = camp_sites();
        let site = sites.iter().filter(|c| c.owner.is_some() && c.pos.dist(pos) <= START_CAMP_RADIUS).min_by(|a, b| a.pos.dist2(pos).total_cmp(&b.pos.dist2(pos)))?;
        Some((site.camp, site.owner))
    };
    let level_2 = g.m.events.iter().find(|e| e.participant == Some(jg) && matches!(e.kind, EventKind::LevelUp { level: 2 })).map(|e| e.t);
    if let Some(camp) = level_2.and_then(|t| g.m.position_at(jg, t.saturating_sub(LEVEL_2_LEAD_MS))).and_then(nearest) {
        return Some(camp);
    }
    let (from, to) = if sparse { SPARSE_START_WINDOW_MS } else { START_WINDOW_MS };
    let seen = || g.m.tracks[jg as usize].iter().filter(move |s| s.t >= camps + from && s.t <= camps + to);
    // Enough samples to see where the jungler stays: the dwell rule of `camp_sequence` is better then,
    // because it ignores a camp that is only passed on the way back from an invade.
    if seen().count() >= DENSE_START_SAMPLES {
        return None;
    }
    seen().find_map(|s| nearest(s.pos))
}

/// The lane in which the jungler is in contact with an enemy laner.
fn contact(g: TeamGame, jg: u8, t: Millis) -> Option<Lane> {
    let me = g.m.position_at(jg, t)?;
    g.m.members(g.side.other())
        .iter()
        .filter(|e| e.role != Role::Jungle)
        .filter_map(|e| {
            let pos = g.m.position_at(e.id, t)?;
            Some((zone(pos).lane()?, pos.dist(me)))
        })
        .filter(|x| x.1 <= GANK_REACH)
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .map(|x| x.0)
}

fn label(c: (Camp, Option<Side>), side: Side) -> String {
    match c.1 {
        Some(owner) if owner != side => format!("enemy {}", c.0.name()),
        _ => c.0.name().to_string(),
    }
}

/// Separate visits of the jungler to enemy laners before 10:00; a new visit needs 20 s without contact. For the studies of `argus-qa`:
/// the page does not show it, so it is not part of every profile.
pub fn contacts_before_10(g: TeamGame) -> usize {
    let jg = g.m.participant(g.side, Role::Jungle).id;
    let (mut n, mut last) = (0, None::<Millis>);
    for t in (g.m.timers().camps + GANK_AFTER_MS..600_000.min(g.m.duration)).step_by(PATH_STEP_MS as usize) {
        if contact(g, jg, t).is_some() {
            n += last.is_none_or(|l| t - l > 20_000) as usize;
            last = Some(t);
        }
    }
    n
}

pub fn analyze_game(g: TeamGame) -> GamePath {
    let jg = g.m.participant(g.side, Role::Jungle).id;
    let track = resample(g.m, jg, 0, PATH_END_MS, PATH_STEP_MS);
    let camps = g.m.timers().camps;
    let clear = resample(g.m, jg, camps, camps + CLEAR_MS, PATH_STEP_MS);
    let sparse = g.m.sample_interval_ms() > LOW_RES_MS;
    let mut seq = if sparse { Vec::new() } else { camp_sequence(&clear) };
    if let Some(first) = start_camp(g, jg, sparse) {
        seq.retain(|c| *c != first);
        seq.insert(0, first);
    }
    let start_half = seq
        .iter()
        .find(|(_, owner)| *owner == Some(g.side))
        .map(|(camp, owner)| camp.half(owner.unwrap_or(g.side)));

    let invaded = (0..=camps - INVADE_LEAD_MS).step_by(PATH_STEP_MS as usize).any(|t| {
        g.m.members(g.side)
            .iter()
            .filter_map(|p| g.m.position_at(p.id, t))
            .filter(|&pos| g.side.enemy_depth(pos) > INVADE_DEPTH)
            .count()
            >= INVADE_MIN_PLAYERS
    });

    let first_lane = (camps + GANK_AFTER_MS..=GANK_TO_MS.min(g.m.duration)).step_by(PATH_STEP_MS as usize).find_map(|t| Some((contact(g, jg, t)?, t)));

    GamePath {
        match_id: g.m.match_id.clone(),
        opponent: g.m.teams[g.side.other().index()].clone(),
        date: g.m.info.date.clone(),
        won: g.m.info.winner.map(|w| w == g.side),
        side: g.side,
        camps: seq.iter().map(|&c| label(c, g.side)).collect(),
        start_half,
        invaded,
        first_lane: first_lane.map(|f| f.0),
        first_lane_ms: first_lane.map(|f| f.1),
        enemy_jungle: {
            let t = resample(g.m, jg, 120_000, 840_000, PATH_STEP_MS);
            rate(t.iter().filter(|&&p| g.side.enemy_depth(p) > INVADE_DEPTH).count(), t.len())
        },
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
    // Same side of the map and the same first three camps. Their order varies (and is the least certain part of what can be
    // seen), so it does not split a cluster; the label shows the most frequent one.
    let mut clusters: Vec<PathCluster> = Vec::new();
    // The camps of each cluster, and how often they were seen in which order.
    type Orders<'a> = (Vec<&'a str>, Vec<(String, usize)>);
    let mut orders: Vec<Orders> = Vec::new();
    for p in &per_game {
        let mut key: Vec<&str> = p.camps.iter().take(3).map(String::as_str).collect();
        let signature = if key.is_empty() { "(no clear detected)".to_string() } else { key.join(" › ") };
        key.sort();
        let i = match (0..clusters.len()).find(|&i| clusters[i].side == p.side && orders[i].0 == key) {
            Some(i) => i,
            None => {
                clusters.push(PathCluster { side: p.side, signature: String::new(), start_half: p.start_half, count: 0, share: 0.0, games: Vec::new(), track: Vec::new(), medoid_game: String::new() });
                orders.push((key, Vec::new()));
                clusters.len() - 1
            }
        };
        clusters[i].count += 1;
        clusters[i].games.push(p.match_id.clone());
        match orders[i].1.iter_mut().find(|o| o.0 == signature) {
            Some(o) => o.1 += 1,
            None => orders[i].1.push((signature, 1)),
        }
    }
    for (c, (_, seen)) in clusters.iter_mut().zip(orders) {
        c.signature = seen.iter().rev().max_by_key(|o| o.1).map(|o| o.0.clone()).unwrap_or_default();
        c.start_half = per_game.iter().find(|p| p.side == c.side && p.camps.iter().take(3).map(String::as_str).collect::<Vec<_>>().join(" › ") == c.signature).and_then(|p| p.start_half);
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
