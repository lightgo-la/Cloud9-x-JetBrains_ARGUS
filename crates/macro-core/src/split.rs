//! Late-game formation: 1-3-1 / 1-4 / grouped, positional spread and side-lane occupancy.

use crate::{TeamGame, centroid, rate};
use argus_domain::{Coord, Millis, Zone, zone};
use serde::Serialize;

pub const FROM_MS: Millis = 1_200_000;
pub const STEP_MS: Millis = 10_000;
/// Everyone within this distance of the team centroid -> grouped.
pub const GROUP_RADIUS: f32 = 2_500.0;
/// The non-split members must stay within this distance of their own centroid.
pub const CLUSTER_RADIUS: f32 = 3_000.0;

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

fn tight(points: &[Coord], radius: f32) -> bool {
    let c = centroid(points);
    points.iter().all(|p| p.dist(c) <= radius)
}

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
    if tight(points, GROUP_RADIUS) {
        return full.then_some(Shape::Grouped);
    }
    let (mut top, mut bot) = (0, 0);
    let mut rest = Vec::with_capacity(5);
    for &p in points {
        match zone(p) {
            Zone::TopLane => top += 1,
            Zone::BotLane => bot += 1,
            _ => rest.push(p),
        }
    }
    if top == 1 && bot == 1 && rest.len() >= 2 && tight(&rest, CLUSTER_RADIUS) {
        Some(Shape::OneThreeOne)
    } else if top + bot == 1 && rest.len() >= 3 && tight(&rest, CLUSTER_RADIUS) {
        full.then_some(Shape::OneFour)
    } else {
        Some(Shape::Other)
    }
}

/// Majority over a sliding window; ties keep the snapshot's own shape.
pub fn smooth(raw: &[Shape]) -> Vec<Shape> {
    (0..raw.len())
        .map(|i| {
            let w = &raw[i.saturating_sub(SMOOTH_RADIUS)..(i + SMOOTH_RADIUS + 1).min(raw.len())];
            let count = |s: Shape| w.iter().filter(|&&x| x == s).count();
            let best = [Shape::OneThreeOne, Shape::OneFour, Shape::Grouped, Shape::Other].into_iter().max_by_key(|&s| count(s)).unwrap();
            if count(best) > count(raw[i]) { best } else { raw[i] }
        })
        .collect()
}

pub fn analyze(games: &[TeamGame]) -> SplitReport {
    let mut counts = [0usize; 4];
    let (mut spread, mut side, mut n) = (0.0f64, 0.0f64, 0usize);
    for &g in games {
        let own_base = Zone::base_of(g.side);
        let mut raw = Vec::new();
        for t in (FROM_MS..=g.m.duration).step_by(STEP_MS as usize) {
            let pts: Vec<Coord> = g
                .m
                .members(g.side)
                .iter()
                .filter_map(|p| g.m.position_at(p.id, t))
                .filter(|&p| zone(p) != own_base)
                .collect();
            let Some(shape) = classify(&pts) else { continue };
            raw.push(shape);
            let c = centroid(&pts);
            spread += (pts.iter().map(|p| p.dist2(c)).sum::<f32>() / pts.len() as f32).sqrt() as f64;
            side += pts.iter().filter(|&&p| matches!(zone(p), Zone::TopLane | Zone::BotLane)).count() as f64 / pts.len() as f64;
            n += 1;
        }
        for s in smooth(&raw) {
            counts[s as usize] += 1;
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
        let s = smooth(&raw);
        assert_eq!(s[2], OneThreeOne, "one-snapshot blip is a rotation");
        assert_eq!(&s[6..], &[Grouped; 4], "sustained shape survives");
        assert_eq!(smooth(&[]), Vec::<Shape>::new());
        assert_eq!(smooth(&[OneFour]), vec![OneFour]);
    }
}
