//! Late-game formation: 1-3-1 / 1-4 / grouped, positional spread and side-lane occupancy.

use crate::jungle::LOW_RES_MS;
use crate::{TeamGame, centroid, rate};
use argus_domain::{Coord, Millis, Zone, zone};
use serde::Serialize;

pub const FROM_MS: Millis = 1_200_000;
pub const STEP_MS: Millis = 10_000;
/// How far apart (from their centroid) players may be and still act together.
pub const CLUSTER_RADIUS: f32 = 2_800.0;
/// A lone side-laner this far from the others is a splitter, not part of the group.
pub const SPLIT_DISTANCE: f32 = 3_300.0;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Shape {
    OneThreeOne,
    OneFour,
    Grouped,
    Other,
}

#[derive(Serialize, Clone, Debug)]
pub struct SplitReport {
    pub snapshots: usize,
    pub one_three_one: f32,
    pub one_four: f32,
    pub grouped: f32,
    pub other: f32,
    /// RMS distance of active members to the team centroid.
    pub mean_spread: f32,
    /// Average share of active members standing in a side lane.
    pub side_lane_occupancy: f32,
    pub dominant: Shape,
}

impl Default for SplitReport {
    fn default() -> Self {
        SplitReport { snapshots: 0, one_three_one: 0.0, one_four: 0.0, grouped: 0.0, other: 0.0, mean_spread: 0.0, side_lane_occupancy: 0.0, dominant: Shape::Other }
    }
}

/// Some `keep` of the points are together: real teams nearly always have someone warding, resetting or
/// catching a wave (asking for all of them left 58 % of real snapshots unclassified, this leaves 17 %).
fn together(points: &[Coord], keep: usize) -> bool {
    let n = points.len();
    n >= keep
        && (0u32..1 << n).filter(|m| m.count_ones() as usize == keep).any(|m| {
            let some: Vec<Coord> = (0..n).filter(|i| m >> i & 1 == 1).map(|i| points[i]).collect();
            let c = centroid(&some);
            some.iter().all(|p| p.dist(c) <= CLUSTER_RADIUS)
        })
}

/// A player who was in the base this many snapshots ago or less is on the way back and counts where they are going. Found by QA: somebody
/// walking to the top lane through the jungle turned a 1-3-1 into a 1-4. Leaving such players out altogether reads synthetic games perfectly
/// and real teams worse (the split-half correlation of the 1-3-1 share in 2026 falls from 0.41 to 0.07); this way it rises to 0.54.
pub const RETURN_STEPS: u32 = 2;

/// Snapshots on each side whose majority decides a snapshot (rotations are transient).
pub const SMOOTH_RADIUS: usize = 2;

/// Classifies one snapshot of a team's active (not in own base) members.
/// `None` = not enough information: with only four players up, "one side-laner + three"
/// is a 1-3-1 or a 1-4 missing a member, and four grouped may be a 1-4 missing its
/// splitter — both are skipped rather than guessed (bias found by QA).
pub fn classify(points: &[Coord]) -> Option<Shape> {
    if points.len() < 4 {
        return None;
    }
    let full = points.len() >= 5;
    let (mut top, mut bot) = (Vec::new(), Vec::new());
    let mut rest = Vec::with_capacity(5);
    for &p in points {
        match zone(p) {
            Zone::TopLane => top.push(p),
            Zone::BotLane => bot.push(p),
            _ => rest.push(p),
        }
    }
    let lone = match (top.as_slice(), bot.as_slice()) {
        ([p], []) | ([], [p]) => Some(*p),
        _ => None,
    };
    if top.len() == 1 && bot.len() == 1 && rest.len() >= 2 && together(&rest, 2) && !together(points, points.len() - 1) {
        Some(Shape::OneThreeOne)
    } else if lone.is_some_and(|p| p.dist(centroid(&rest)) > SPLIT_DISTANCE) && together(&rest, 3) {
        full.then_some(Shape::OneFour)
    } else if together(points, 4) {
        full.then_some(Shape::Grouped)
    } else {
        Some(Shape::Other)
    }
}

/// Majority over a sliding window of time; ties keep the snapshot's own shape. Snapshots without a shape (too few players up) have no
/// vote, and what lies beyond the window does not move closer because of them.
pub fn smooth(raw: &[Option<Shape>]) -> Vec<Option<Shape>> {
    (0..raw.len())
        .map(|i| {
            let own = raw[i]?;
            let w = &raw[i.saturating_sub(SMOOTH_RADIUS)..(i + SMOOTH_RADIUS + 1).min(raw.len())];
            let count = |s: Shape| w.iter().filter(|&&x| x == Some(s)).count();
            let best = [Shape::OneThreeOne, Shape::OneFour, Shape::Grouped, Shape::Other].into_iter().max_by_key(|&s| count(s))?;
            Some(if count(best) > count(own) { best } else { own })
        })
        .collect()
}

/// One look at a team: who is out on the map, and the shape they form.
pub struct Snapshot {
    pub t: Millis,
    pub active: Vec<Coord>,
    pub raw: Option<Shape>,
    pub shape: Option<Shape>,
}

/// Every snapshot of one team from [`FROM_MS`] on.
pub fn snapshots(g: TeamGame) -> Vec<Snapshot> {
    let own_base = Zone::base_of(g.side);
    let members = g.m.members(g.side);
    // Between sparse frames (Riot: 60 s) interpolated players stand where nobody was: read the
    // shape only where positions are real, and do not smooth over minutes.
    let sparse = g.m.sample_interval_ms() > LOW_RES_MS;
    let times: Vec<Millis> = if sparse {
        g.m.tracks[members[0].id as usize].iter().map(|s| s.t).filter(|&t| t >= FROM_MS && t <= g.m.duration).collect()
    } else {
        (FROM_MS..=g.m.duration).step_by(STEP_MS as usize).collect()
    };
    let at_base = |id, t| g.m.position_at(id, t).is_none_or(|p| zone(p) == own_base);
    let mut out: Vec<Snapshot> = times
        .into_iter()
        .map(|t| {
            // Where a player who has just left the base is going; where they are now if they die or the game ends on the way.
            let place = |id| {
                let left = (1..=RETURN_STEPS).find(|k| at_base(id, t - k * STEP_MS)).filter(|_| !sparse);
                let there = left.map(|k| t + (RETURN_STEPS + 1 - k) * STEP_MS).filter(|&u| u <= g.m.duration && !at_base(id, u));
                g.m.position_at(id, there.unwrap_or(t))
            };
            let active: Vec<Coord> = members.iter().filter(|p| !at_base(p.id, t)).filter_map(|p| place(p.id)).collect();
            let raw = classify(&active);
            Snapshot { t, active, raw, shape: raw }
        })
        .collect();
    if !sparse {
        let smoothed = smooth(&out.iter().map(|s| s.raw).collect::<Vec<_>>());
        out.iter_mut().zip(smoothed).for_each(|(s, shape)| s.shape = shape);
    }
    out
}

pub fn analyze(games: &[TeamGame]) -> SplitReport {
    let mut counts = [0usize; 4];
    let (mut spread, mut side, mut n) = (0.0f64, 0.0f64, 0usize);
    for &g in games {
        for s in snapshots(g) {
            let Some(shape) = s.shape else { continue };
            let c = centroid(&s.active);
            spread += (s.active.iter().map(|p| p.dist2(c)).sum::<f32>() / s.active.len() as f32).sqrt() as f64;
            side += s.active.iter().filter(|&&p| matches!(zone(p), Zone::TopLane | Zone::BotLane)).count() as f64 / s.active.len() as f64;
            counts[shape as usize] += 1;
            n += 1;
        }
    }
    let f = |i: usize| rate(counts[i], n);
    let shares = [(Shape::OneThreeOne, f(0)), (Shape::OneFour, f(1)), (Shape::Grouped, f(2))];
    let dominant = shares
        .iter()
        .copied()
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .filter(|s| s.1 > 0.0)
        .map(|s| s.0)
        .unwrap_or(Shape::Other);
    SplitReport {
        snapshots: n,
        one_three_one: f(0),
        one_four: f(1),
        grouped: f(2),
        other: f(3),
        mean_spread: if n == 0 { 0.0 } else { (spread / n as f64) as f32 },
        side_lane_occupancy: if n == 0 { 0.0 } else { (side / n as f64) as f32 },
        dominant,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shapes() {
        let mid = |dx: f32| Coord::new(7_000.0 + dx, 7_000.0 - dx);
        let top = Coord::new(1_000.0, 9_000.0);
        let bot = Coord::new(13_500.0, 5_000.0);
        assert_eq!(classify(&[mid(0.0), mid(300.0), mid(-300.0), mid(600.0), mid(-600.0)]), Some(Shape::Grouped));
        assert_eq!(classify(&[top, mid(0.0), mid(300.0), mid(-300.0), bot]), Some(Shape::OneThreeOne));
        assert_eq!(classify(&[top, mid(0.0), mid(300.0), mid(-300.0), mid(600.0)]), Some(Shape::OneFour));
        assert_eq!(classify(&[top, bot, mid(0.0), Coord::new(12_000.0, 3_000.0)]), Some(Shape::Other));
        // Two splitters in the *same* lane is not a 1-3-1.
        assert_eq!(classify(&[top, top.offset(0.0, -1_500.0), mid(0.0), mid(300.0), mid(-300.0)]), Some(Shape::Other));
        // Four up: two side-laners is still a split; one side-laner or four grouped is ambiguous.
        assert_eq!(classify(&[top, mid(0.0), mid(300.0), bot]), Some(Shape::OneThreeOne));
        assert_eq!(classify(&[top, mid(0.0), mid(300.0), mid(-300.0)]), None);
        assert_eq!(classify(&[mid(0.0), mid(300.0), mid(-300.0), mid(600.0)]), None);
        assert_eq!(classify(&[top, mid(0.0), bot]), None);
    }

    #[test]
    fn smoothing_removes_transients_only() {
        use Shape::*;
        let raw = [OneThreeOne, OneThreeOne, OneFour, OneThreeOne, OneThreeOne, Grouped, Grouped, Grouped, Grouped, Grouped];
        let s = smooth(&raw.map(Some));
        assert_eq!(s[2], Some(OneThreeOne), "one-snapshot blip is a rotation");
        assert_eq!(&s[6..], &[Some(Grouped); 4], "sustained shape survives");
        assert!(smooth(&[]).is_empty());
        assert_eq!(smooth(&[Some(OneFour)]), [Some(OneFour)]);
        // Four deaths in between: what happened a minute ago has no say.
        let gap = [Some(Grouped), Some(Grouped), None, None, None, None, Some(OneFour), Some(OneThreeOne), Some(OneThreeOne)];
        assert_eq!(smooth(&gap)[..6], gap[..6]);
        assert_eq!(smooth(&gap)[6], Some(OneThreeOne));
    }
}
