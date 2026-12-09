//! Deterministic synthetic match generator.
//!
//! Real GRID data needs credentials we do not ship, so ARGUS is developed
//! against simulated games whose macro tendencies are *planted* per team and
//! whose per-game outcome is *recorded* in [`GameTruth`]. Tests then check
//! that MacroCore recovers the recorded truth game by game.
//!
//! The movement model is intentionally simple (straight-line walking at a
//! fixed speed, teleport on recall/death) — it exists to exercise the
//! analysis code, not to be a faithful game simulation.

pub mod riot_export;

use argus_domain::adapter::{GridDoc, GridEvent, GridPlayer, GridTeam};
use argus_domain::rules::*;
use argus_domain::*;
use serde::Serialize;

pub const SNAPSHOT_MS: u32 = 2_000;
const TICK_MS: u32 = 1_000;
const SPEED: f32 = 380.0; // units per second
const CAMP_CLEAR_MS: u32 = 20_000;
const LEAVE_BASE_MS: u32 = 3_000;
const INVADE_END_MS: u32 = CAMP_FIRST_SPAWN - 5_000;
const GANK_HOLD_MS: u32 = 18_000;
const SEGMENT_MS: u32 = 90_000;
const LATE_GAME_MS: u32 = 1_200_000;
const MID_GAME_MS: u32 = 840_000;
const SWAP_END_MS: u32 = 600_000;

// ---------------------------------------------------------------------------
// RNG (splitmix64) — no external dependency, fully deterministic.
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed ^ 0x5DEE_CE66_D1CE_4E5B)
    }
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub fn f32(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 / (1u64 << 24) as f32
    }
    pub fn range(&mut self, a: f32, b: f32) -> f32 {
        a + (b - a) * self.f32()
    }
    pub fn range_ms(&mut self, a: u32, b: u32) -> u32 {
        a + (self.next_u64() % (b - a).max(1) as u64) as u32
    }
    pub fn chance(&mut self, p: f32) -> bool {
        self.f32() < p
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next_u64() % n.max(1) as u64) as usize
    }
    /// Index by weight; returns `w.len()` for the remaining probability mass when weights sum < 1.
    pub fn weighted(&mut self, w: &[f32]) -> usize {
        let mut r = self.f32();
        for (i, &p) in w.iter().enumerate() {
            if r < p {
                return i;
            }
            r -= p;
        }
        w.len()
    }
    pub fn jitter(&mut self, c: Coord, r: f32) -> Coord {
        c.offset(self.range(-r, r), self.range(-r, r))
    }
}

// ---------------------------------------------------------------------------
// Team styles (planted tendencies)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Formation {
    OneThreeOne,
    OneFour,
    Grouped,
}

#[derive(Clone, Debug)]
pub struct TeamStyle {
    pub name: &'static str,
    pub players: [&'static str; 5],
    /// Champion pool per role (top, jungle, mid, bot, support).
    pub pools: [&'static [&'static str]; 5],
    pub topside_start: f32,
    /// Probability of the alternative 6-camp route (skips the second camp first).
    pub alt_route: f32,
    pub invade: f32,
    /// Probability that the first gank (before ~3:30) goes top / mid / bot.
    pub gank: [f32; 3],
    pub gank_window_s: (u32, u32),
    pub lane_swap: f32,
    pub adc_mid_after14: f32,
    /// Late-game formation weights: 1-3-1, 1-4, grouped.
    pub formation: [f32; 3],
    /// Mean wards placed per objective window (60 s before spawn).
    pub vision: f32,
}

pub fn sample_teams() -> Vec<TeamStyle> {
    vec![
        TeamStyle {
            name: "Team Azure",
            players: ["Skyline", "Canopy", "Zenith", "Halo", "Drizzle"],
            pools: [
                &["K'Sante", "Rumble", "Jax", "Renekton", "Gnar"],
                &["Vi", "Sejuani", "Xin Zhao", "Maokai", "Lee Sin"],
                &["Azir", "Orianna", "Taliyah", "Ahri", "Sylas"],
                &["Kai'Sa", "Varus", "Ezreal", "Xayah", "Jinx"],
                &["Rakan", "Nautilus", "Alistar", "Braum", "Rell"],
            ],
            topside_start: 0.5,
            alt_route: 0.3,
            invade: 0.12,
            gank: [0.3, 0.3, 0.25],
            gank_window_s: (160, 200),
            lane_swap: 0.1,
            adc_mid_after14: 0.5,
            formation: [0.3, 0.3, 0.4],
            vision: 3.0,
        },
        TeamStyle {
            name: "Red Lynx",
            players: ["Brute", "Prowl", "Ember", "Volley", "Lantern"],
            pools: [
                &["Aatrox", "Camille", "Jayce", "Gwen", "Fiora"],
                &["Lee Sin", "Nidalee", "Elise", "Rek'Sai", "Xin Zhao"],
                &["LeBlanc", "Akali", "Yone", "Corki", "Syndra"],
                &["Lucian", "Draven", "Kalista", "Varus", "Ezreal"],
                &["Nautilus", "Leona", "Rakan", "Pyke", "Rell"],
            ],
            topside_start: 0.25,
            alt_route: 0.2,
            invade: 0.4,
            gank: [0.7, 0.1, 0.1],
            gank_window_s: (160, 190),
            lane_swap: 0.0,
            adc_mid_after14: 0.85,
            formation: [0.65, 0.15, 0.2],
            vision: 6.0,
        },
        TeamStyle {
            name: "Stormbreak",
            players: ["Monolith", "Thicket", "Prism", "Gale", "Bastion"],
            pools: [
                &["Ornn", "Sion", "K'Sante", "Malphite", "Gragas"],
                &["Sejuani", "Maokai", "Ivern", "Skarner", "Vi"],
                &["Orianna", "Azir", "Viktor", "Taliyah", "Hwei"],
                &["Jinx", "Aphelios", "Zeri", "Kog'Maw", "Smolder"],
                &["Lulu", "Braum", "Milio", "Renata Glasc", "Karma"],
            ],
            topside_start: 0.8,
            alt_route: 0.5,
            invade: 0.0,
            gank: [0.1, 0.15, 0.6],
            gank_window_s: (165, 205),
            lane_swap: 0.6,
            adc_mid_after14: 0.3,
            formation: [0.1, 0.6, 0.3],
            vision: 2.5,
        },
    ]
}

// ---------------------------------------------------------------------------
// Ground truth
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
pub struct SideTruth {
    pub team: String,
    pub side: Side,
    pub topside_start: bool,
    pub first_camps: Vec<Camp>,
    pub invaded: bool,
    /// Lane and arrival time (ms) of the first gank, if one was planned.
    pub gank: Option<(Lane, u32)>,
    pub lane_swap: bool,
    pub adc_mid_after14: bool,
    /// Count of 90 s late-game segments per formation (1-3-1, 1-4, grouped).
    pub formation_segments: [u32; 3],
    /// Start time (ms) and formation of each late-game segment.
    pub formation_timeline: Vec<(u32, Formation)>,
    /// Wards placed by this side within `[spawn - 60 s, spawn)`, per [`Monster::ALL`] index.
    pub objective_wards: [u32; 4],
    pub champions: [String; 5],
}

#[derive(Clone, Debug, Serialize)]
pub struct GameTruth {
    pub game_id: String,
    pub sides: [SideTruth; 2],
}

pub struct SimGame {
    pub doc: GridDoc,
    pub truth: GameTruth,
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Stop {
    pos: Coord,
    from: u32,
    to: u32,
}

#[derive(Clone, Copy)]
struct Window {
    from: u32,
    to: u32,
}

impl Window {
    fn contains(&self, t: u32) -> bool {
        t >= self.from && t < self.to
    }
}

struct Segment {
    start: u32,
    formation: Formation,
    targets: [Coord; 5],
}

struct SidePlan {
    side: Side,
    invade: bool,
    invade_spots: [Coord; 5],
    jungle_stops: Vec<Stop>,
    gank: Option<(Lane, u32)>,
    lane_swap: bool,
    adc_mid: bool,
    /// Teleport-to-fountain windows (recalls and deaths) per role.
    away: [Vec<Window>; 5],
    lane_noise: [Coord; 5],
    segments: Vec<Segment>,
    topside: bool,
    camps: Vec<Camp>,
}

fn travel_ms(a: Coord, b: Coord) -> u32 {
    (a.dist(b) / SPEED * 1000.0) as u32
}

fn toward(from: Coord, to: Coord, d: f32) -> Coord {
    let len = from.dist(to).max(1.0);
    from.lerp(to, (d / len).min(1.0))
}

/// Where a side's laner stands — chosen well inside the lane zone so noise never leaves it.
fn lane_spot(lane: Lane, side: Side) -> Coord {
    let top = |s: Side| match s {
        Side::Blue => Coord::new(1_200.0, 11_800.0),
        Side::Red => Coord::new(3_100.0, 13_600.0),
    };
    match lane {
        Lane::Top => top(side),
        Lane::Bot => top(side.other()).rotate(),
        Lane::Mid => side.landmark(Coord::new(6_900.0, 6_900.0)),
    }
}

fn pit_spot(monster: Monster, side: Side) -> Coord {
    toward(monster.pit(), side.fountain(), 1_300.0)
}

fn top_split(side: Side) -> Coord {
    match side {
        Side::Blue => Coord::new(5_500.0, 13_400.0),
        Side::Red => Coord::new(1_300.0, 9_400.0),
    }
}

fn bot_split(side: Side) -> Coord {
    top_split(side.other()).rotate()
}

fn jungle_route(topside_for_blue_geometry: bool, alt: bool) -> Vec<Camp> {
    use Camp::*;
    match (topside_for_blue_geometry, alt) {
        (true, false) => vec![Blue, Gromp, Wolves, Raptors, Red, Krugs],
        (true, true) => vec![Blue, Wolves, Raptors, Red, Krugs, Gromp],
        (false, false) => vec![Red, Krugs, Raptors, Wolves, Blue, Gromp],
        (false, true) => vec![Red, Raptors, Wolves, Blue, Gromp, Krugs],
    }
}

fn plan_side(style: &TeamStyle, side: Side, duration: u32, rng: &mut Rng) -> SidePlan {
    let topside = rng.chance(style.topside_start);
    // Blue-buff routes are topside for blue but botside for red (point symmetry).
    let blue_buff_route = topside == (side == Side::Blue);
    let camps = jungle_route(blue_buff_route, rng.chance(style.alt_route));
    let invade = rng.chance(style.invade);
    let invade_target = camp_pos(Camp::Red, side.other());
    let invade_spots = std::array::from_fn(|_| rng.jitter(invade_target, 450.0));

    let gank_lane = match rng.weighted(&style.gank) {
        0 => Some(Lane::Top),
        1 => Some(Lane::Mid),
        2 => Some(Lane::Bot),
        _ => None,
    };
    let gank_goal = rng.range_ms(style.gank_window_s.0 * 1000, style.gank_window_s.1 * 1000);

    // --- jungle clear with an optional gank inserted once it can no longer fit another camp
    let mut stops = Vec::new();
    let mut pos = camp_pos(camps[0], side);
    // After a level-1 invade the jungler first has to walk back to the start camp.
    let mut t = if invade {
        (INVADE_END_MS + travel_ms(invade_spots[Role::Jungle.index()], pos)).max(CAMP_FIRST_SPAWN)
    } else {
        CAMP_FIRST_SPAWN
    };
    let mut gank = None;
    let do_gank = |t: &mut u32, pos: &mut Coord, stops: &mut Vec<Stop>, lane: Lane, rng: &mut Rng| {
        // Up to the enemy laner, coming from the own side.
        let target = rng.jitter(toward(lane_spot(lane, side.other()), lane_spot(lane, side), 500.0), 200.0);
        let travel = travel_ms(*pos, target);
        let depart = (*t).max(gank_goal.saturating_sub(travel));
        if depart > *t {
            stops.push(Stop { pos: *pos, from: *t, to: depart });
        }
        let arrive = depart + travel;
        stops.push(Stop { pos: target, from: depart, to: arrive + GANK_HOLD_MS });
        *t = arrive + GANK_HOLD_MS;
        *pos = target;
        (lane, arrive)
    };
    for (i, &camp) in camps.iter().enumerate() {
        let cpos = camp_pos(camp, side);
        if let (Some(lane), None) = (gank_lane, gank)
            && i >= 2 {
                let lane_pos = lane_spot(lane, side.other());
                let next_done = t + travel_ms(pos, cpos) + CAMP_CLEAR_MS + travel_ms(cpos, lane_pos);
                if next_done > gank_goal {
                    gank = Some(do_gank(&mut t, &mut pos, &mut stops, lane, rng));
                }
            }
        let arrive = t + travel_ms(pos, cpos);
        stops.push(Stop { pos: cpos, from: t, to: arrive + CAMP_CLEAR_MS });
        t = arrive + CAMP_CLEAR_MS;
        pos = cpos;
    }
    if let (Some(lane), None) = (gank_lane, gank) {
        gank = Some(do_gank(&mut t, &mut pos, &mut stops, lane, rng));
    }
    // --- roam the own jungle (never a lane, never past an enemy laner) until mid game
    let roam: Vec<Coord> = camp_sites()
        .into_iter()
        .filter(|s| s.owner == Some(side))
        .map(|s| s.pos)
        .collect();
    while t < MID_GAME_MS {
        let target = roam[rng.below(roam.len())];
        stops.push(Stop { pos: target, from: t, to: t + travel_ms(pos, target) + 25_000 });
        t = stops.last().unwrap().to;
        pos = target;
    }

    // --- recalls (laning phase) and late-game deaths
    let mut away: [Vec<Window>; 5] = Default::default();
    for (r, a) in away.iter_mut().enumerate() {
        if r == Role::Jungle.index() {
            continue;
        }
        let first = rng.range_ms(330_000, 520_000);
        let second = rng.range_ms(600_000, 800_000);
        a.push(Window { from: first, to: first + 30_000 });
        a.push(Window { from: second, to: second + 30_000 });
    }

    // --- late-game formation segments
    let mut segments = Vec::new();
    let mut s = LATE_GAME_MS;
    while s < duration {
        let formation = match rng.weighted(&style.formation) {
            0 => Formation::OneThreeOne,
            1 => Formation::OneFour,
            _ => Formation::Grouped,
        };
        let group = match formation {
            Formation::OneThreeOne => side.landmark(Coord::new(6_700.0, 6_700.0)),
            _ => [
                side.landmark(Coord::new(6_700.0, 6_700.0)),
                pit_spot(Monster::Dragon, side),
                pit_spot(Monster::Baron, side),
            ][rng.below(3)],
        };
        let mut targets = std::array::from_fn(|_| rng.jitter(group, 600.0));
        match formation {
            Formation::OneThreeOne => {
                targets[Role::Top.index()] = rng.jitter(top_split(side), 300.0);
                targets[Role::Bot.index()] = rng.jitter(bot_split(side), 300.0);
            }
            Formation::OneFour => targets[Role::Top.index()] = rng.jitter(top_split(side), 300.0),
            Formation::Grouped => {}
        }
        segments.push(Segment { start: s, formation, targets });
        for a in away.iter_mut() {
            if rng.chance(0.06) {
                let d = s + rng.range_ms(0, 60_000);
                a.push(Window { from: d, to: d + 30_000 });
            }
        }
        s += SEGMENT_MS;
    }

    SidePlan {
        side,
        invade,
        invade_spots,
        jungle_stops: stops,
        gank,
        lane_swap: rng.chance(style.lane_swap),
        adc_mid: rng.chance(style.adc_mid_after14),
        away,
        lane_noise: std::array::from_fn(|_| rng.jitter(Coord::default(), 300.0)),
        segments,
        topside,
        camps,
    }
}

struct Objective {
    monster: Monster,
    spawn: u32,
    kill: Option<(u32, Side)>,
}

/// Respawn timer after the kills so far.
type Respawn = fn(&[Option<Side>]) -> u32;

fn plan_objectives(duration: u32, rng: &mut Rng) -> Vec<Objective> {
    let mut out = Vec::new();
    let mut chain = |monster: Monster, first: u32, respawn: Option<Respawn>, kill_delay: (u32, u32), rng: &mut Rng| {
        let mut spawn = first;
        let mut killers = Vec::new();
        while spawn < duration {
            let k = spawn + rng.range_ms(kill_delay.0, kill_delay.1);
            let killer = if rng.chance(0.5) { Side::Blue } else { Side::Red };
            let kill = (k < duration).then_some((k, killer));
            out.push(Objective { monster, spawn, kill });
            killers.push(Some(killer));
            match (respawn, kill) {
                (Some(r), Some((k, _))) => spawn = k + r(&killers),
                _ => break,
            }
        }
    };
    chain(Monster::Dragon, DRAGON_FIRST_SPAWN, Some(|ks| dragon_respawn(&argus_domain::rules::CURRENT, ks.iter().copied())), (30_000, 120_000), rng);
    chain(Monster::Grubs, GRUBS_SPAWN, None, (20_000, 60_000), rng);
    chain(Monster::Herald, HERALD_SPAWN, None, (20_000, 80_000), rng);
    chain(Monster::Baron, BARON_FIRST_SPAWN, Some(|_| BARON_RESPAWN), (60_000, 300_000), rng);
    out
}

impl SidePlan {
    /// Target position for a player and whether to teleport there.
    fn target(&self, role: Role, t: u32, vision_duty: Option<Coord>) -> (Coord, bool) {
        let r = role.index();
        let fountain = self.side.fountain();
        if self.away[r].iter().any(|w| w.contains(t)) {
            return (fountain, true);
        }
        if self.invade && (LEAVE_BASE_MS..INVADE_END_MS).contains(&t) {
            return (self.invade_spots[r], false);
        }
        if t < LEAVE_BASE_MS {
            return (fountain, false);
        }
        if t >= LATE_GAME_MS
            && let Some(seg) = self.segments.iter().rev().find(|s| s.start <= t) {
                return (seg.targets[r], false);
            }
        if role == Role::Jungle {
            if t < CAMP_FIRST_SPAWN || self.jungle_stops.first().is_some_and(|s| t < s.from) {
                return (camp_pos(self.camps[0], self.side), false);
            }
            if let Some(s) = self.jungle_stops.iter().find(|s| t >= s.from && t < s.to) {
                return (s.pos, false);
            }
            return (self.side.landmark(Coord::new(5_800.0, 7_400.0)), false);
        }
        if role == Role::Support
            && let Some(p) = vision_duty {
                return (p, false);
            }
        let swapped = self.lane_swap && t < SWAP_END_MS;
        let lane = match role {
            Role::Top if swapped => Lane::Bot,
            Role::Top => Lane::Top,
            Role::Mid if t >= MID_GAME_MS && self.adc_mid => Lane::Bot,
            Role::Mid => Lane::Mid,
            Role::Bot | Role::Support if swapped => Lane::Top,
            Role::Bot | Role::Support if t >= MID_GAME_MS && self.adc_mid => Lane::Mid,
            _ => Lane::Bot,
        };
        let mut spot = lane_spot(lane, self.side).offset(self.lane_noise[r].x, self.lane_noise[r].y);
        if role == Role::Support && lane == Lane::Mid {
            spot = toward(spot, self.side.fountain(), 900.0);
        }
        (spot, false)
    }
}

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

fn player_id(side: Side, role: Role) -> String {
    format!("{}{}", if side == Side::Blue { 'b' } else { 'r' }, role.index())
}

pub fn simulate(game_id: &str, series_id: &str, blue: &TeamStyle, red: &TeamStyle, seed: u64) -> SimGame {
    let mut rng = Rng::new(seed);
    let duration = rng.range_ms(1_680_000, 2_280_000);
    let styles = [blue, red];
    let plans: [SidePlan; 2] = std::array::from_fn(|i| plan_side(styles[i], Side::BOTH[i], duration, &mut rng));
    let objectives = plan_objectives(duration, &mut rng);

    // Champion picks: unique within the game.
    let mut taken: Vec<&str> = Vec::new();
    let mut champions: [[String; 5]; 2] = Default::default();
    for (si, style) in styles.iter().enumerate() {
        for r in 0..5 {
            let pool: Vec<&str> = style.pools[r].iter().copied().filter(|c| !taken.contains(c)).collect();
            let pick = pool[rng.below(pool.len())];
            taken.push(pick);
            champions[si][r] = pick.to_string();
        }
    }

    // Ward schedule: (time, side, role, kind)
    let mut ward_plan: Vec<(u32, Side, Role, &'static str)> = Vec::new();
    for o in &objectives {
        for (si, style) in styles.iter().enumerate() {
            let n = (style.vision * rng.range(0.6, 1.4)).round() as u32;
            for _ in 0..n {
                let t = rng.range_ms(o.spawn.saturating_sub(58_000), o.spawn.saturating_sub(2_000));
                let role = if rng.chance(0.8) { Role::Support } else { Role::Jungle };
                let kind = if rng.chance(0.3) { "control" } else { "stealth" };
                ward_plan.push((t, Side::BOTH[si], role, kind));
            }
        }
    }
    for side in Side::BOTH {
        let mut t = 100_000;
        while t < duration {
            let role = if rng.chance(0.6) { Role::Support } else { Role::Jungle };
            ward_plan.push((t, side, role, "stealth"));
            t += rng.range_ms(60_000, 120_000);
        }
    }
    ward_plan.sort_by_key(|w| w.0);

    let mut pos: [[Coord; 5]; 2] = std::array::from_fn(|i| [Side::BOTH[i].fountain(); 5]);
    let mut events: Vec<GridEvent> = Vec::new();
    let mut wards_done = 0;
    let mut kills_done: Vec<bool> = vec![false; objectives.len()];
    let mut deaths_logged: Vec<(usize, usize, u32)> = Vec::new();

    let mut t = 0u32;
    while t <= duration {
        for (si, plan) in plans.iter().enumerate() {
            let side = Side::BOTH[si];
            let duty = objectives
                .iter()
                .filter(|o| t < LATE_GAME_MS && t + 75_000 >= o.spawn && t < o.spawn)
                .map(|o| pit_spot(o.monster, side))
                .next();
            for role in Role::ALL {
                let r = role.index();
                let (target, teleport) = plan.target(role, t, duty);
                let p = &mut pos[si][r];
                if teleport {
                    if p.dist(target) > 1_000.0 && t >= LATE_GAME_MS {
                        let w = plan.away[r].iter().find(|w| w.contains(t)).map(|w| w.from).unwrap_or(t);
                        if !deaths_logged.contains(&(si, r, w)) {
                            deaths_logged.push((si, r, w));
                            let killer = Role::from_index(rng.below(5));
                            events.push(GridEvent {
                                kind: "champion-kill".into(),
                                occurred_at_ms: t,
                                player_id: Some(player_id(side.other(), killer)),
                                victim_id: Some(player_id(side, role)),
                                x: Some(p.x.round()),
                                y: Some(p.y.round()),
                                ..Default::default()
                            });
                        }
                    }
                    *p = target;
                } else {
                    let step = SPEED * TICK_MS as f32 / 1000.0;
                    if p.dist(target) > step {
                        *p = toward(*p, target, step);
                    } else {
                        *p = rng.jitter(target, 80.0);
                    }
                }
                *p = p.clamp_map();
            }
        }
        while wards_done < ward_plan.len() && ward_plan[wards_done].0 <= t {
            let (wt, side, role, kind) = ward_plan[wards_done];
            let at = rng.jitter(pos[side.index()][role.index()], 250.0).clamp_map();
            events.push(GridEvent {
                kind: "ward-placed".into(),
                occurred_at_ms: wt,
                player_id: Some(player_id(side, role)),
                x: Some(at.x.round()),
                y: Some(at.y.round()),
                ward_type: Some(kind.into()),
                ..Default::default()
            });
            wards_done += 1;
        }
        for (i, o) in objectives.iter().enumerate() {
            if let Some((k, killer)) = o.kill
                && !kills_done[i] && k <= t {
                    kills_done[i] = true;
                    let pit = o.monster.pit();
                    events.push(GridEvent {
                        kind: "monster-killed".into(),
                        occurred_at_ms: k,
                        team_side: Some(if killer == Side::Blue { "blue" } else { "red" }.into()),
                        player_id: Some(player_id(killer, Role::Jungle)),
                        monster: Some(o.monster.as_str().into()),
                        x: Some(pit.x),
                        y: Some(pit.y),
                        ..Default::default()
                    });
                }
        }
        if t.is_multiple_of(SNAPSHOT_MS) {
            let mut positions = Vec::with_capacity(10);
            for side in Side::BOTH {
                for role in Role::ALL {
                    let p = pos[side.index()][role.index()];
                    positions.push((player_id(side, role), p.x.round(), p.y.round()));
                }
            }
            events.push(GridEvent {
                kind: "positions-snapshot".into(),
                occurred_at_ms: t,
                positions: Some(positions),
                ..Default::default()
            });
        }
        t += TICK_MS;
    }
    events.sort_by_key(|e| e.occurred_at_ms);

    let players = Side::BOTH
        .iter()
        .flat_map(|&side| {
            let si = side.index();
            let style = styles[si];
            let champs = champions[si].clone();
            Role::ALL.iter().map(move |&role| GridPlayer {
                id: player_id(side, role),
                name: style.players[role.index()].to_string(),
                side: if side == Side::Blue { "blue" } else { "red" }.into(),
                role: role.as_str().into(),
                champion: champs[role.index()].clone(),
            })
        })
        .collect();

    let doc = GridDoc {
        format: "grid-like/v1".into(),
        series_id: series_id.into(),
        game_id: game_id.into(),
        teams: vec![
            GridTeam { side: "blue".into(), name: blue.name.into() },
            GridTeam { side: "red".into(), name: red.name.into() },
        ],
        players,
        duration_ms: duration,
        info: MatchInfo::default(), // no patch: current timers, and no league to compare with
        events,
    };

    // Truth: objective wards are counted with exactly the analysis rule [spawn - 60 s, spawn).
    let sides = std::array::from_fn(|si| {
        let plan = &plans[si];
        let side = Side::BOTH[si];
        let mut formation_segments = [0u32; 3];
        for s in &plan.segments {
            formation_segments[s.formation as usize] += 1;
        }
        let mut objective_wards = [0u32; 4];
        for e in doc.events.iter().filter(|e| e.kind == "ward-placed") {
            let Some(pid) = &e.player_id else { continue };
            if pid.starts_with(if side == Side::Blue { 'b' } else { 'r' }) {
                for o in &objectives {
                    if e.occurred_at_ms + 60_000 >= o.spawn && e.occurred_at_ms < o.spawn {
                        objective_wards[o.monster as usize] += 1;
                    }
                }
            }
        }
        SideTruth {
            team: styles[si].name.to_string(),
            side,
            topside_start: plan.topside,
            first_camps: plan.camps.iter().take(3).copied().collect(),
            invaded: plan.invade,
            gank: plan.gank,
            lane_swap: plan.lane_swap,
            adc_mid_after14: plan.adc_mid,
            formation_segments,
            formation_timeline: plan.segments.iter().map(|s| (s.start, s.formation)).collect(),
            objective_wards,
            champions: champions[si].clone(),
        }
    });
    SimGame { doc, truth: GameTruth { game_id: game_id.to_string(), sides } }
}

/// The demo dataset: every pair of sample teams plays `games_per_pair` games, alternating sides.
pub fn sample_league(games_per_pair: usize, seed: u64) -> Vec<SimGame> {
    let teams = sample_teams();
    let mut out = Vec::new();
    let mut n = 0u64;
    for a in 0..teams.len() {
        for b in a + 1..teams.len() {
            for g in 0..games_per_pair {
                let (blue, red) = if g % 2 == 0 { (&teams[a], &teams[b]) } else { (&teams[b], &teams[a]) };
                let series = format!("S{}{}", a + 1, b + 1);
                let id = format!("ARGUS-{series}-G{}", g + 1);
                out.push(simulate(&id, &series, blue, red, seed.wrapping_add(n * 7_919)));
                n += 1;
            }
        }
    }
    out
}

/// What a schedule adds to the demo games, without touching how they were played: a date (a game day a week, each pair two days apart),
/// the winner (more barons; then more dragons; then more kills; then blue: objectives decide professional games more than kills), the bans
/// of every team's planted habit (`BAN_HABITS`) and a change of players (Red Lynx has had a new top laner for its last six games).
/// The analyses read the same positions and events as before.
/// Planted ban habits of the sample teams: mostly the champions their opponents like.
pub const BAN_HABITS: [(&str, &[&str]); 3] = [
    ("Team Azure", &["Lee Sin", "Nidalee", "Akali", "Kalista", "Draven", "Camille", "Jayce", "Elise", "Yone", "Ornn"]),
    ("Red Lynx", &["Azir", "Orianna", "Vi", "Sejuani", "Kai'Sa", "Jinx", "Maokai", "Rumble", "Zeri", "Taliyah"]),
    ("Stormbreak", &["Jayce", "Camille", "Akali", "LeBlanc", "Lee Sin", "Kai'Sa", "Renekton", "Aatrox", "Xayah", "Syndra"]),
];

pub fn add_schedule(games: &mut [SimGame]) {
    const FIRST_DAY_MS: u64 = 1_767_607_200_000; // 2026-01-05 10:00 UTC
    const DAY_MS: u64 = 86_400_000;
    for g in games.iter_mut() {
        let (pair, number) = g.doc.game_id.strip_prefix("ARGUS-S").and_then(|s| s.split_once("-G")).map_or((0, 1), |(p, n)| (p.parse::<u64>().unwrap_or(0), n.parse::<u64>().unwrap_or(1)));
        let pair = [12, 13, 23].iter().position(|&p| p == pair).unwrap_or(0) as u64;
        g.doc.info.date = argus_domain::adapter::iso_time(FIRST_DAY_MS + ((number - 1) * 7 + pair * 2) * DAY_MS);
        let side_name = |side: Side| if side == Side::Blue { "blue" } else { "red" };
        let monsters = |side: Side, monster: &str| g.doc.events.iter().filter(|e| e.kind == "monster-killed" && e.team_side.as_deref() == Some(side_name(side)) && e.monster.as_deref() == Some(monster)).count();
        let kills = |side: Side| g.doc.events.iter().filter(|e| e.kind == "champion-kill" && e.player_id.as_deref().is_some_and(|p| p.starts_with(if side == Side::Blue { 'b' } else { 'r' }))).count();
        let score = |s| (monsters(s, "baron"), monsters(s, "dragon"), kills(s));
        g.doc.info.winner = Some(if score(Side::Red) > score(Side::Blue) { Side::Red } else { Side::Blue });
        // Bans in the professional order (blue, red, blue, ...), from each team's habit, never a champion of this game or one banned already.
        let picked: Vec<String> = g.doc.players.iter().map(|p| p.champion.clone()).collect();
        let habits = Side::BOTH.map(|s| g.doc.teams.iter().find(|t| t.side == side_name(s)).and_then(|t| BAN_HABITS.iter().find(|h| h.0 == t.name)).map_or(&[][..], |h| h.1));
        let mut draft: Vec<argus_domain::DraftMove> = Vec::new();
        for turn in 0..10 {
            let side = Side::BOTH[turn % 2];
            if let Some(c) = habits[side.index()].iter().find(|c| !picked.iter().any(|p| p == *c) && !draft.iter().any(|d| d.champion == **c)) {
                draft.push(argus_domain::DraftMove { side, ban: true, champion: (*c).into() });
            }
        }
        g.doc.info.draft = draft;
    }
    let mut lynx: Vec<usize> = (0..games.len()).filter(|&i| games[i].doc.teams.iter().any(|t| t.name == "Red Lynx")).collect();
    lynx.sort_by(|&a, &b| games[a].doc.info.date.cmp(&games[b].doc.info.date));
    for &i in &lynx[..lynx.len().saturating_sub(6)] {
        let side = games[i].doc.teams.iter().find(|t| t.name == "Red Lynx").map(|t| t.side.clone()).unwrap_or_default();
        if let Some(p) = games[i].doc.players.iter_mut().find(|p| p.side == side && p.role == "top") {
            p.name = "Tusk".into();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use argus_domain::adapter::grid_to_timeline;

    #[test]
    fn a_schedule_changes_names_and_dates_but_no_play() {
        let plain = sample_league(8, 2026);
        let mut dressed = sample_league(8, 2026);
        add_schedule(&mut dressed);
        for (a, b) in plain.iter().zip(&dressed) {
            assert_eq!(serde_json::to_string(&a.doc.events).unwrap(), serde_json::to_string(&b.doc.events).unwrap());
            assert!(b.doc.info.date.starts_with("2026-") && b.doc.info.winner.is_some());
            let bans: Vec<&str> = b.doc.info.draft.iter().map(|d| d.champion.as_str()).collect();
            assert_eq!(bans.len(), 10, "{bans:?}");
            assert!(bans.iter().all(|c| !b.doc.players.iter().any(|p| p.champion == *c)), "a banned champion was played");
        }
        let lynx_top = |g: &SimGame| g.doc.players.iter().find(|p| p.role == "top" && g.doc.teams.iter().any(|t| t.name == "Red Lynx" && t.side == p.side)).map(|p| p.name.clone());
        let names: Vec<_> = dressed.iter().filter_map(lynx_top).collect();
        assert_eq!((names.iter().filter(|n| *n == "Tusk").count(), names.iter().filter(|n| *n == "Brute").count()), (10, 6));
        let mut dates: Vec<_> = dressed.iter().map(|g| g.doc.info.date.clone()).collect();
        dates.sort();
        dates.dedup();
        assert_eq!(dates.len(), dressed.len(), "one game a day");
    }

    #[test]
    fn deterministic_and_parseable() {
        let teams = sample_teams();
        let a = simulate("g", "s", &teams[0], &teams[1], 42);
        let b = simulate("g", "s", &teams[0], &teams[1], 42);
        let ja = serde_json::to_string(&a.doc).unwrap();
        assert_eq!(ja, serde_json::to_string(&b.doc).unwrap());
        let m = grid_to_timeline(&a.doc).unwrap();
        assert_eq!(m.sample_interval_ms(), SNAPSHOT_MS);
        assert!(m.duration >= 1_680_000);
        assert!(m.tracks.iter().all(|t| t.len() > 800));
        // Positions never leave the map.
        assert!(m.tracks.iter().flatten().all(|s| (0.0..=MAP_SIZE).contains(&s.pos.x) && (0.0..=MAP_SIZE).contains(&s.pos.y)));
    }

    #[test]
    fn planted_tendencies_show_up_in_truth() {
        let league = sample_league(8, 7);
        let mut lynx_botside = 0;
        let mut lynx_games = 0;
        for g in &league {
            for s in &g.truth.sides {
                if s.team == "Red Lynx" {
                    lynx_games += 1;
                    lynx_botside += (!s.topside_start) as u32;
                }
            }
        }
        assert_eq!(lynx_games, 16);
        assert!(lynx_botside >= 9, "{lynx_botside}/16");
    }
}
