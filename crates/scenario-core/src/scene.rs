//! One simulated game told on the map.
//!
//! What happens, when, and who comes out ahead is the model's (`sim`). The model has no positions: how ten players walk from one event to the
//! next is made up here so that it can be watched — junglers clear from their start, laners move with the wave that gold pushes, players roam,
//! place wards and go home, teams meet at the objectives and take their late formation, all around the walls. How much they walk, are at home and stand
//! apart is kept close to professional games (`argus-qa scene`). The page says that it is drawn.

use crate::plan::*;
use crate::sim::{Comp, EARLY_AT, GameOut, LATE_AT, Late, MARKS, SIDE, SimInput, near, sim_game, slots, wards_of};
use argus_domain::geo::{BARON_PIT, CENTER, Camp, Coord, DRAGON_PIT, Half, camp_pos};
use argus_domain::terrain::{Ground, along, lane_line};
use argus_domain::{Lane, Side, rules};
use serde::{Deserialize, Serialize};

/// A position of all ten players every so many seconds.
pub const STEP_S: usize = 5;
const PLAYERS: usize = 10;
/// Units per second.
const SPEED: f32 = 400.0;
/// Seconds it takes to get to a lane from anywhere.
const ACROSS: f32 = 38.0;
/// Radius of five players who stand together, so that they can be told apart on the map.
const GROUP: f32 = 640.0;
const LEVEL1_S: f32 = 46.0;
const END_S: f32 = 2100.0;

/// Which of the simulated games to show.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Which {
    /// Its gold curve is the closest to the median.
    Typical,
    /// The most typical one we win, or lose.
    Won,
    Lost,
    /// Won with the plan and lost with the default plan on the same luck, or the other way round.
    OnlyPlan,
    OnlyDefault,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Event {
    /// Seconds.
    pub t: f32,
    pub kind: &'static str,
    /// We came out ahead.
    pub us: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<GankLane>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<&'static str>,
    /// Gold in our favour.
    pub gold: f32,
    pub at: Coord,
}

#[derive(Serialize, Clone, Debug)]
pub struct Replay {
    pub win: bool,
    pub seconds: f32,
    pub events: Vec<Event>,
    /// `(minute, gold difference)`; the first is 0:00.
    pub gold: Vec<(f32, f32)>,
    /// `(second, gold difference)` as it changes with every event; what the events do not explain is spread evenly between the marks.
    pub curve: Vec<(f32, f32)>,
    /// `(player, from, to)` in seconds: in the fountain.
    pub dead: Vec<(usize, f32, f32)>,
    /// Players who recalled, in the same form.
    pub home: Vec<(usize, f32, f32)>,
    /// `(team, from, to, where)`: as many before an objective as the plan (or the opponent's habit) has.
    pub wards: Vec<(usize, f32, f32, Coord)>,
    pub their_start: JungleStart,
    pub their_formation: LateFormation,
    /// Us: top, jungle, mid, bot, support; then them. Rows of ten, one every [`STEP_S`] seconds.
    #[serde(skip)]
    pub positions: Vec<Coord>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Show {
    pub game: u32,
    pub games: u32,
    pub won: u32,
    /// Games that only the plan wins, and only the default plan.
    pub only_plan: u32,
    pub only_default: u32,
    pub step_s: usize,
    pub plan: Replay,
    pub default: Replay,
}

/// Their jungler's usual way in the first four minutes, a point every 5 s, by the half of the map it starts on (top, bottom).
pub type Paths = [Option<Vec<Coord>>; 2];

/// Picks a game and tells it twice on the same luck: with the plan and with the default plan. `None` if there is no such game.
pub fn show(inp: &SimInput, which: Which, paths: &Paths) -> Option<Show> {
    type Row = (bool, bool, [f32; 7]);
    let default = SimInput { plan: Plan::default(), ..inp.clone() };
    let runs = inp.runs.clamp(1, 20_000);
    let game = |i: &SimInput, g: u32| sim_game(i, &slots(i.seed, g as u64));
    let all: Vec<Row> = (0..runs)
        .map(|g| {
            let o = game(inp, g);
            (o.win, game(&default, g).win, o.gold_at)
        })
        .collect();
    let chosen: Vec<usize> = (0..all.len())
        .filter(|&i| match which {
            Which::Typical => true,
            Which::Won => all[i].0,
            Which::Lost => !all[i].0,
            Which::OnlyPlan => all[i].0 && !all[i].1,
            Which::OnlyDefault => !all[i].0 && all[i].1,
        })
        .collect();
    // Distance from the median curve of the games asked for; later minutes spread more and count accordingly less.
    let middle: [(f32, f32); 7] = std::array::from_fn(|m| {
        let mut v: Vec<f32> = chosen.iter().map(|&i| all[i].2[m]).collect();
        v.sort_by(f32::total_cmp);
        let at = |q: f32| v.get((v.len().saturating_sub(1) as f32 * q) as usize).copied().unwrap_or(0.0);
        (at(0.5), (at(0.75) - at(0.25)).max(1.0))
    });
    let far = |i: usize| (0..7).map(|m| ((all[i].2[m] - middle[m].0) / middle[m].1).abs()).sum::<f32>();
    let g = chosen.into_iter().min_by(|&a, &b| far(a).total_cmp(&far(b)))? as u32;
    let count = |f: &dyn Fn(&Row) -> bool| all.iter().filter(|x| f(x)).count() as u32;
    Some(Show {
        game: g,
        games: runs,
        won: count(&|x| x.0),
        only_plan: count(&|x| x.0 && !x.1),
        only_default: count(&|x| !x.0 && x.1),
        step_s: STEP_S,
        plan: tell(inp, &game(inp, g), paths, g as u64),
        default: tell(&default, &game(&default, g), paths, g as u64),
    })
}

// ------------------------------------------------------------------ places

/// The six camps of a side in the order of a clear from that half of the map.
fn clear(side: Side, start: JungleStart) -> [Coord; 6] {
    let half = if start == JungleStart::Topside { Half::Top } else { Half::Bot };
    let order = if Camp::Blue.half(side) == half {
        [Camp::Blue, Camp::Gromp, Camp::Wolves, Camp::Raptors, Camp::Red, Camp::Krugs]
    } else {
        [Camp::Red, Camp::Krugs, Camp::Raptors, Camp::Wolves, Camp::Blue, Camp::Gromp]
    };
    order.map(|c| camp_pos(c, side))
}

/// Five players next to each other instead of on one spot.
fn beside(at: Coord, role: usize, team: usize, radius: f32) -> Coord {
    let a = role as f32 * std::f32::consts::TAU / 5.0 + team as f32 * 0.63;
    at.offset(radius * a.cos(), radius * a.sin()).clamp_map()
}

// ------------------------------------------------------------------ one game

const TOP: usize = 0;
const JUNGLE: usize = 1;
const MID: usize = 2;
const BOT: usize = 3;
const SUPPORT: usize = 4;
const ALL: [usize; 5] = [TOP, JUNGLE, MID, BOT, SUPPORT];

/// Index 0 is us, 1 is them.
struct Stage<'a> {
    sides: [Side; 2],
    starts: [JungleStart; 2],
    swaps: [bool; 2],
    formations: [LateFormation; 2],
    /// Who plays the side lane alone in a 1-4.
    splitters: [usize; 2],
    gold: &'a [(f32, f32)],
    ground: &'static Ground,
    /// Top, mid, bot with their lengths.
    lines: [(Vec<Coord>, f32); 3],
    /// Makes the small things differ from game to game and player to player.
    luck: u64,
    path: Option<&'a [Coord]>,
    /// When the first clear is over: the jungler's first gank, or 3:20.
    clear_end: [f32; 2],
    /// `(from, to, player, where)`: later ones count more.
    orders: Vec<(f32, f32, usize, Coord)>,
}

impl Stage<'_> {
    fn forward(&self, team: usize) -> f32 {
        if self.sides[team] == Side::Blue { 1.0 } else { -1.0 }
    }

    /// Where the two teams meet in a lane: gold pushes it towards the poorer team's base.
    fn meeting(&self, lane: GankLane, t: f32) -> f32 {
        let min = t / 60.0;
        let i = self.gold.partition_point(|g| g.0 <= min).clamp(1, self.gold.len() - 1);
        let ((a, ga), (b, gb)) = (self.gold[i - 1], self.gold[i]);
        let gold = ga + (gb - ga) * ((min - a) / (b - a).max(1e-3)).clamp(0.0, 1.0);
        // Waves come and go: about 1,000 units either way in the side lanes, less in mid.
        let wave = (t / (12.0 + lane as usize as f32 * 1.7) + self.noise(90 + lane as usize, 0) * 6.0).sin() * if lane == GankLane::Mid { 0.04 } else { 0.05 };
        0.5 + self.forward(0) * 0.22 * (gold / 9_000.0).clamp(-1.0, 1.0) + wave
    }

    /// 0 to 1, always the same for the same game, player and occasion.
    fn noise(&self, player: usize, k: usize) -> f32 {
        let mut z = self.luck ^ (player as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (k as u64 + 1).wrapping_mul(0xC2B2_AE3D_27D4_EB4F);
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) >> 40) as f32 / (1u64 << 24) as f32
    }

    /// Nobody stands still: -1 to 1, smooth, every 15 to 30 seconds to and fro.
    fn sway(&self, player: usize, axis: usize, t: f32) -> f32 {
        let turn = |period: f32, k: usize| (std::f32::consts::TAU * (t / period + self.noise(player, 40 + axis * 4 + k))).sin();
        0.65 * turn(21.0 + 8.0 * self.noise(player, 30 + axis), 0) + 0.35 * turn(11.0 + 4.0 * self.noise(player, 34 + axis), 1)
    }

    fn line(&self, lane: GankLane) -> &(Vec<Coord>, f32) {
        &self.lines[if lane == GankLane::Top { 0 } else if lane == GankLane::Bot { 2 } else { 1 }]
    }
    fn on_lane(&self, lane: GankLane, s: f32) -> Coord {
        along(&self.line(lane).0, s)
    }

    fn lane_of(&self, team: usize, role: usize, t: f32) -> GankLane {
        if t < 840.0 {
            let swapped = self.swaps[team] && t < 480.0;
            return match role {
                MID => GankLane::Mid,
                TOP if !swapped => GankLane::Top,
                TOP => GankLane::Bot,
                _ if swapped => GankLane::Top,
                _ => GankLane::Bot,
            };
        }
        // After the laning phase the bot lane takes mid, in every formation; from 20:00 on the formation says who stays in a side lane.
        let alone = t < 1200.0
            || match self.formations[team] {
                LateFormation::Grouped => false,
                LateFormation::OneFour => role == self.splitters[team],
                LateFormation::OneThreeOne => true,
            };
        match role {
            TOP if alone => GankLane::Top,
            MID if alone => GankLane::Bot,
            _ => GankLane::Mid,
        }
    }

    /// Where a player is when nothing special happens.
    fn usual(&self, team: usize, role: usize, t: f32) -> Coord {
        let side = self.sides[team];
        if t < 6.0 {
            return beside(side.fountain(), role, team, 250.0);
        }
        if role == JUNGLE && t < 1200.0 {
            let (first, end) = (rules::CAMP_FIRST_SPAWN as f32 / 1000.0, self.clear_end[team]);
            if team == 1
                && let Some(p) = self.path.filter(|p| t < end.min((p.len() * STEP_S) as f32))
            {
                return p[t as usize / STEP_S];
            }
            let camps = clear(side, self.starts[team]);
            if t < end {
                return camps[(((t - first).max(0.0) * 5.0 / (end - first)) as usize).min(5)];
            }
            // Later the crabs in the river belong to the round, too.
            let k = ((t - end) / 17.0) as usize;
            let crab = RIVER[(k / 7) % 2];
            return beside(if k % 7 == 6 { crab } else { camps[k % 7] }, k % 5, team, 180.0);
        }
        let (me, lane) = (team * 5 + role, self.lane_of(team, role, t));
        let f = self.forward(team);
        let length = self.line(lane).1;
        let centre = self.meeting(lane, t) - f * 950.0 / length;
        if lane == GankLane::Mid && t >= 840.0 {
            // The group at mid: apart, and always moving a little.
            return beside(self.on_lane(lane, centre), role, team, GROUP).offset(620.0 * self.sway(me, 0, t), 620.0 * self.sway(me, 1, t));
        }
        let s = centre + 760.0 * self.sway(me, 0, t) / length;
        let (a, b) = (self.on_lane(lane, s - 0.01), self.on_lane(lane, s + 0.01));
        // Across the lane; two in one lane keep to their sides of it.
        let across = 260.0 * self.sway(me, 1, t) + if role == BOT { 260.0 } else if role == SUPPORT { -260.0 } else { 0.0 };
        let d = a.dist(b).max(1.0);
        self.on_lane(lane, s).offset(-(b.y - a.y) / d * across, (b.x - a.x) / d * across)
    }

    /// Trips that belong to every game but decide nothing: to the river and back, a look into the jungle, a side wave. Events come later and count more.
    fn habits(&mut self, end: f32) {
        for me in 0..PLAYERS {
            let (team, role) = (me / 5, me % 5);
            let own = clear(self.sides[team], JungleStart::Topside);
            let mut t = 115.0 + 60.0 * self.noise(me, 0);
            for k in 1.. {
                if t > end - 60.0 {
                    break;
                }
                let dice = self.noise(me, 100 + k);
                let side = (dice * 2.0) as usize;
                let (at, stay, pause) = if t < 840.0 {
                    match role {
                        TOP => (RIVER[0], 14.0, 170.0),
                        MID => (RIVER[side], 15.0, 150.0),
                        SUPPORT => (if dice < 0.6 { RIVER[1] } else { DRAGON_PIT }, 15.0, 130.0),
                        BOT => (self.on_lane(GankLane::Bot, 0.5 - self.forward(team) * 0.12), 12.0, 110.0),
                        _ => break, // the jungler is on the way anyway
                    }
                } else if self.lane_of(team, role, t) == GankLane::Mid {
                    ([RIVER[0], RIVER[1], own[0], own[4], own[2], own[3]][(dice * 6.0) as usize % 6], 22.0, if t < 1200.0 { 24.0 } else { 46.0 })
                } else {
                    (self.on_lane(self.lane_of(team, role, t), 0.5 - self.forward(team) * 0.14), 20.0, 70.0)
                };
                self.order(t, t + stay, team, &[role], at, 500.0);
                t += stay + pause * (0.6 + 0.8 * self.noise(me, 200 + k));
            }
        }
    }

    /// When players go home: not shortly before something happens.
    fn recalls(&self, end: f32, events: &[Event]) -> Vec<(usize, f32, f32)> {
        let mut home = Vec::new();
        for me in 0..PLAYERS {
            let mut t = 235.0 + 110.0 * self.noise(me, 1);
            for k in 0.. {
                while events.iter().any(|e| e.t > t - 14.0 && e.t < t + 68.0) {
                    t += 10.0;
                }
                if t > end - 75.0 {
                    break;
                }
                let shop = if t < 840.0 { 5.0 } else { 10.0 } + 8.0 * self.noise(me, 300 + k);
                home.push((me, t, t + shop));
                // From 20:00 on a team goes home together, so that its formation shows in between.
                t = if t < 840.0 {
                    t + 150.0 + 60.0 * self.noise(me, 400 + k)
                } else if t < 1080.0 {
                    t + 105.0 + 60.0 * self.noise(me, 400 + k)
                } else {
                    let team = me / 5 * 5;
                    let next = |n: usize| 1200.0 + 130.0 * n as f32 + 40.0 * self.noise(team, 600 + n);
                    (0..).map(next).find(|x| *x > t + 45.0).unwrap_or(end) + 5.0 * (me % 5) as f32
                };
            }
        }
        home
    }

    fn order(&mut self, from: f32, to: f32, team: usize, roles: &[usize], at: Coord, radius: f32) {
        let ground = self.ground;
        self.orders.extend(roles.iter().map(|&r| (from, to, team * 5 + r, ground.nearest(beside(at, r, team, radius)))));
    }

    /// A little towards the own base.
    fn behind(&self, team: usize, at: Coord, units: f32) -> Coord {
        let home = self.sides[team].fountain();
        at.lerp(home, (units / at.dist(home).max(1.0)).min(1.0))
    }

    /// The jungler of `team` comes to a lane; `met`: so does the other one.
    fn gank(&mut self, team: usize, lane: GankLane, t: f32, met: bool) -> Coord {
        let at = self.on_lane(lane, self.meeting(lane, t));
        self.order(t - ACROSS, t + 9.0, team, &[JUNGLE], at, 420.0);
        if met {
            self.order(t - ACROSS, t + 9.0, 1 - team, &[JUNGLE], at, 420.0);
        }
        at
    }

    /// Both teams come for an objective: whoever takes it stands in the pit, the others stay away.
    fn contest(&mut self, t: f32, pit: Coord, roles: [&[usize]; 2], us: bool, lead: f32, stay: f32) {
        for (team, roles) in roles.into_iter().enumerate() {
            let away = if (team == 0) == us { 200.0 } else { 1_700.0 };
            self.order(t - lead, t + stay, team, roles, self.behind(team, pit, away), GROUP);
        }
    }

    /// Whom a gank in this lane is about.
    fn laner(&self, team: usize, lane: GankLane, t: f32) -> usize {
        [TOP, MID, BOT].into_iter().find(|&r| self.lane_of(team, r, t) == lane).unwrap_or(MID)
    }
}

/// Where wards before dragon stand; before Herald and Baron the same on the other side.
const WARD_SPOTS: [(f32, f32); 12] = [(8_700.0, 6_100.0), (10_500.0, 5_700.0), (11_700.0, 4_400.0), (9_900.0, 5_100.0), (11_500.0, 3_300.0), (8_000.0, 5_800.0), (9_300.0, 6_900.0), (12_100.0, 5_400.0), (10_400.0, 6_700.0), (8_800.0, 4_900.0), (10_300.0, 3_100.0), (12_500.0, 3_200.0)];
/// The crabs: top and bottom river.
const RIVER: [Coord; 2] = [Coord::new(4_400.0, 9_600.0), Coord::new(10_500.0, 5_300.0)];

/// Gold over time from the marks of the model and what its events gave.
fn curve(marks: &[(f32, f32)], events: &[Event], seconds: f32) -> Vec<(f32, f32)> {
    let mut out = vec![(0.0, 0.0)];
    for w in marks.windows(2) {
        let (from, to) = (w[0].0 * 60.0, (w[1].0 * 60.0).min(seconds));
        if from >= to {
            break;
        }
        let inside: Vec<&Event> = events.iter().filter(|e| e.t > from && e.t <= to && e.kind != "end").collect();
        let rest = w[1].1 - w[0].1 - inside.iter().map(|e| e.gold).sum::<f32>();
        let mut got = 0.0;
        for e in inside {
            let before = w[0].1 + got + rest * (e.t - from) / (to - from);
            got += e.gold;
            out.extend([(e.t, before), (e.t, before + e.gold)]);
        }
        out.push((to, w[1].1));
    }
    out
}

fn tell(inp: &SimInput, o: &GameOut, paths: &Paths, luck: u64) -> Replay {
    let (s, plan) = (&o.story, inp.plan);
    let opp = s.opp.expect("every game has an opponent");
    let ours = if inp.blue == Some(false) { Side::Red } else { Side::Blue };
    let gold: Vec<(f32, f32)> = std::iter::once((0.0, 0.0)).chain(MARKS.into_iter().zip(o.gold_at)).collect();
    let last = s.late.iter().rposition(|e| e.is_some()).unwrap_or(0);
    let seconds = if o.early_end { LATE_AT[last].0 * 60.0 + 70.0 } else { END_S };
    let splitter = |c: &Comp| if c.roles[MID][SIDE] > c.roles[TOP][SIDE] { MID } else { TOP };
    let (we_gank, they_gank) = (plan.first_gank != GankLane::None, opp.gank != GankLane::None);
    // Waiting for them works best where our clear ends: there our jungler is shown in time.
    let turned = s.their_gank >= 400.0;
    let waits = they_gank && (turned || (plan.jungle_focus == JungleFocus::CounterGank && near(plan.jungle_start, opp.gank) > 0.5));
    // The model does not mind two lanes at once. On the map our own gank then comes after the one we waited for.
    let our_gank_s = if waits && plan.first_gank != opp.gank && (s.our_gank_s - opp.gank_s).abs() < 9.0 + ACROSS { opp.gank_s + 9.0 + ACROSS } else { s.our_gank_s };
    let mut st = Stage {
        sides: [ours, ours.other()],
        starts: [plan.jungle_start, opp.start],
        swaps: [plan.lane_swap, opp.lane_swap],
        formations: [plan.late_formation, opp.formation],
        splitters: [splitter(&inp.us), splitter(&inp.them)],
        gold: &gold,
        ground: Ground::get(),
        lines: Lane::ALL.map(|l| {
            let line = lane_line(l);
            let length = line.windows(2).map(|w| w[0].dist(w[1])).sum();
            (line, length)
        }),
        luck: inp.seed.wrapping_mul(0x9E37_79B9) ^ luck,
        path: paths[(opp.start == JungleStart::Botside) as usize].as_deref(),
        clear_end: [if waits { opp.gank_s.min(our_gank_s) } else if we_gank { our_gank_s } else { 200.0 }, if they_gank { opp.gank_s } else { 200.0 }],
        orders: Vec::new(),
    };
    let mut events: Vec<Event> = Vec::new();
    let mut dead: Vec<(usize, f32, f32)> = Vec::new();
    let mut wards: Vec<(usize, f32, f32, Coord)> = Vec::new();
    st.habits(seconds);

    // Level 1 ------------------------------------------------------------
    if let Some(won) = s.level1 {
        let (kind, attacker) = match (plan.level1, opp.invade) {
            (Level1::Invade, true) => ("clash", 0),
            (Level1::Invade, false) => ("invade", 0),
            (Level1::Defend, _) => ("defend", 1),
            (Level1::Standard, _) => ("caught", 1),
        };
        let home = 1 - attacker;
        let at = if kind == "clash" { CENTER } else { clear(st.sides[home], st.starts[home])[0] };
        let defenders: &[usize] = if kind == "caught" { &[JUNGLE, MID] } else { &ALL };
        st.order(6.0, LEVEL1_S + 8.0, attacker, &ALL, st.behind(attacker, at, 700.0), 350.0);
        st.order(6.0, LEVEL1_S + 8.0, home, defenders, st.behind(home, at, 500.0), 350.0);
        if let Some(first) = o.first_blood {
            dead.push((if first { 5 + JUNGLE } else { JUNGLE }, LEVEL1_S + 4.0, LEVEL1_S + 14.0));
        }
        events.push(Event { t: LEVEL1_S, kind, us: won, lane: None, note: o.first_blood.map(|_| "first_blood"), gold: o.contrib[0], at });
    }

    // First ganks ------------------------------------------------------------
    if they_gank {
        let at = st.gank(1, opp.gank, opp.gank_s, waits);
        if s.their_gank <= -350.0 {
            dead.push((st.laner(0, opp.gank, opp.gank_s), opp.gank_s + 4.0, opp.gank_s + 16.0));
        } else if turned {
            dead.push((5 + JUNGLE, opp.gank_s + 4.0, opp.gank_s + 16.0));
        }
        events.push(Event { t: opp.gank_s, kind: "their_gank", us: s.their_gank > 0.0, lane: Some(opp.gank), note: turned.then_some("countered"), gold: s.their_gank, at });
    }
    if we_gank {
        let (t, punished) = (our_gank_s, s.our_gank <= -350.0);
        let at = st.gank(0, plan.first_gank, t, punished);
        if s.our_gank > 0.0 {
            dead.push((5 + st.laner(1, plan.first_gank, t), t + 4.0, t + 16.0));
        } else if punished {
            dead.push((JUNGLE, t + 4.0, t + 16.0));
        }
        events.push(Event { t, kind: "our_gank", us: s.our_gank > 0.0, lane: Some(plan.first_gank), note: punished.then_some("punished"), gold: s.our_gank, at });
    }

    // Vision ------------------------------------------------------------
    let objectives = EARLY_AT.iter().enumerate().map(|(k, m)| (m * 60.0, k == 1 || k == 3)).chain(LATE_AT.iter().enumerate().filter(|(k, e)| e.1 != Late::Segment && s.late[*k].is_some()).map(|(_, e)| (e.0 * 60.0, e.1 == Late::Baron)));
    for (n, (t, topside)) in objectives.enumerate() {
        let spot = |i: usize| {
            let (x, y) = WARD_SPOTS[i % WARD_SPOTS.len()];
            st.ground.nearest(if topside { Coord::new(x, y).rotate() } else { Coord::new(x, y) })
        };
        for (team, count) in [wards_of(plan.vision), opp.wards.round()].into_iter().enumerate() {
            let first = (st.noise(team, 500 + n) * WARD_SPOTS.len() as f32) as usize;
            let at: Vec<Coord> = (0..count as usize).map(|i| spot(first + i).offset(if team == 0 { -130.0 } else { 130.0 }, 0.0)).collect();
            wards.extend(at.iter().enumerate().map(|(i, &c)| (team, t - 58.0 + 5.0 * i as f32, t + 14.0, c)));
            // Support and jungler are there first; with more wards they see more places.
            for (i, role) in [SUPPORT, JUNGLE].into_iter().enumerate() {
                for (leg, c) in at.iter().skip(i).step_by(2).take(3 - i).enumerate() {
                    st.order(t - 66.0 + 10.0 * leg as f32, t - 66.0 + 10.0 * (leg + 1) as f32, team, &[role], *c, 60.0);
                }
            }
        }
    }

    // Objectives ------------------------------------------------------------
    for (k, &(us, gold)) in s.early.iter().enumerate() {
        let t = EARLY_AT[k] * 60.0;
        let (kind, topside) = [("dragon", false), ("grubs", true), ("dragon", false), ("herald", true), ("dragon", false)][k];
        let at = if topside { BARON_PIT } else { DRAGON_PIT };
        let roles: &[usize] = if t >= 840.0 { &ALL } else if topside { &[TOP, JUNGLE, MID, SUPPORT] } else { &[JUNGLE, MID, BOT, SUPPORT] };
        // With the other side of the map as the plan's focus, a lost objective is given up for plates over there.
        let traded = !us && matches!((plan.objective_focus, topside), (ObjectiveFocus::Dragon, true) | (ObjectiveFocus::TopSide, false));
        st.contest(t, at, [if traded { &[] } else { roles }, roles], us, 34.0, 10.0);
        events.push(Event { t, kind, us, lane: None, note: traded.then_some("traded"), gold, at });
    }

    // Late game ------------------------------------------------------------
    for (k, (min, what)) in LATE_AT.iter().enumerate() {
        let Some((us, gold)) = s.late[k] else { continue };
        let t = min * 60.0;
        let (kind, at) = match what {
            Late::Dragon => ("dragon", DRAGON_PIT),
            Late::Baron => ("baron", BARON_PIT),
            Late::Segment => ("fight", st.on_lane(GankLane::Mid, st.meeting(GankLane::Mid, t))),
        };
        if *what == Late::Segment {
            // The winner pushes on, the loser falls back behind the own towers.
            for team in 0..2 {
                let f = st.forward(team);
                for role in ALL {
                    let lane = st.lane_of(team, role, t);
                    let goal = if (team == 0) == us { (st.meeting(lane, t) + f * 0.16).clamp(0.08, 0.92) } else { 0.5 - f * 0.38 };
                    st.order(t + 2.0, t + 24.0, team, &[role], st.on_lane(lane, goal), GROUP);
                }
            }
        } else {
            st.contest(t, at, [&ALL, &ALL], us, 22.0, 5.0);
        }
        events.push(Event { t, kind, us, lane: None, note: (s.soul_at == Some(k)).then_some("soul"), gold, at });
    }
    let loser = o.win as usize;
    let nexus = st.sides[loser].landmark(Coord::new(1_700.0, 1_700.0));
    st.order(seconds - 42.0, seconds + 1.0, 1 - loser, &ALL, nexus, 600.0);
    st.order(seconds - 42.0, seconds + 1.0, loser, &ALL, st.behind(loser, nexus, 700.0), 450.0);
    events.push(Event { t: seconds, kind: "end", us: o.win, lane: None, note: o.early_end.then_some("early"), gold: 0.0, at: nexus });
    events.sort_by(|a, b| a.t.total_cmp(&b.t));

    let home = st.recalls(seconds, &events);

    // Walk ------------------------------------------------------------
    // Every player's own deaths, recalls and orders: each second looks at a few entries instead of everybody's (2,100 seconds x 10 players).
    let of = |list: &[(usize, f32, f32)]| -> [Vec<(f32, f32)>; PLAYERS] { std::array::from_fn(|i| list.iter().filter(|d| d.0 == i).map(|d| (d.1, d.2)).collect()) };
    let (dead_of, home_of) = (of(&dead), of(&home));
    let orders_of: [Vec<(f32, f32, Coord)>; PLAYERS] = std::array::from_fn(|i| st.orders.iter().filter(|o| o.2 == i).map(|o| (o.0, o.1, o.3)).collect());
    let away = |list: &[(f32, f32)], t: f32| list.iter().any(|d| t >= d.0 && t < d.1);
    let mut now: [Coord; PLAYERS] = std::array::from_fn(|i| st.usual(i / 5, i % 5, 0.0));
    let mut ways: [(Coord, Vec<Coord>); PLAYERS] = std::array::from_fn(|i| (now[i], Vec::new()));
    let end = seconds as usize / STEP_S * STEP_S;
    let mut positions = Vec::with_capacity((end / STEP_S + 1) * PLAYERS);
    for second in 0..=end {
        let t = second as f32;
        for (i, p) in now.iter_mut().enumerate() {
            let (team, role) = (i / 5, i % 5);
            if away(&dead_of[i], t) || away(&home_of[i], t) {
                *p = beside(st.sides[team].fountain(), role, team, 250.0);
                ways[i].1.clear();
                continue;
            }
            // Eight seconds on the spot before a recall.
            if home_of[i].iter().any(|h| t >= h.0 - 8.0 && t < h.0) {
                continue;
            }
            let goal = orders_of[i].iter().rev().find(|o| t >= o.0 && t < o.1).map_or_else(|| st.ground.nearest(st.usual(team, role, t).clamp_map()), |o| o.2);
            let (aim, way) = &mut ways[i];
            if way.is_empty() || aim.dist(goal) > 150.0 {
                (*aim, *way) = (goal, st.ground.way(*p, goal));
            }
            let mut left = SPEED;
            while let Some(&corner) = way.first() {
                let d = p.dist(corner);
                if d > left {
                    *p = p.lerp(corner, left / d);
                    break;
                }
                left -= d;
                *p = corner;
                way.remove(0);
            }
        }
        if second.is_multiple_of(STEP_S) {
            positions.extend(now);
        }
    }
    let curve = curve(&gold, &events, seconds);
    Replay { win: o.win, seconds, events, gold, curve, dead, home, wards, their_start: opp.start, their_formation: opp.formation, positions }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sim::{Opponent, simulate};

    fn input(plan: Plan, blue: bool, seed: u64) -> SimInput {
        let opponent = Opponent { gank_share: [0.5, 0.2, 0.2], invade_rate: 0.4, formation: [0.4, 0.3, 0.3], lane_swap_rate: 0.3, ..Opponent::default() };
        SimInput { us: Comp::neutral(), them: Comp::neutral(), opponent, plan, runs: 400, seed, blue: Some(blue) }
    }
    fn plans() -> Vec<Plan> {
        let base = Plan::default();
        std::iter::once(base).chain(base.neighbours().into_iter().map(|n| n.1)).collect()
    }
    const NONE: Paths = [None, None];

    #[test]
    fn the_chosen_game_is_one_of_the_simulated_ones() {
        let inp = input(Plan { level1: Level1::Defend, jungle_focus: JungleFocus::CounterGank, jungle_start: JungleStart::Botside, ..Plan::default() }, true, 3);
        let r = simulate(&inp);
        for which in [Which::Typical, Which::Won, Which::Lost, Which::OnlyPlan, Which::OnlyDefault] {
            let s = show(&inp, which, &NONE).unwrap();
            assert!((s.won as f32 / s.games as f32 - r.win_rate).abs() < 1e-6);
            match which {
                Which::Typical => {
                    // Between the quartiles at every mark.
                    assert!(s.plan.gold[1..].iter().zip(&r.gold).all(|(g, b)| g.1 > b.p25 && g.1 < b.p75), "{:?} vs {:?}", s.plan.gold, r.gold);
                }
                Which::Won => assert!(s.plan.win),
                Which::Lost => assert!(!s.plan.win),
                Which::OnlyPlan => assert!(s.plan.win && !s.default.win && s.only_plan > 0),
                Which::OnlyDefault => assert!(!s.plan.win && s.default.win && s.only_default > 0),
            }
            // The same luck: the opponent does the same in both.
            assert_eq!((s.plan.their_start, s.plan.their_formation), (s.default.their_start, s.default.their_formation));
        }
        let same = show(&input(Plan::default(), true, 3), Which::Typical, &NONE).unwrap();
        assert_eq!((same.only_plan, same.only_default), (0, 0));
        assert_eq!(same.plan.events, same.default.events);
        assert!(show(&input(Plan::default(), true, 3), Which::OnlyPlan, &NONE).is_none());
    }

    #[test]
    fn the_events_are_the_models() {
        for (i, plan) in plans().into_iter().enumerate() {
            let inp = input(plan, i % 2 == 0, i as u64);
            for g in 0..4 {
                let o = sim_game(&inp, &slots(inp.seed, g));
                let r = tell(&inp, &o, &NONE, g);
                assert!(r.events.windows(2).all(|w| w[0].t <= w[1].t));
                let sum = |from: f32, to: f32| r.events.iter().filter(|e| e.t >= from && e.t < to && e.kind != "end").map(|e| e.gold).sum::<f32>();
                assert!((sum(300.0, 1250.0) - o.contrib[3]).abs() < 0.5, "objectives: {} vs {}", sum(300.0, 1250.0), o.contrib[3]);
                assert!((sum(1250.0, 9e9) - o.contrib[4]).abs() < 0.5, "late: {} vs {}", sum(1250.0, 9e9), o.contrib[4]);
                assert_eq!(r.events.last().map(|e| (e.kind, e.us)), Some(("end", o.win)));
                assert_eq!(r.events.iter().any(|e| e.kind == "our_gank"), plan.first_gank != GankLane::None);
                // The gold curve runs through the model's marks and jumps by what an event gave.
                let at = |t: f32| r.curve.iter().rev().find(|c| c.0 <= t).unwrap().1;
                assert!(r.gold.iter().filter(|g| g.0 * 60.0 <= r.seconds).all(|g| (at(g.0 * 60.0) - g.1).abs() < 0.5), "{:?} vs {:?}", r.gold, r.curve);
                assert!(r.curve.windows(2).all(|w| w[0].0 <= w[1].0));
                let baron = r.events.iter().find(|e| e.kind == "baron").unwrap();
                let jump = r.curve.windows(2).find(|w| w[0].0 == baron.t && w[1].0 == baron.t).unwrap();
                assert!((jump[1].1 - jump[0].1 - baron.gold).abs() < 0.5);
                // As many wards before the first dragon as the plan says.
                assert_eq!(r.wards.iter().filter(|w| w.0 == 0 && w.1 < 360.0 && w.2 > 360.0).count(), wards_of(plan.vision) as usize);
            }
        }
    }

    #[test]
    fn players_walk_and_are_where_it_happens() {
        for (i, plan) in plans().into_iter().enumerate() {
            let inp = input(plan, i % 2 == 0, 40 + i as u64);
            for g in 0..4 {
                let r = tell(&inp, &sim_game(&inp, &slots(inp.seed, g)), &NONE, g);
                let rows = r.positions.len() / PLAYERS;
                assert_eq!(rows, r.seconds as usize / STEP_S + 1);
                let at = |t: f32, p: usize| r.positions[((t / STEP_S as f32).round() as usize).min(rows - 1) * PLAYERS + p];
                let was_dead = |p: usize, t: f32| r.dead.iter().chain(&r.home).any(|d| d.0 == p && t >= d.1 - 1.0 && t <= d.2 + STEP_S as f32);
                for k in 1..rows {
                    for p in 0..PLAYERS {
                        let (a, b) = (r.positions[(k - 1) * PLAYERS + p], r.positions[k * PLAYERS + p]);
                        assert!((0.0..=15_000.0).contains(&b.x) && (0.0..=15_000.0).contains(&b.y));
                        assert!(Ground::get().nearest(b).dist(b) < 130.0, "player {p} is in a wall at {}: {b:?}", k * STEP_S);
                        assert!(a.dist(b) <= SPEED * STEP_S as f32 + 1.0 || was_dead(p, (k * STEP_S) as f32), "player {p} jumps at {}", k * STEP_S);
                    }
                }
                for e in &r.events {
                    let there = |team: usize| (0..5).filter(|&x| at(e.t, team * 5 + x).dist(e.at) < 1_900.0).count();
                    let away = |p: usize| at(e.t, p).dist(e.at);
                    if e.note == Some("countered") {
                        assert!(away(JUNGLE) < 1_000.0 || was_dead(JUNGLE, e.t), "nobody turned their gank around at {}", e.t);
                    }
                    match e.kind {
                        "our_gank" => assert!(away(JUNGLE) < 1_000.0 || was_dead(JUNGLE, e.t), "our jungler is {} away at {} ({plan:?})", away(JUNGLE), e.t),
                        "their_gank" => assert!(away(5 + JUNGLE) < 1_000.0 || was_dead(5 + JUNGLE, e.t), "their jungler is {} away at {}", away(5 + JUNGLE), e.t),
                        "dragon" | "grubs" | "herald" | "baron" => assert!(there(!e.us as usize) >= 3, "{} at {}: {} players", e.kind, e.t, there(!e.us as usize)),
                        _ => {}
                    }
                }
            }
        }
    }

    #[test]
    fn junglers_start_where_the_plan_says_and_late_formations_show() {
        for (start, blue) in [(JungleStart::Topside, true), (JungleStart::Botside, true), (JungleStart::Topside, false), (JungleStart::Botside, false)] {
            let quiet = Opponent { invade_rate: 0.0, formation: [0.0, 0.0, 1.0], ..Opponent::default() };
            let inp = SimInput { opponent: quiet, ..input(Plan { jungle_start: start, late_formation: LateFormation::OneThreeOne, ..Plan::default() }, blue, 9) };
            let o = (0..200).map(|g| sim_game(&inp, &slots(9, g))).find(|o| !o.early_end).unwrap();
            let r = tell(&inp, &o, &NONE, 1);
            let p = r.positions[(70 / STEP_S) * PLAYERS + JUNGLE];
            assert_eq!(p.y > p.x, start == JungleStart::Topside, "{start:?} blue {blue}: {p:?}");
            // Between two events, 24:00 to 26:30: most of the time one of ours in each side lane; they are together.
            let off_mid = |c: &&Coord| (c.x - c.y).abs() > 5_000.0 && (c.x + c.y) > 6_000.0;
            let count = |team: usize| (1440 / STEP_S..1590 / STEP_S).map(|k| r.positions[k * PLAYERS + team * 5..][..5].iter().filter(off_mid).count()).sum::<usize>() as f32 / 30.0;
            assert!(count(0) > 1.4 && count(1) < 0.8, "{} {}", count(0), count(1));
        }
        // A scouted path is followed until the gank.
        let spot = Coord::new(9_000.0, 9_000.0);
        let inp = SimInput { opponent: Opponent { invade_rate: 0.0, topside_rate: 1.0, ..Opponent::default() }, ..input(Plan::default(), true, 2) };
        let r = tell(&inp, &sim_game(&inp, &slots(2, 0)), &[Some(vec![spot; 48]), None], 0);
        assert!(r.positions[(100 / STEP_S) * PLAYERS + 5 + JUNGLE].dist(spot) < 10.0);
    }
}
