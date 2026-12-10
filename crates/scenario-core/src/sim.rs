//! Monte-Carlo scenario model.
//!
//! A *coaching model for comparing plans*, not a game engine: each game walks through level 1,
//! the first ganks, lane swaps, early objectives and late-game formation fights as weighted coin
//! flips whose odds come from both compositions (per role), our plan and the opponent's scouted
//! tendencies (sampled per game). Every random draw sits in a fixed slot, so two plans run on the
//! same seed face the same luck (common random numbers) and their difference is mostly the plan.
//!
//! What a plan does *not* decide — lane play, fights, mistakes — is most of a game. Its size, the snowball, the odds of
//! objectives given a gold lead, the side bonus and the value of gold for winning are fitted to 1,697 professional games
//! (GRID hackathon data, 2025-2026), so that plans are not made to look more decisive than they are.
//!
//! The size of the plan's own effects follows `argus-qa effects`, which looks for them in 3,092 professional team games:
//! * start side, time and number of ganks, lane swaps: nothing measurable, so next to nothing here;
//! * a control ward more before a dragon: +2.4 points of taking it at equal gold;
//! * grouping goes with winning late, splitting 1-3-1 with losing: splitting needs a composition made for it;
//! * level-1 invades and tempo have no usable sample: without a fitting composition they gain nothing.
//!
//! Plans therefore differ by what the two compositions are, and hardly by who the opponent is. Who the opponent is decides
//! which plans are worth preparing (`suggest`), not how often the model says they win.

use crate::plan::*;
use serde::{Deserialize, Serialize};

pub use argus_domain::attrs::{CC, CLEAR, EARLY, MAGIC, PHYS, SIDE, TANK};
const TOP: usize = 0;
const MID: usize = 2;
const BOT: usize = 3;
const SUP: usize = 4;

/// Minutes at which the gold difference is reported.
pub const MARKS: [f32; 7] = [5.0, 10.0, 15.0, 20.0, 25.0, 30.0, 35.0];
pub const PHASES: [&str; 5] = ["level1", "ganks", "lane_swap", "objectives", "late_game"];

/// A typical first gank, seconds: about two minutes after the camps spawn (season 2026).
pub const DEFAULT_GANK_S: f32 = 175.0;
/// The latest first gank of the opponent, in seconds: before the first gold mark (5:00).
const LATEST_GANK_S: f32 = 295.0;
const GANK_JITTER_S: f32 = 20.0;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Comp {
    /// Attribute vector (0-5: phys, magic, tank, cc, clear, side, early) per role: top, jungle, mid, bot, support.
    pub roles: [[f32; 7]; 5],
    /// Roles filled from the draft; the rest use the neutral 2.5.
    pub known: [bool; 5],
}

impl Comp {
    pub fn neutral() -> Comp {
        Comp { roles: [[2.5; 7]; 5], known: [false; 5] }
    }
    pub fn avg(&self, k: usize) -> f32 {
        self.roles.iter().map(|r| r[k]).sum::<f32>() / 5.0
    }
    pub fn early(&self) -> f32 {
        self.avg(EARLY)
    }
    pub fn fight(&self) -> f32 {
        (self.avg(CC) + self.avg(TANK)) / 2.0
    }
    pub fn clear(&self) -> f32 {
        self.avg(CLEAR)
    }
    /// Side-lane duelling strength of the best split-pusher (top or mid).
    pub fn splitter(&self) -> f32 {
        self.roles[TOP][SIDE].max(self.roles[MID][SIDE])
    }
    /// How hard a lane is to gank: the laner's early power and durability.
    /// Whether the picks of a lane are known (bot: carry or support): only then can it be called weaker than another.
    pub fn lane_known(&self, lane: GankLane) -> bool {
        match lane {
            GankLane::Top => self.known[TOP],
            GankLane::Mid => self.known[MID],
            GankLane::Bot => self.known[BOT] || self.known[SUP],
            GankLane::None => false,
        }
    }
    pub fn lane_survival(&self, lane: GankLane) -> f32 {
        let s = |r: usize| (self.roles[r][EARLY] + self.roles[r][TANK]) / 2.0;
        match lane {
            GankLane::Top => s(TOP),
            GankLane::Mid => s(MID),
            GankLane::Bot => (s(BOT) + s(SUP)) / 2.0,
            GankLane::None => 2.5,
        }
    }
}

/// The opponent's scouted tendencies (from MacroCore), sampled into a concrete plan every game.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Opponent {
    pub topside_rate: f32,
    pub invade_rate: f32,
    /// First gank goes top / mid / bot; the remainder is "no early gank".
    pub gank_share: [f32; 3],
    pub mean_first_gank_s: f32,
    pub dragon_wards_per_window: f32,
    pub lane_swap_rate: f32,
    /// 1-3-1 / 1-4 / grouped shares.
    pub formation: [f32; 3],
    pub early_aggression: f32,
    /// False for low-resolution data: gank lanes are then treated as unknown (uniform).
    pub ganks_reliable: bool,
    /// Where the team stands among professional teams, if that is known.
    #[serde(default)]
    pub traits: Option<Traits>,
    /// False if too few games were seen to speak of habits (see `suggest::MIN_GAMES`).
    #[serde(default = "yes")]
    pub enough_games: bool,
}

fn yes() -> bool {
    true
}

/// A team's place on one trait among the teams of its season.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct Place {
    /// Distance from the average in standard deviations between teams, corrected for the number of games.
    pub z: f32,
    pub percentile: f32,
    /// 0..1: how much of the observed difference counts after this many games (0: nothing is known).
    #[serde(default)]
    pub certainty: f32,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct Traits {
    pub topside_start: Place,
    pub enemy_jungle: Place,
    pub early_kills: Place,
    pub objective_vision: Place,
    pub side_lanes: Place,
    pub one_three_one: Place,
    pub one_four: Place,
    pub grouped: Place,
}

impl Default for Opponent {
    fn default() -> Self {
        Opponent {
            topside_rate: 0.5,
            invade_rate: 0.2,
            gank_share: [0.25, 0.25, 0.25],
            mean_first_gank_s: DEFAULT_GANK_S,
            dragon_wards_per_window: 4.0,
            lane_swap_rate: 0.1,
            formation: [0.33, 0.33, 0.34],
            early_aggression: 0.4,
            ganks_reliable: true,
            traits: None,
            enough_games: true,
        }
    }
}

/// Smaller differences in the win estimate are noise of the simulation and of what it knows; nobody should change a plan for them.
pub const NOTICEABLE: f32 = 0.015;

/// Log-odds of an objective per ward (of any kind) more than the other team: 2.4 points per control ward, which are a third of all.
const WARD_OBJECTIVE: f32 = 0.035;
/// ... and of a gank per ward of the defenders. Not measurable in the data; kept small.
const WARD_GANK: f32 = 0.06;
/// Swapping lanes went with 190 gold less at 15:00 in 2025 (not significant); a strong top side can still make up for it.
const SWAP_COST: f32 = 110.0;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SimInput {
    pub us: Comp,
    pub them: Comp,
    pub opponent: Opponent,
    pub plan: Plan,
    pub runs: u32,
    pub seed: u64,
    /// Our side of the map, if the draft says; objectives are not equally easy for both.
    #[serde(default)]
    pub blue: Option<bool>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
pub struct Band {
    pub minute: f32,
    pub p10: f32,
    pub p25: f32,
    pub p50: f32,
    pub p75: f32,
    pub p90: f32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SimResult {
    pub runs: u32,
    pub win_rate: f32,
    /// Wilson 95 % interval of `win_rate` (sampling error of the simulation only).
    pub win_ci95: (f32, f32),
    pub first_blood_us: f32,
    pub first_blood_any: f32,
    pub level1_invade_success: Option<f32>,
    /// Share of the opponent's first ganks that succeeded (when they ganked).
    pub their_gank_success: Option<f32>,
    pub our_gank_success: Option<f32>,
    pub first_dragon_us: f32,
    pub dragons_us: f32,
    pub dragons_them: f32,
    pub soul_us: f32,
    pub soul_them: f32,
    pub topside_objectives_us: f32,
    pub barons_us: f32,
    pub barons_them: f32,
    pub early_end: f32,
    pub gold: Vec<Band>,
    /// Average gold swing per phase (ours minus theirs), in [`PHASES`] order.
    pub contributions: [f32; 5],
    /// How often the sampled opponent ganked top / mid / bot / not at all.
    pub opponent_gank_lanes: [f32; 4],
}

// ------------------------------------------------------------------ randomness

const SLOTS: usize = 48;
const S_START: usize = 0;
const S_INVADE: usize = 1;
const S_GANK_LANE: usize = 2;
const S_GANK_T: usize = 3;
const S_SWAP: usize = 4;
const S_FORM: usize = 5;
const S_L1: usize = 6;
const S_FB: usize = 7;
const S_THEIR_GANK: usize = 8;
const S_COUNTER: usize = 9;
const S_OUR_GANK: usize = 10;
const S_PUNISH: usize = 11;
const S_OBJ: usize = 12; // early objectives, up to S_LATE
const S_LATE: usize = 20; // late events, up to S_DRIFT
const S_DRIFT: usize = 33; // 33..40, one per mark
const S_END: usize = 40;

/// Gold swing per five minutes that no plan explains (standard deviation), and the part of the lead that is added to it.
/// Chosen so that an even match spreads, and is turned around, like real games (`even_games_spread_like_real_ones`);
/// the modelled objectives and fights bring their own share of both.
const DRIFT_SD: [f32; 7] = [335.0, 650.0, 1400.0, 2000.0, 2400.0, 3000.0, 3000.0];
const SNOWBALL: [f32; 7] = [0.00, 0.30, 0.25, 0.15, -0.05, 0.00, 0.00];
/// Gold lead that multiplies the odds of taking the next objective by e.
const OBJECTIVE_GOLD: f32 = 2_300.0;
const BARON_GOLD: f32 = 2_600.0;
/// ... and of winning the game, at the end of the modelled 35 minutes.
const WIN_GOLD: f32 = 2400.0;
/// Red side reaches the dragon more easily, blue side the pit of grubs, Herald and Baron (log-odds before 25:00).
const SIDE_DRAGON: f32 = 0.35;
const SIDE_TOPSIDE: f32 = 0.5;
/// Nobody comes back from this late lead in practice.
const DECIDED_GOLD: f32 = 9_000.0;

/// Standard normal from a uniform draw, good enough for a swing in gold.
fn normal(u: f32) -> f32 {
    let u = u.clamp(0.004, 0.996);
    // Logistic quantile scaled to unit variance, slightly compressed: within 0.06 of the normal quantile.
    let l = (u / (1.0 - u)).ln();
    (l / 1.702).clamp(-2.7, 2.7) * (1.0 + 0.035 * (1.0 - (l / 1.702).abs()))
}


pub(crate) fn slots(seed: u64, game: u64) -> [f32; SLOTS] {
    let mut x = seed ^ game.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xA076_1D64_78BD_642F;
    std::array::from_fn(|_| {
        x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = x;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        (z >> 40) as f32 / (1u64 << 24) as f32
    })
}

fn sig(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

fn categorical(u: f32, w: &[f32]) -> usize {
    let mut acc = 0.0;
    for (i, &p) in w.iter().enumerate() {
        acc += p.max(0.0);
        if u < acc {
            return i;
        }
    }
    w.len()
}

// ------------------------------------------------------------------ one game

#[derive(Clone, Copy)]
pub(crate) struct OppPlan {
    pub start: JungleStart,
    pub invade: bool,
    pub gank: GankLane,
    pub gank_s: f32,
    pub lane_swap: bool,
    pub formation: LateFormation,
    focus: ObjectiveFocus,
    pub wards: f32,
}

/// Wards before an objective.
pub(crate) fn wards_of(vision: Level3) -> f32 {
    match vision {
        Level3::Low => 2.0,
        Level3::Medium => 4.0,
        Level3::High => 7.0,
    }
}

fn sample_opponent(o: &Opponent, u: &[f32; SLOTS]) -> OppPlan {
    let shares = if o.ganks_reliable { o.gank_share } else { [0.25; 3] };
    let gank = match categorical(u[S_GANK_LANE], &shares) {
        0 => GankLane::Top,
        1 => GankLane::Mid,
        2 => GankLane::Bot,
        _ => GankLane::None,
    };
    let f: f32 = o.formation.iter().map(|v| v.max(0.0)).sum();
    let formation = if f <= 0.0 {
        LateFormation::Grouped
    } else {
        let w: Vec<f32> = o.formation.iter().map(|v| v.max(0.0) / f).collect();
        match categorical(u[S_FORM], &w) {
            0 => LateFormation::OneThreeOne,
            1 => LateFormation::OneFour,
            _ => LateFormation::Grouped,
        }
    };
    // The model books the first ganks before the 5:00 mark and the first dragon: a later average (scouting sees first ganks up to
    // 8:00) is drawn at the latest time that keeps that order, jitter included.
    let mean = if o.mean_first_gank_s > 0.0 { o.mean_first_gank_s.clamp(DEFAULT_GANK_S - 60.0, LATEST_GANK_S - GANK_JITTER_S) } else { DEFAULT_GANK_S };
    OppPlan {
        start: if u[S_START] < o.topside_rate { JungleStart::Topside } else { JungleStart::Botside },
        invade: u[S_INVADE] < o.invade_rate,
        gank,
        gank_s: mean + (u[S_GANK_T] - 0.5) * 2.0 * GANK_JITTER_S,
        lane_swap: u[S_SWAP] < o.lane_swap_rate,
        formation,
        focus: if o.dragon_wards_per_window >= 6.0 { ObjectiveFocus::Dragon } else { ObjectiveFocus::Balanced },
        wards: o.dragon_wards_per_window.clamp(0.0, 12.0),
    }
}

/// How likely a jungler starting on `start` is to be at `lane` around the first gank, relative to the likeliest. A clear ends on the
/// other half of the map: of the first ganks before 4:30 in 1,697 professional games, those far from the start are about twice as
/// frequent, for what the lane draws anyway, as those next to it (`argus-qa effects`).
pub(crate) fn near(start: JungleStart, lane: GankLane) -> f32 {
    match (start, lane) {
        (JungleStart::Topside, GankLane::Bot) | (JungleStart::Botside, GankLane::Top) => 1.0,
        (_, GankLane::Mid) => 0.75,
        _ => 0.5,
    }
}
/// At most this near: the jungler waited on the wrong side.
const WRONG_SIDE: f32 = 0.5;

fn tempo_term(min: f32, us: &Comp, th: &Comp, tempo: Tempo) -> f32 {
    // Early-game champions win early fights and fall off late.
    let phase = if min < 15.0 { 1.0 } else if min < 25.0 { 0.3 } else { -0.5 };
    // Playing for a phase pays only if the composition is stronger in it, and costs a little in the other.
    let edge = (us.early() - th.early()).clamp(-1.5, 1.5);
    let plan = match tempo {
        Tempo::Early if min < 15.0 => 0.3 * edge,
        Tempo::Scaling if min >= 25.0 => -0.3 * edge,
        Tempo::Early if min >= 25.0 => -0.1,
        Tempo::Scaling if min < 15.0 => -0.1,
        _ => 0.0,
    };
    0.35 * edge * phase + plan
}

fn power(f: LateFormation, me: &Comp, opp: &Comp, opp_f: LateFormation) -> f32 {
    let base = match f {
        LateFormation::Grouped => 0.6 * me.fight() + 0.3 * me.clear(),
        LateFormation::OneFour => 0.4 * me.fight() + 0.4 * me.splitter() + 0.2 * me.clear() + 0.2 * (2.5 - opp.clear()) - 0.3,
        LateFormation::OneThreeOne => 0.7 * me.splitter() + 0.3 * me.clear() + 0.3 * (2.5 - opp.clear()) - 0.5 * (2.5 - me.splitter()).max(0.0) - 0.5,
    };
    // A grouped team can force 5-v-3 fights on a split team that has no teamfight.
    let force = if f == LateFormation::Grouped && opp_f != LateFormation::Grouped { 0.3 * (me.fight() - 2.5) } else { 0.0 };
    base + force
}

/// The modelled moments of a game, minutes. Early: dragon, grubs, dragon, Herald, dragon.
pub(crate) const EARLY_AT: [f32; 5] = [6.0, 8.5, 11.5, 15.5, 17.0];
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Late {
    Dragon,
    Baron,
    Segment,
}
pub(crate) const LATE_AT: [(f32, Late); 6] = [(21.5, Late::Dragon), (22.0, Late::Baron), (22.5, Late::Segment), (27.5, Late::Segment), (28.0, Late::Baron), (32.5, Late::Segment)];

/// What happened in one game, in enough detail to tell it (`scene`).
#[derive(Clone, Copy, Default)]
pub(crate) struct Story {
    /// The opponent of this game; always set.
    pub opp: Option<OppPlan>,
    /// Won or lost at level 1, if it came to a fight.
    pub level1: Option<bool>,
    pub our_gank_s: f32,
    /// Gold of the gank against us and of our own. 400: we turned theirs around, -350: ours ran into their jungler.
    pub their_gank: f32,
    pub our_gank: f32,
    /// Taken by us, and the gold.
    pub early: [(bool, f32); 5],
    pub late: [Option<(bool, f32)>; 6],
    /// Index of the late event that brought the fourth dragon.
    pub soul_at: Option<usize>,
}

#[derive(Default)]
pub(crate) struct GameOut {
    pub win: bool,
    pub first_blood: Option<bool>,
    invade: Option<bool>,
    their_gank: Option<bool>,
    our_gank: Option<bool>,
    first_dragon_us: bool,
    dragons: [u8; 2],
    soul: Option<bool>,
    topside_us: u8,
    barons: [u8; 2],
    pub early_end: bool,
    pub gold_at: [f32; 7],
    pub contrib: [f32; 5],
    their_gank_lane: usize,
    pub story: Story,
}

pub(crate) fn sim_game(inp: &SimInput, u: &[f32; SLOTS]) -> GameOut {
    let (us, th, p) = (&inp.us, &inp.them, inp.plan);
    let o = sample_opponent(&inp.opponent, u);
    let mut out = GameOut { their_gank_lane: [GankLane::Top, GankLane::Mid, GankLane::Bot, GankLane::None].iter().position(|&l| l == o.gank).unwrap(), ..Default::default() };
    out.story.opp = Some(o);
    let our_wards = wards_of(p.vision);
    let mut gold = 0.0f32;
    let mut at: [Option<f32>; 7] = [None; 7];

    // 1) Level 1 ------------------------------------------------------------
    let ed = us.early() - th.early();
    let cd = us.avg(CC) - th.avg(CC);
    let fight = |base: f32, fb_chance: f32, gain: f32, loss: f32, out: &mut GameOut| {
        let win = u[S_L1] < sig(base + 0.6 * ed + 0.3 * cd);
        if u[S_FB] < fb_chance {
            out.first_blood = Some(win);
        }
        if win { gain } else { -loss }
    };
    let mut l1 = match (p.level1, o.invade) {
        (Level1::Invade, false) => fight(-0.1, 0.25, 170.0, 170.0, &mut out),
        (Level1::Invade, true) => fight(0.0, 0.40, 120.0, 120.0, &mut out),
        (Level1::Defend, true) => fight(0.9, 0.35, 200.0, 140.0, &mut out),
        (Level1::Defend, false) => -40.0, // waited for an invade that never came
        (Level1::Standard, true) => fight(-0.7, 0.30, 120.0, 180.0, &mut out),
        (Level1::Standard, false) => 0.0,
    };
    if p.level1 == Level1::Invade {
        out.invade = Some(l1 > 0.0);
    }
    if p.level1 == Level1::Invade || o.invade {
        out.story.level1 = Some(l1 > 0.0);
    }
    if let Some(w) = out.first_blood {
        l1 += if w { 300.0 } else { -300.0 };
    }
    gold += l1;
    out.contrib[0] = l1;

    // 2) First ganks ------------------------------------------------------------
    let our_gank_s = match p.gank_timing {
        Timing::Early => DEFAULT_GANK_S - 40.0,
        Timing::Standard => DEFAULT_GANK_S - 10.0,
        Timing::Late => DEFAULT_GANK_S + 35.0,
    };
    out.story.our_gank_s = our_gank_s;
    let mut g2 = 0.0;
    let counter = p.jungle_focus == JungleFocus::CounterGank;
    if o.gank != GankLane::None {
        let n = near(p.jungle_start, o.gank);
        let mut x = -0.4 + 0.5 * (th.early() - us.lane_survival(o.gank)) - WARD_GANK * (our_wards - 4.0) + 0.3 * (inp.opponent.early_aggression - 0.4);
        if counter {
            x -= 0.67 * n;
        }
        if p.first_gank == o.gank && (our_gank_s - o.gank_s).abs() < 40.0 {
            x -= 0.4; // our jungler is already there
        }
        let ok = u[S_THEIR_GANK] < sig(x);
        out.their_gank = Some(ok);
        out.story.their_gank = if ok {
            -350.0
        } else if counter && u[S_COUNTER] < 0.33 * n {
            400.0 // counter-gank turned it around
        } else {
            60.0
        };
        g2 += out.story.their_gank;
    }
    match p.jungle_focus {
        JungleFocus::Farm => g2 += 40.0,
        JungleFocus::CounterGank if o.gank == GankLane::None || near(p.jungle_start, o.gank) <= WRONG_SIDE => g2 -= 120.0, // waited on the wrong side
        _ => {}
    }
    if p.first_gank != GankLane::None {
        let lane = p.first_gank;
        let timing = match p.gank_timing {
            Timing::Early => 0.05,
            Timing::Standard => 0.0,
            Timing::Late => -0.05,
        };
        let focus = match p.jungle_focus {
            JungleFocus::Gank => 0.2,
            JungleFocus::Farm => -0.1,
            JungleFocus::CounterGank => 0.0,
        };
        let their_jg = if o.gank == GankLane::None { near(o.start, lane) } else { 0.0 };
        let x = -0.4 + 0.5 * (us.early() - th.lane_survival(lane)) - WARD_GANK * (o.wards - 4.0) + timing + focus - 0.4 * their_jg;
        let ok = u[S_OUR_GANK] < sig(x);
        out.our_gank = Some(ok);
        out.story.our_gank = if ok {
            350.0
        } else if u[S_PUNISH] < 0.35 * their_jg {
            -350.0
        } else {
            -80.0
        };
        g2 += out.story.our_gank;
    }
    gold += g2;
    out.contrib[1] = g2;

    // 3) Lane swap ------------------------------------------------------------
    let top = |c: &Comp| c.lane_survival(GankLane::Top);
    let ls = match (p.lane_swap, o.lane_swap) {
        (true, false) => 120.0 * (2.8 - top(th)) + 60.0 * (top(us) - 2.5) - SWAP_COST,
        (false, true) => -(120.0 * (2.8 - top(us)) + 60.0 * (top(th) - 2.5) - SWAP_COST),
        _ => 0.0,
    };
    gold += ls;
    out.contrib[2] = ls;
    // Closes every reporting mark up to `min`: the game goes on between the modelled events.
    let mut mark = 0;
    let mut pass = |min: f32, gold: &mut f32, at: &mut [Option<f32>; 7]| {
        while mark < MARKS.len() && MARKS[mark] <= min {
            *gold += SNOWBALL[mark] * *gold + DRIFT_SD[mark] * normal(u[S_DRIFT + mark]);
            at[mark] = Some(*gold);
            mark += 1;
        }
    };
    // Log-odds our side adds to an objective.
    let side = |topside: bool| {
        let size = if topside { SIDE_TOPSIDE } else { SIDE_DRAGON };
        inp.blue.map_or(0.0, |blue| if blue == topside { size } else { -size })
    };

    // 4) Early objectives ------------------------------------------------------
    let ward_cost = match p.vision {
        Level3::Low => 15.0,
        Level3::Medium => 0.0,
        Level3::High => -25.0, // a control ward more costs 75 gold; some are placed anyway
    };
    let focus_bonus = |f: ObjectiveFocus, topside: bool| match (f, topside) {
        // Being early on one side is being late on the other. There are more dragons, and the soul: the sizes are set so
        // that in an even match neither side is better as such.
        (ObjectiveFocus::Dragon, false) => 0.22,
        (ObjectiveFocus::Dragon, true) => -0.42,
        (ObjectiveFocus::TopSide, true) => 0.34,
        (ObjectiveFocus::TopSide, false) => -0.22,
        _ => 0.0,
    };
    let early_objs: [(f32, bool, f32); 5] = [(EARLY_AT[0], false, 250.0), (EARLY_AT[1], true, 300.0), (EARLY_AT[2], false, 250.0), (EARLY_AT[3], true, 450.0), (EARLY_AT[4], false, 250.0)];
    let mut obj_gold = 0.0;
    for (k, &(min, topside, value)) in early_objs.iter().enumerate() {
        pass(min, &mut gold, &mut at);
        let ours = focus_bonus(p.objective_focus, topside);
        let theirs = focus_bonus(o.focus, topside);
        let x = gold / OBJECTIVE_GOLD + 0.45 * (us.fight() - th.fight()) + tempo_term(min, us, th, p.tempo) + WARD_OBJECTIVE * (our_wards - o.wards) + ours - theirs + side(topside);
        let win = u[S_OBJ + k] < sig(x);
        let mut d = if win { value } else { -value };
        if !win && ours < 0.0 {
            d += 80.0; // took plates on the other side instead
        }
        d += ward_cost;
        if topside {
            out.topside_us += win as u8;
        } else {
            out.dragons[if win { 0 } else { 1 }] += 1;
            if k == 0 {
                out.first_dragon_us = win;
            }
        }
        out.story.early[k] = (win, d);
        gold += d;
        obj_gold += d;
    }
    out.contrib[3] = obj_gold;

    // 5) Late game ------------------------------------------------------------
    let mut late_gold = 0.0;
    let mut ended = false;
    for (k, (min, ev)) in LATE_AT.iter().enumerate() {
        pass(*min, &mut gold, &mut at);
        let soul = match out.soul {
            Some(true) => 0.5,
            Some(false) => -0.5,
            None => 0.0,
        };
        let tempo = tempo_term(*min, us, th, p.tempo);
        let r = u[S_LATE + k];
        let d = match ev {
            Late::Dragon => {
                let x = gold / OBJECTIVE_GOLD + 0.45 * (us.fight() - th.fight()) + tempo + WARD_OBJECTIVE * (our_wards - o.wards) + focus_bonus(p.objective_focus, false) - focus_bonus(o.focus, false) + side(false);
                let win = r < sig(x);
                out.dragons[if win { 0 } else { 1 }] += 1;
                let mut d = if win { 250.0 } else { -250.0 };
                if out.soul.is_none() && out.dragons[0] >= 4 {
                    out.soul = Some(true);
                    out.story.soul_at = Some(k);
                    d += 800.0;
                } else if out.soul.is_none() && out.dragons[1] >= 4 {
                    out.soul = Some(false);
                    out.story.soul_at = Some(k);
                    d -= 800.0;
                }
                d
            }
            Late::Baron => {
                let x = gold / BARON_GOLD + 0.5 * (us.fight() - th.fight()) + tempo + WARD_OBJECTIVE * (our_wards - o.wards) + soul;
                let win = r < sig(x);
                out.barons[if win { 0 } else { 1 }] += 1;
                if win { 1200.0 } else { -1200.0 }
            }
            Late::Segment => {
                let x = 0.5 * (power(p.late_formation, us, th, o.formation) - power(o.formation, th, us, p.late_formation)) + gold / BARON_GOLD + tempo + soul;
                if r < sig(x) { 700.0 } else { -700.0 }
            }
        };
        out.story.late[k] = Some((d > 0.0, d));
        gold += d;
        late_gold += d;
        if *min >= 25.0 && gold.abs() > DECIDED_GOLD {
            ended = true;
            break;
        }
    }
    out.contrib[4] = late_gold;
    if !ended {
        pass(35.0, &mut gold, &mut at);
    }
    // A game that ended early keeps its final gold difference for the remaining marks.
    out.gold_at = std::array::from_fn(|i| at[i].unwrap_or(gold));
    out.early_end = ended;
    let soul = match out.soul {
        Some(true) => 0.25,
        Some(false) => -0.25,
        None => 0.0,
    };
    out.win = if ended { gold > 0.0 } else { u[S_END] < sig(gold / WIN_GOLD + soul) };
    out
}

// ------------------------------------------------------------------ aggregation

fn wilson(p: f32, n: u32) -> (f32, f32) {
    if n == 0 {
        return (0.0, 1.0);
    }
    let n = n as f32;
    let z = 1.96f32;
    let d = 1.0 + z * z / n;
    let c = (p + z * z / (2.0 * n)) / d;
    let h = z * ((p * (1.0 - p) / n + z * z / (4.0 * n * n)).sqrt()) / d;
    ((c - h).max(0.0), (c + h).min(1.0))
}

fn pct(sorted: &[f32], q: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    let i = ((sorted.len() - 1) as f32 * q).round() as usize;
    sorted[i]
}

pub fn simulate(inp: &SimInput) -> SimResult {
    let runs = inp.runs.clamp(1, 200_000);
    let mut wins = 0u32;
    let (mut fb_us, mut fb_any) = (0u32, 0u32);
    let (mut inv_ok, mut inv_n) = (0u32, 0u32);
    let (mut tg_ok, mut tg_n, mut og_ok, mut og_n) = (0u32, 0u32, 0u32, 0u32);
    let (mut fd, mut dr_us, mut dr_th, mut soul_us, mut soul_th, mut top_us, mut ba_us, mut ba_th, mut early) = (0u32, 0u32, 0u32, 0u32, 0u32, 0u32, 0u32, 0u32, 0u32);
    let mut lanes = [0u32; 4];
    let mut contrib = [0.0f64; 5];
    let mut gold: [Vec<f32>; 7] = Default::default();
    for g in 0..runs {
        let o = sim_game(inp, &slots(inp.seed, g as u64));
        wins += o.win as u32;
        if let Some(w) = o.first_blood {
            fb_any += 1;
            fb_us += w as u32;
        }
        if let Some(ok) = o.invade {
            inv_n += 1;
            inv_ok += ok as u32;
        }
        if let Some(ok) = o.their_gank {
            tg_n += 1;
            tg_ok += ok as u32;
        }
        if let Some(ok) = o.our_gank {
            og_n += 1;
            og_ok += ok as u32;
        }
        fd += o.first_dragon_us as u32;
        dr_us += o.dragons[0] as u32;
        dr_th += o.dragons[1] as u32;
        soul_us += (o.soul == Some(true)) as u32;
        soul_th += (o.soul == Some(false)) as u32;
        top_us += o.topside_us as u32;
        ba_us += o.barons[0] as u32;
        ba_th += o.barons[1] as u32;
        early += o.early_end as u32;
        lanes[o.their_gank_lane] += 1;
        for i in 0..5 {
            contrib[i] += o.contrib[i] as f64;
        }
        for i in 0..7 {
            gold[i].push(o.gold_at[i]);
        }
    }
    let n = runs as f32;
    let rate = |a: u32, b: u32| if b == 0 { None } else { Some(a as f32 / b as f32) };
    let win_rate = wins as f32 / n;
    let bands = gold
        .iter_mut()
        .enumerate()
        .map(|(i, v)| {
            v.sort_by(|a, b| a.total_cmp(b));
            Band { minute: MARKS[i], p10: pct(v, 0.1), p25: pct(v, 0.25), p50: pct(v, 0.5), p75: pct(v, 0.75), p90: pct(v, 0.9) }
        })
        .collect();
    SimResult {
        runs,
        win_rate,
        win_ci95: wilson(win_rate, runs),
        first_blood_us: fb_us as f32 / n,
        first_blood_any: fb_any as f32 / n,
        level1_invade_success: rate(inv_ok, inv_n),
        their_gank_success: rate(tg_ok, tg_n),
        our_gank_success: rate(og_ok, og_n),
        first_dragon_us: fd as f32 / n,
        dragons_us: dr_us as f32 / n,
        dragons_them: dr_th as f32 / n,
        soul_us: soul_us as f32 / n,
        soul_them: soul_th as f32 / n,
        topside_objectives_us: top_us as f32 / n,
        barons_us: ba_us as f32 / n,
        barons_them: ba_th as f32 / n,
        early_end: early as f32 / n,
        gold: bands,
        contributions: std::array::from_fn(|i| (contrib[i] / runs as f64) as f32),
        opponent_gank_lanes: std::array::from_fn(|i| lanes[i] as f32 / n),
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Suggestion {
    pub change: Change,
    pub win_rate: f32,
    pub delta: f32,
}

/// One-field changes to `inp.plan`, best first, each simulated on the same seed (so deltas are paired).
pub fn sensitivity(inp: &SimInput, runs: u32) -> Vec<Suggestion> {
    let base = simulate(&SimInput { runs, ..inp.clone() }).win_rate;
    let mut out: Vec<Suggestion> = inp
        .plan
        .neighbours()
        .into_iter()
        .map(|(change, plan)| {
            let w = simulate(&SimInput { plan, runs, ..inp.clone() }).win_rate;
            Suggestion { change, win_rate: w, delta: w - base }
        })
        .collect();
    out.sort_by(|a, b| b.delta.total_cmp(&a.delta));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comp(v: f32) -> Comp {
        Comp { roles: [[v; 7]; 5], known: [true; 5] }
    }
    fn input(plan: Plan) -> SimInput {
        SimInput { us: Comp::neutral(), them: Comp::neutral(), opponent: Opponent::default(), plan, runs: 4000, seed: 7, blue: None }
    }

    #[test]
    fn deterministic_and_well_formed() {
        let a = simulate(&input(Plan::default()));
        let b = simulate(&input(Plan::default()));
        assert_eq!(a, b);
        assert!((0.0..=1.0).contains(&a.win_rate));
        assert!(a.win_ci95.0 <= a.win_rate && a.win_rate <= a.win_ci95.1);
        assert!(a.win_ci95.1 - a.win_ci95.0 < 0.04, "4000 runs give a tight interval");
        for band in &a.gold {
            assert!(band.p10 <= band.p25 && band.p25 <= band.p50 && band.p50 <= band.p75 && band.p75 <= band.p90, "{band:?}");
        }
        assert_eq!(a.gold.len(), 7);
        let lanes: f32 = a.opponent_gank_lanes.iter().sum();
        assert!((lanes - 1.0).abs() < 1e-3);
    }

    #[test]
    fn a_late_ganking_opponent_ganks_before_the_first_gold_mark() {
        let o = Opponent { mean_first_gank_s: 470.0, ..Opponent::default() };
        for game in 0..500 {
            let g = sample_opponent(&o, &slots(3, game)).gank_s;
            assert!(g < MARKS[0] * 60.0, "{g}: after the first gold mark (the first dragon is later still)");
        }
    }

    #[test]
    fn neutral_matchup_is_close_to_even() {
        let r = simulate(&input(Plan::default()));
        assert!((0.4..=0.6).contains(&r.win_rate), "{}", r.win_rate);
    }

    /// An even match has to look like the professional games it was fitted to.
    #[test]
    fn even_games_spread_like_real_ones() {
        let inp = SimInput { us: Comp::neutral(), them: Comp::neutral(), opponent: Opponent::default(), plan: Plan::default(), runs: 0, seed: 5, blue: None };
        let games: Vec<GameOut> = (0..20_000).map(|g| sim_game(&inp, &slots(inp.seed, g))).collect();
        let mut report: Vec<(String, bool)> = Vec::new();
        // Standard deviation of the gold difference (10th to 90th percentile / 2.56) at 5, 10, 15, 20 and 25 minutes.
        for (k, real) in [461.0, 1_067.0, 2_080.0, 3_500.0, 5_388.0f32].into_iter().enumerate() {
            let mut v: Vec<f32> = games.iter().map(|g| g.gold_at[k]).collect();
            v.sort_by(|a, b| a.total_cmp(b));
            let sd = (pct(&v, 0.9) - pct(&v, 0.1)) / 2.56;
            report.push((format!("{} min: gold sd {sd:.0} vs {real:.0}", MARKS[k]), (sd / real - 1.0).abs() < 0.1));
        }
        // The team in front at 10, 15, 20 and 25 minutes wins this often.
        for (k, real) in [(1, 0.66), (2, 0.69), (3, 0.77), (4, 0.81f32)] {
            let wins = games.iter().filter(|g| (g.gold_at[k] > 0.0) == g.win).count() as f32 / games.len() as f32;
            report.push((format!("{} min: the leader wins {wins:.2} vs {real:.2}", MARKS[k]), (wins - real).abs() < 0.05));
        }
        assert!(report.iter().all(|r| r.1), "{report:#?}");
    }

    /// Found on real opponents: high vision, farming, an early tempo, a level-1 invade and a 1-3-1 used to be "best" against every
    /// single team. A choice that is always right is a bias of the model, not advice.
    #[test]
    fn no_choice_is_a_free_lunch() {
        let inp = SimInput { runs: 40_000, ..input(Plan::default()) };
        let base = simulate(&inp).win_rate;
        let report: Vec<String> = inp
            .plan
            .neighbours()
            .into_iter()
            .map(|(c, plan)| (simulate(&SimInput { plan, ..inp.clone() }).win_rate - base, c))
            // Ganking at all is the exception: teams that do are 260 to 410 gold ahead at 15:00.
            .filter(|(d, c)| *d > if c.field == "first_gank" { 0.03 } else { NOTICEABLE })
            .map(|(d, c)| format!("{} = {}: {:+.1} points", c.field, c.value, 100.0 * d))
            .collect();
        assert!(report.is_empty(), "{report:#?}");
    }

    #[test]
    fn red_gets_dragons_and_blue_the_upper_pit() {
        let r = |blue| simulate(&SimInput { blue, ..input(Plan::default()) });
        let (b, n, r) = (r(Some(true)), r(None), r(Some(false)));
        assert!(b.first_dragon_us < n.first_dragon_us - 0.04 && r.first_dragon_us > n.first_dragon_us + 0.04);
        assert!(b.topside_objectives_us > r.topside_objectives_us + 0.2);
        assert!((b.win_rate - r.win_rate).abs() < 0.06, "{} {}", b.win_rate, r.win_rate);
    }

    #[test]
    fn stronger_composition_wins_more() {
        let strong = simulate(&SimInput { us: comp(3.5), them: comp(2.5), ..input(Plan::default()) });
        let weak = simulate(&SimInput { us: comp(1.5), them: comp(2.5), ..input(Plan::default()) });
        assert!(strong.win_rate > weak.win_rate + 0.2, "{} vs {}", strong.win_rate, weak.win_rate);
    }

    #[test]
    fn opponent_gank_lanes_follow_scouting() {
        let mut inp = input(Plan::default());
        inp.opponent.gank_share = [0.7, 0.1, 0.1];
        let r = simulate(&inp);
        assert!((r.opponent_gank_lanes[0] - 0.7).abs() < 0.03 && (r.opponent_gank_lanes[3] - 0.1).abs() < 0.03, "{:?}", r.opponent_gank_lanes);
        inp.opponent.ganks_reliable = false; // low-resolution data: lanes unknown
        let u = simulate(&inp);
        assert!((u.opponent_gank_lanes[0] - 0.25).abs() < 0.03, "{:?}", u.opponent_gank_lanes);
    }

    #[test]
    fn counter_gank_works_best_where_the_clear_ends() {
        let mut inp = input(Plan::default());
        inp.opponent.gank_share = [0.9, 0.0, 0.0];
        let farm = simulate(&inp);
        let right = simulate(&SimInput { plan: Plan { jungle_focus: JungleFocus::CounterGank, jungle_start: JungleStart::Botside, ..Plan::default() }, ..inp.clone() });
        let wrong = simulate(&SimInput { plan: Plan { jungle_focus: JungleFocus::CounterGank, jungle_start: JungleStart::Topside, ..Plan::default() }, ..inp.clone() });
        assert!(right.their_gank_success.unwrap() < farm.their_gank_success.unwrap() - 0.1);
        assert!(right.their_gank_success.unwrap() < wrong.their_gank_success.unwrap() - 0.05, "a clear from the bottom ends at the top");
        assert!(right.contributions[1] > farm.contributions[1]);
        assert!(wrong.contributions[1] < farm.contributions[1], "waiting on the wrong side costs farm");
    }

    #[test]
    fn vision_has_a_benefit_and_a_cost() {
        let low = simulate(&input(Plan { vision: Level3::Low, ..Plan::default() }));
        let high = simulate(&input(Plan { vision: Level3::High, ..Plan::default() }));
        assert!(high.their_gank_success.unwrap() < low.their_gank_success.unwrap());
        assert!(high.first_dragon_us > low.first_dragon_us);
        // the cost shows up as gold spent per objective window
        let neutral_wards = simulate(&SimInput { opponent: Opponent { dragon_wards_per_window: 4.0, ..Opponent::default() }, ..input(Plan { vision: Level3::High, objective_focus: ObjectiveFocus::Balanced, ..Plan::default() }) });
        assert!(neutral_wards.contributions[3].is_finite());
    }

    #[test]
    fn objective_focus_moves_objectives() {
        let dragon = simulate(&input(Plan { objective_focus: ObjectiveFocus::Dragon, ..Plan::default() }));
        let top = simulate(&input(Plan { objective_focus: ObjectiveFocus::TopSide, ..Plan::default() }));
        assert!(dragon.dragons_us > top.dragons_us + 0.3);
        assert!(top.topside_objectives_us > dragon.topside_objectives_us + 0.2);
    }

    #[test]
    fn formation_must_fit_the_composition() {
        let mut splitters = comp(2.5);
        splitters.roles[0][SIDE] = 5.0;
        splitters.roles[2][SIDE] = 4.5;
        let mut fighters = comp(2.5);
        for r in &mut fighters.roles {
            r[CC] = 4.0;
            r[TANK] = 3.5;
            r[SIDE] = 1.0;
        }
        let low_clear = Comp { roles: [[2.5, 2.5, 2.5, 2.5, 1.5, 2.5, 2.5]; 5], known: [true; 5] };
        let opp = Opponent { formation: [0.0, 0.0, 1.0], ..Opponent::default() };
        let run = |us: &Comp, f| simulate(&SimInput { us: us.clone(), them: low_clear.clone(), opponent: opp, plan: Plan { late_formation: f, ..Plan::default() }, runs: 4000, seed: 3, blue: None }).contributions[4];
        assert!(run(&splitters, LateFormation::OneThreeOne) > run(&splitters, LateFormation::Grouped), "split comp should split");
        assert!(run(&fighters, LateFormation::Grouped) > run(&fighters, LateFormation::OneThreeOne), "teamfight comp should group");
    }

    #[test]
    fn invading_pays_off_only_with_early_strength() {
        let plan = Plan { level1: Level1::Invade, ..Plan::default() };
        let strong = simulate(&SimInput { us: comp(3.5), ..input(plan) });
        let weak = simulate(&SimInput { us: comp(1.5), ..input(plan) });
        assert!(strong.level1_invade_success.unwrap() > weak.level1_invade_success.unwrap() + 0.2);
        assert!(input(Plan::default()).plan.level1 == Level1::Standard);
        assert!(simulate(&input(Plan::default())).level1_invade_success.is_none());
    }

    #[test]
    fn sensitivity_is_paired_and_sorted() {
        let mut inp = input(Plan::default());
        inp.opponent.gank_share = [0.8, 0.05, 0.05];
        let s = sensitivity(&inp, 1500);
        assert_eq!(s.len(), 19);
        assert!(s.windows(2).all(|w| w[0].delta >= w[1].delta));
        // Re-simulating the best change on the same seed reproduces its win rate exactly.
        let best = &s[0];
        let plan = inp.plan.neighbours().into_iter().find(|(c, _)| *c == best.change).unwrap().1;
        assert_eq!(simulate(&SimInput { plan, runs: 1500, ..inp.clone() }).win_rate, best.win_rate);
    }
}
