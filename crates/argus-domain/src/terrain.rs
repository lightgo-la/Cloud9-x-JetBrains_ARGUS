//! The terrain of Summoner's Rift as a drawing: walls, lanes and buildings in simple shapes, and ways around the walls.
//!
//! Used to draw the map and to let simulated players walk (`scenario-core/scene.rs`); no analysis depends on it. The walls are outlines drawn by
//! hand, not game data. `argus-qa scene` checks them against where professionals really walk.

use crate::geo::{Coord, Lane, MAP_SIZE, Side};
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::sync::OnceLock;

/// Outlines in hundreds of units, on blue's half; red's are the same, rotated.
const WALLS: [&[(u8, u8)]; 29] = [
    // Between top lane and blue's base and jungle.
    &[(18, 75), (23, 75), (26, 71), (26, 57), (20, 56), (18, 59)],
    &[(17, 50), (25, 50), (25, 47), (17, 47)],
    &[(30, 48), (33, 48), (37, 45), (37, 43), (33, 45), (30, 46)],
    &[(45, 38), (47, 37), (49, 32), (48, 31), (45, 33)],
    &[(29, 70), (30, 65), (34, 60), (39, 57), (48, 58), (43, 52), (33, 54), (30, 60), (28, 63)],
    // Around wolves, blue buff and gromp.
    &[(36, 69), (38, 70), (43, 71), (45, 68), (45, 64), (42, 62), (41, 65), (37, 67)],
    &[(50, 71), (51, 71), (53, 67), (52, 63), (50, 63)],
    &[(39, 83), (43, 82), (46, 78), (45, 75), (33, 75), (33, 76), (39, 78), (40, 80)],
    &[(54, 82), (58, 80), (62, 76), (62, 72), (58, 71), (54, 75)],
    &[(18, 87), (20, 87), (21, 83), (27, 80), (27, 78), (23, 78), (18, 81)],
    // The way to the top river.
    &[(27, 98), (28, 93), (29, 89), (33, 86), (32, 85), (27, 86), (26, 90)],
    &[(35, 95), (40, 94), (46, 90), (44, 89), (39, 90), (35, 93)],
    &[(18, 93), (21, 94), (22, 93), (20, 92), (18, 91)],
    &[(19, 104), (23, 104), (23, 101), (19, 99)],
    &[(32, 101), (33, 101), (33, 99), (32, 99)],
    &[(19, 112), (22, 113), (29, 108), (29, 106), (26, 106), (20, 110)],
    // Around raptors, red buff and krugs.
    &[(60, 53), (69, 61), (74, 59), (77, 54), (75, 53), (72, 56), (68, 56), (67, 50), (65, 49)],
    &[(50, 44), (53, 47), (61, 49), (60, 43), (55, 39), (51, 40)],
    &[(63, 41), (66, 45), (70, 39), (71, 33), (69, 32), (64, 36)],
    &[(71, 46), (74, 47), (85, 47), (86, 42), (83, 37), (81, 36), (80, 39), (80, 43), (76, 43), (72, 40)],
    &[(77, 32), (83, 32), (91, 34), (102, 28), (100, 27), (88, 26), (87, 30), (83, 30), (82, 26), (80, 25), (77, 26)],
    // The dragon pit, open to the river.
    &[(88, 54), (92, 53), (96, 50), (94, 48), (93, 44), (95, 41), (100, 39), (104, 41), (105, 46), (109, 44), (110, 39), (107, 35), (101, 34), (96, 35), (92, 39), (90, 46)],
    // Between bot lane and blue's base and jungle.
    &[(55, 34), (60, 34), (61, 28), (59, 19), (55, 19)],
    &[(48, 26), (51, 25), (51, 18), (48, 18)],
    &[(64, 22), (66, 25), (72, 25), (76, 23), (79, 18), (64, 17)],
    &[(83, 19), (86, 21), (91, 20), (90, 18), (83, 18)],
    &[(99, 20), (103, 22), (107, 20), (106, 18), (100, 18)],
    &[(107, 31), (110, 31), (115, 23), (115, 20), (113, 20), (109, 26)],
    // The thin wall beside mid lane.
    &[(74, 66), (76, 65), (84, 59), (83, 58), (79, 61), (74, 65)],
];

/// Towers (outer, inner, at the inhibitor; top, mid, bot, then the two at the nexus), inhibitors and nexus of blue.
const TOWERS: [(f32, f32); 11] = [(981.0, 10_441.0), (1_512.0, 6_699.0), (1_169.0, 4_287.0), (5_846.0, 6_396.0), (5_048.0, 4_812.0), (3_651.0, 3_696.0), (10_504.0, 1_029.0), (6_919.0, 1_483.0), (4_281.0, 1_253.0), (1_748.0, 2_270.0), (2_177.0, 1_807.0)];
const INHIBITORS: [(f32, f32); 3] = [(1_171.0, 3_571.0), (3_203.0, 3_208.0), (3_452.0, 1_236.0)];
const NEXUS: (f32, f32) = (1_551.0, 1_659.0);

pub fn walls() -> Vec<Vec<Coord>> {
    Side::BOTH.into_iter().flat_map(|s| WALLS.iter().map(move |w| w.iter().map(|&(x, y)| s.landmark(Coord::new(x as f32 * 100.0, y as f32 * 100.0))).collect())).collect()
}

/// `(towers, inhibitors, nexus)` of a side.
pub fn buildings(side: Side) -> (Vec<Coord>, Vec<Coord>, Coord) {
    let at = |&(x, y): &(f32, f32)| side.landmark(Coord::new(x, y));
    (TOWERS.iter().map(at).collect(), INHIBITORS.iter().map(at).collect(), at(&NEXUS))
}

/// The middle of a lane from blue's base to red's.
pub fn lane_line(lane: Lane) -> Vec<Coord> {
    const TOP: [(f32, f32); 6] = [(1_150.0, 3_600.0), (1_250.0, 10_000.0), (1_900.0, 12_000.0), (2_900.0, 13_000.0), (4_900.0, 13_650.0), (11_300.0, 13_750.0)];
    let top = TOP.map(|(x, y)| Coord::new(x, y));
    match lane {
        Lane::Top => top.to_vec(),
        Lane::Mid => vec![Coord::new(3_300.0, 3_300.0), Coord::new(11_600.0, 11_600.0)],
        // Top lane rotated runs from red to blue.
        Lane::Bot => top.iter().rev().map(|c| c.rotate()).collect(),
    }
}

/// A point of the line at the share `s` of its length.
pub fn along(line: &[Coord], s: f32) -> Coord {
    let length: f32 = line.windows(2).map(|w| w[0].dist(w[1])).sum();
    let mut left = s.clamp(0.0, 1.0) * length;
    for w in line.windows(2) {
        let d = w[0].dist(w[1]);
        if left <= d {
            return w[0].lerp(w[1], left / d.max(1e-3));
        }
        left -= d;
    }
    line.last().copied().unwrap_or_default()
}

fn inside(wall: &[Coord], c: Coord) -> bool {
    let mut odd = false;
    for i in 0..wall.len() {
        let (a, b) = (wall[i], wall[(i + 1) % wall.len()]);
        if (a.y > c.y) != (b.y > c.y) && c.x < (b.x - a.x) * (c.y - a.y) / (b.y - a.y) + a.x {
            odd = !odd;
        }
    }
    odd
}

pub fn in_wall(walls: &[Vec<Coord>], c: Coord) -> bool {
    walls.iter().any(|w| inside(w, c))
}

/// Cells per side of the walking grid.
const N: usize = 120;
const CELL: f32 = MAP_SIZE / N as f32;

/// Where one can walk, and the way from here to there.
pub struct Ground {
    blocked: Vec<bool>,
}

impl Ground {
    /// Made once, when it is first needed.
    pub fn get() -> &'static Ground {
        static GROUND: OnceLock<Ground> = OnceLock::new();
        GROUND.get_or_init(|| {
            let walls = walls();
            Ground { blocked: (0..N * N).map(|i| in_wall(&walls, Self::centre(i))).collect() }
        })
    }
    fn centre(i: usize) -> Coord {
        Coord::new((i % N) as f32 * CELL + CELL / 2.0, (i / N) as f32 * CELL + CELL / 2.0)
    }
    fn cell(c: Coord) -> usize {
        let k = |v: f32| ((v / CELL) as usize).min(N - 1);
        k(c.y) * N + k(c.x)
    }
    pub fn free(&self, c: Coord) -> bool {
        !self.blocked[Self::cell(c)]
    }
    /// The point itself, or the nearest one outside the walls.
    pub fn nearest(&self, c: Coord) -> Coord {
        if self.free(c) {
            return c;
        }
        let (x, y) = ((Self::cell(c) % N) as i32, (Self::cell(c) / N) as i32);
        for r in 1..12 {
            let ring = (-r..=r).flat_map(|d| [(x + d, y - r), (x + d, y + r), (x - r, y + d), (x + r, y + d)]);
            let open = ring.filter(|&(a, b)| a >= 0 && b >= 0 && a < N as i32 && b < N as i32).map(|(a, b)| b as usize * N + a as usize).filter(|&i| !self.blocked[i]).map(Self::centre);
            if let Some(best) = open.min_by(|a, b| a.dist2(c).total_cmp(&b.dist2(c))) {
                return best;
            }
        }
        c
    }
    /// Nothing stands between the two points.
    pub fn sees(&self, a: Coord, b: Coord) -> bool {
        // At most the diagonal of the map: a damaged point far outside it must not make the walk endless.
        let steps = (a.dist(b) / (CELL * 0.5)).ceil().clamp(1.0, 4.0 * N as f32);
        (0..=steps as usize).all(|i| self.free(a.lerp(b, i as f32 / steps)))
    }

    /// The corners to walk to one after the other; the last is `to`. Both ends should be free.
    pub fn way(&self, from: Coord, to: Coord) -> Vec<Coord> {
        if self.sees(from, to) {
            return vec![to];
        }
        let (start, goal) = (Self::cell(from), Self::cell(to));
        let guess = |i: usize| {
            let (dx, dy) = ((i % N).abs_diff(goal % N) as u32, (i / N).abs_diff(goal / N) as u32);
            10 * dx.max(dy) + 4 * dx.min(dy)
        };
        let mut cost = vec![u32::MAX; N * N];
        let mut back = vec![u32::MAX; N * N];
        let mut open = BinaryHeap::from([(Reverse(guess(start)), start)]);
        cost[start] = 0;
        while let Some((Reverse(f), i)) = open.pop() {
            if i == goal {
                break;
            }
            if f > cost[i].saturating_add(guess(i)) {
                continue;
            }
            let (x, y) = ((i % N) as i32, (i / N) as i32);
            for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)] {
                let (a, b) = (x + dx, y + dy);
                if a < 0 || b < 0 || a >= N as i32 || b >= N as i32 {
                    continue;
                }
                let j = b as usize * N + a as usize;
                // Not diagonally past a corner.
                if self.blocked[j] || (dx != 0 && dy != 0 && (self.blocked[y as usize * N + a as usize] || self.blocked[b as usize * N + x as usize])) {
                    continue;
                }
                let c = cost[i] + if dx != 0 && dy != 0 { 14 } else { 10 };
                if c < cost[j] {
                    cost[j] = c;
                    back[j] = i as u32;
                    open.push((Reverse(c + guess(j)), j));
                }
            }
        }
        if cost[goal] == u32::MAX {
            return vec![to]; // enclosed: better through a wall than never
        }
        let mut cells = vec![to];
        let mut i = goal;
        while i != start {
            i = back[i] as usize;
            cells.push(Self::centre(i));
        }
        cells.reverse();
        cells[0] = from;
        // Straight on as far as one can see.
        let (mut out, mut at) = (Vec::new(), 0);
        while at + 1 < cells.len() {
            let next = (at + 1..cells.len()).rev().find(|&k| k == at + 1 || self.sees(cells[at], cells[k])).unwrap_or(at + 1);
            out.push(cells[next]);
            at = next;
        }
        out
    }
}

/// A track as it can have been walked: where it runs straight through a wall, it goes around instead, in the same time. The positions of professional
/// games hardly change. The made-up sample games walk straight from camp to camp, and a file with one position a minute is a guess in between anyway.
/// `fine`: points per step of the track (more than one shows the corners).
pub fn around_walls(track: &[Coord], fine: usize) -> Vec<Coord> {
    let g = Ground::get();
    let mut out = Vec::with_capacity(track.len() * fine);
    let mut i = 0;
    while i + 1 < track.len() {
        // As far as it goes straight on.
        let mut j = i + 1;
        let step = |k: usize| (track[k].x - track[k - 1].x, track[k].y - track[k - 1].y);
        while j + 1 < track.len() {
            let ((ax, ay), (bx, by)) = (step(j), step(j + 1));
            let (a, b) = (ax.hypot(ay), bx.hypot(by));
            if a < 1.0 || b < 1.0 || (ax * bx + ay * by) / (a * b) < 0.99 {
                break;
            }
            j += 1;
        }
        let (from, to) = (g.nearest(track[i]), g.nearest(track[j]));
        let length = track[i].dist(track[j]);
        let way = (length > 1.0 && !g.sees(from, to)).then(|| std::iter::once(from).chain(g.way(from, to)).collect::<Vec<Coord>>());
        for k in (i * fine)..(j * fine) {
            let p = track[k / fine].lerp(track[k / fine + 1], (k % fine) as f32 / fine as f32);
            out.push(way.as_ref().map_or(p, |w| along(w, track[i].dist(p) / length)));
        }
        i = j;
    }
    out.extend(track.last());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geo::{BARON_PIT, CENTER, DRAGON_PIT, camp_sites};

    #[test]
    fn a_point_far_off_the_map_is_answered_at_once() {
        let g = Ground::get();
        let t = std::time::Instant::now();
        std::hint::black_box(g.sees(CENTER, Coord::new(1e30, 3000.0)));
        assert!(t.elapsed().as_millis() < 200);
    }

    #[test]
    fn everything_that_matters_can_be_reached() {
        let (walls, g) = (walls(), Ground::get());
        assert_eq!(walls.len(), 58);
        let mut places: Vec<(String, Coord)> = camp_sites().iter().map(|s| (format!("{s:?}"), s.pos)).collect();
        places.extend([("dragon".into(), DRAGON_PIT), ("baron".into(), BARON_PIT), ("middle".into(), CENTER)]);
        for s in Side::BOTH {
            places.push((format!("fountain {s:?}"), s.fountain()));
        }
        for lane in Lane::ALL {
            places.extend((0..=40).map(|i| (format!("{lane:?} {i}"), along(&lane_line(lane), i as f32 / 40.0))));
        }
        for (name, at) in &places {
            assert!(!in_wall(&walls, *at) && g.free(*at), "{name} {at:?} is in a wall");
            let way = g.way(Side::Blue.fountain(), *at);
            let legs = std::iter::once(Side::Blue.fountain()).chain(way.iter().copied()).collect::<Vec<_>>();
            assert_eq!(way.last(), Some(at), "{name}");
            assert!(legs.windows(2).all(|w| g.sees(w[0], w[1])), "the way to {name} leads through a wall");
        }
    }

    #[test]
    fn ways_lead_around_walls_and_not_far() {
        let g = Ground::get();
        // From raptors to red buff and into the pit: around the walls, less than twice the distance.
        for (a, b) in [(Coord::new(7_061.0, 5_325.0), Coord::new(7_762.0, 4_011.0)), (Coord::new(8_394.0, 2_641.0), DRAGON_PIT), (Coord::new(3_821.0, 8_101.0), Coord::new(3_783.0, 6_495.0))] {
            let way = g.way(a, b);
            let length: f32 = std::iter::once(a).chain(way.iter().copied()).collect::<Vec<_>>().windows(2).map(|w| w[0].dist(w[1])).sum();
            assert!(length >= a.dist(b) - 1.0 && length < 2.5 * a.dist(b), "{a:?} -> {b:?}: {length}");
        }
        assert!(!g.sees(Coord::new(8_394.0, 2_641.0), DRAGON_PIT), "the pit is closed towards blue's jungle");
        let buried = Coord::new(2_200.0, 6_500.0);
        assert!(!g.free(buried) && g.free(g.nearest(buried)) && g.nearest(buried).dist(buried) < 700.0);
    }

    #[test]
    fn a_track_goes_around_walls_in_the_same_time() {
        let g = Ground::get();
        // Straight from blue's fountain to red buff, a stop, then on to the top river.
        let (a, b, c) = (Side::Blue.fountain(), Coord::new(7_762.0, 4_011.0), Coord::new(4_400.0, 9_600.0));
        let track: Vec<Coord> = (0..=6).map(|i| a.lerp(b, i as f32 / 6.0)).chain([b, b]).chain((1..=6).map(|i| b.lerp(c, i as f32 / 6.0))).collect();
        assert!(track.iter().any(|p| !g.free(*p)));
        let walked = around_walls(&track, 1);
        assert_eq!(walked.len(), track.len());
        let fine = around_walls(&track, 5);
        assert!(fine.len() == 14 * 5 + 1 && fine.iter().all(|p| g.nearest(*p).dist(*p) < 130.0));
        for k in [0, 6, 7, 8, 14] {
            assert!(walked[k].dist(track[k]) < 130.0, "{k}: {:?} {:?}", walked[k], track[k]);
        }
        assert!(walked.iter().all(|p| g.nearest(*p).dist(*p) < 130.0), "{walked:?}");
        // Nothing to change where nothing is in the way.
        let lane: Vec<Coord> = (0..=20).map(|i| along(&lane_line(Lane::Top), i as f32 / 20.0)).collect();
        assert_eq!(around_walls(&lane, 1), lane);
        assert!(around_walls(&[], 5).is_empty());
    }

    #[test]
    fn the_map_is_the_same_for_both_sides() {
        let w = walls();
        for x in 0..75 {
            for y in 0..75 {
                let c = Coord::new(x as f32 * 198.0 + 23.0, y as f32 * 198.0 + 31.0);
                assert_eq!(in_wall(&w, c), in_wall(&w, c.rotate()), "{c:?}");
            }
        }
        assert!(along(&lane_line(Lane::Top), 0.5).dist(along(&lane_line(Lane::Bot), 0.5).rotate()) < 1.0);
        assert!(along(&lane_line(Lane::Top), 0.5).dist(Lane::Top.focus()) < 1_500.0);
    }
}
