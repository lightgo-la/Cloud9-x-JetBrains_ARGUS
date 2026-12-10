//! Internal, source-independent match representation.
//!
//! Every adapter converts its input into a [`MatchTimeline`]; the analysis
//! engines never see raw provider JSON.

use crate::geo::{Coord, Side};
use serde::{Deserialize, Serialize};

/// Milliseconds since game start.
pub type Millis = u32;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Top,
    Jungle,
    Mid,
    Bot,
    Support,
}

impl Role {
    pub const ALL: [Role; 5] = [Role::Top, Role::Jungle, Role::Mid, Role::Bot, Role::Support];
    pub fn index(self) -> usize {
        self as usize
    }
    pub fn from_index(i: usize) -> Role {
        Role::ALL[i % 5]
    }
    /// Accepts GRID-style, Riot `teamPosition` and common shorthand spellings.
    pub fn parse(s: &str) -> Option<Role> {
        match s.to_ascii_lowercase().as_str() {
            "top" => Some(Role::Top),
            "jungle" | "jgl" | "jng" | "jg" => Some(Role::Jungle),
            "mid" | "middle" => Some(Role::Mid),
            "bot" | "bottom" | "adc" | "carry" => Some(Role::Bot),
            "support" | "utility" | "sup" | "supp" => Some(Role::Support),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Top => "top",
            Role::Jungle => "jungle",
            Role::Mid => "mid",
            Role::Bot => "bot",
            Role::Support => "support",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Participant {
    /// `side.index() * 5 + role.index()` — always 0..10.
    pub id: u8,
    pub side: Side,
    pub role: Role,
    pub champion: String,
    pub player: String,
}

pub fn participant_id(side: Side, role: Role) -> u8 {
    (side.index() * 5 + role.index()) as u8
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct PositionSample {
    pub t: Millis,
    pub pos: Coord,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WardKind {
    Stealth,
    Control,
    Farsight,
    Unknown,
}

impl WardKind {
    pub fn parse(s: &str) -> WardKind {
        let s = s.to_ascii_lowercase();
        if s.contains("control") {
            WardKind::Control
        } else if s.contains("blue") || s.contains("farsight") {
            WardKind::Farsight
        } else if s.contains("yellow") || s.contains("sight") || s.contains("stealth") || s.contains("trinket") {
            WardKind::Stealth
        } else {
            WardKind::Unknown
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Monster {
    Dragon,
    Grubs,
    Herald,
    Baron,
}

impl Monster {
    pub const ALL: [Monster; 4] = [Monster::Dragon, Monster::Grubs, Monster::Herald, Monster::Baron];
    pub fn parse(s: &str) -> Option<Monster> {
        let s = s.to_ascii_lowercase().replace(['_', '-', ' '], "");
        match s.as_str() {
            "dragon" | "drake" | "elderdragon" => Some(Monster::Dragon),
            "horde" | "voidgrubs" | "grubs" | "voidgrub" => Some(Monster::Grubs),
            "riftherald" | "herald" => Some(Monster::Herald),
            "baronnashor" | "baron" => Some(Monster::Baron),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Monster::Dragon => "dragon",
            Monster::Grubs => "grubs",
            Monster::Herald => "herald",
            Monster::Baron => "baron",
        }
    }
    pub fn pit(self) -> Coord {
        match self {
            Monster::Dragon => crate::geo::DRAGON_PIT,
            _ => crate::geo::BARON_PIT,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EventKind {
    /// `pos_estimated` is true when the source had no ward coordinates
    /// (Riot Match-V5) and the placer's interpolated position was used instead.
    WardPlaced { ward: WardKind, pos_estimated: bool },
    MonsterKilled { monster: Monster },
    /// `assists`: empty if the source does not say.
    ChampionKill {
        victim: u8,
        #[serde(default)]
        assists: Vec<u8>,
    },
    /// `participant` reached `level`. For a jungler, level 2 marks where the first camp died.
    LevelUp { level: u8 },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GameEvent {
    pub t: Millis,
    pub participant: Option<u8>,
    pub side: Option<Side>,
    pub pos: Option<Coord>,
    #[serde(flatten)]
    pub kind: EventKind,
}

/// Longer than any game of League of Legends: a length beyond it is a damaged file.
pub const MAX_GAME_MS: Millis = 4 * 3_600_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MatchTimeline {
    pub match_id: String,
    /// Adapter id that produced this timeline.
    pub source: String,
    /// Team names indexed by [`Side::index`].
    pub teams: [String; 2],
    /// Exactly 10 entries, `participants[i].id == i`.
    pub participants: Vec<Participant>,
    /// Position track per participant id, sorted by time.
    pub tracks: Vec<Vec<PositionSample>>,
    /// Sorted by time.
    pub events: Vec<GameEvent>,
    pub duration: Millis,
    #[serde(default)]
    pub info: MatchInfo,
}

/// What a source may know about a match beyond the play on the map. Empty means unknown.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MatchInfo {
    /// `"16.17"`; decides the timers.
    pub patch: String,
    /// ISO date (and time).
    pub date: String,
    pub event: String,
    pub winner: Option<Side>,
    /// Bans and picks in draft order.
    pub draft: Vec<DraftMove>,
    /// The source reports control wards but no trinket wards (GRID).
    pub control_wards_only: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftMove {
    pub side: Side,
    pub ban: bool,
    pub champion: String,
}

impl MatchTimeline {
    pub fn timers(&self) -> &'static crate::rules::Timers {
        crate::rules::Timers::for_patch(&self.info.patch)
    }

    /// Sorts tracks and events, checks the participant invariant and refuses a game that would last for days.
    pub fn finalize(&mut self) -> Result<(), String> {
        self.participants.sort_by_key(|p| p.id);
        if self.participants.len() != 10 {
            return Err(format!("expected 10 participants, got {}", self.participants.len()));
        }
        for (i, p) in self.participants.iter().enumerate() {
            if p.id as usize != i || participant_id(p.side, p.role) != p.id {
                return Err(format!(
                    "participant roster is not one player per role per side (slot {i}: {:?} {:?})",
                    p.side, p.role
                ));
            }
        }
        self.tracks.resize(10, Vec::new());
        // A place off the map is a damaged value: it is kept at the edge, and one that is no number is dropped. Every walk along
        // a path (lines of sight, distances) then stays as short as the map.
        let on_map = |c: Coord| (c.x.is_finite() && c.y.is_finite()).then(|| c.clamp_map());
        for t in &mut self.tracks {
            t.retain_mut(|s| on_map(s.pos).map(|c| s.pos = c).is_some());
            t.sort_by_key(|s| s.t);
        }
        for e in &mut self.events {
            e.pos = e.pos.and_then(on_map);
        }
        self.events.sort_by_key(|e| e.t);
        if self.duration == 0 {
            self.duration = self
                .tracks
                .iter()
                .filter_map(|t| t.last().map(|s| s.t))
                .chain(self.events.last().map(|e| e.t))
                .max()
                .unwrap_or(0);
        }
        // The longest professional game lasted about 95 minutes. A damaged length would make every analysis walk it in 10 s steps.
        if self.duration > MAX_GAME_MS {
            return Err(format!("the game would last {} hours: the file is damaged", self.duration / 3_600_000));
        }
        Ok(())
    }

    pub fn side_of(&self, team: &str) -> Option<Side> {
        Side::BOTH.into_iter().find(|s| self.teams[s.index()].eq_ignore_ascii_case(team))
    }

    pub fn participant(&self, side: Side, role: Role) -> &Participant {
        &self.participants[participant_id(side, role) as usize]
    }

    pub fn members(&self, side: Side) -> &[Participant] {
        let s = side.index() * 5;
        &self.participants[s..s + 5]
    }

    /// Linearly interpolated position. Clamps to the first/last sample.
    pub fn position_at(&self, pid: u8, t: Millis) -> Option<Coord> {
        let track = self.tracks.get(pid as usize)?;
        let first = track.first()?;
        if t <= first.t {
            return Some(first.pos);
        }
        let last = track.last()?;
        if t >= last.t {
            return Some(last.pos);
        }
        let i = track.partition_point(|s| s.t <= t);
        let (a, b) = (track[i - 1], track[i]);
        let span = (b.t - a.t).max(1) as f32;
        Some(a.pos.lerp(b.pos, (t - a.t) as f32 / span))
    }

    /// Median spacing between position samples (ms) — tells the UI how much to trust 5 s pathing.
    pub fn sample_interval_ms(&self) -> Millis {
        let mut gaps: Vec<Millis> = self
            .tracks
            .iter()
            .flat_map(|t| t.windows(2).map(|w| w[1].t - w[0].t))
            .collect();
        if gaps.is_empty() {
            return 0;
        }
        let mid = gaps.len() / 2;
        *gaps.select_nth_unstable(mid).1
    }

    pub fn position_count(&self) -> usize {
        self.tracks.iter().map(Vec::len).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolation_and_clamping() {
        let mut m = MatchTimeline {
            match_id: "m".into(),
            source: "test".into(),
            teams: ["A".into(), "B".into()],
            participants: Side::BOTH
                .iter()
                .flat_map(|&side| {
                    Role::ALL.iter().map(move |&role| Participant {
                        id: participant_id(side, role),
                        side,
                        role,
                        champion: "Ahri".into(),
                        player: "p".into(),
                    })
                })
                .collect(),
            tracks: vec![
                vec![PositionSample { t: 2000, pos: Coord::new(100.0, 100.0) }, PositionSample { t: 0, pos: Coord::new(0.0, 0.0) }],
                // Damaged places: far off the map, and none at all.
                vec![PositionSample { t: 0, pos: Coord::new(1e30, -5.0) }, PositionSample { t: 1000, pos: Coord::new(f32::NAN, 10.0) }],
            ],
            events: vec![],
            duration: 0, info: MatchInfo::default() };
        m.finalize().unwrap();
        assert_eq!(m.duration, 2000);
        assert_eq!(m.position_at(0, 1000), Some(Coord::new(50.0, 50.0)));
        assert_eq!(m.position_at(0, 9000), Some(Coord::new(100.0, 100.0)));
        assert_eq!(m.position_at(3, 0), None);
        assert_eq!(m.side_of("b"), Some(Side::Red));
        assert_eq!(m.tracks[1].iter().map(|s| (s.t, s.pos)).collect::<Vec<_>>(), [(0, Coord::new(crate::geo::MAP_SIZE, 0.0))], "kept at the edge, or dropped");
    }

    #[test]
    fn role_spellings_normalize() {
        assert_eq!(Role::parse("UTILITY"), Some(Role::Support));
        assert_eq!(Role::parse("BOTTOM"), Some(Role::Bot));
        assert_eq!(Role::parse("middle"), Some(Role::Mid));
        assert_eq!(Monster::parse("BARON_NASHOR"), Some(Monster::Baron));
        assert_eq!(Monster::parse("HORDE"), Some(Monster::Grubs));
        assert_eq!(WardKind::parse("CONTROL_WARD"), WardKind::Control);
        assert_eq!(WardKind::parse("YELLOW_TRINKET"), WardKind::Stealth);
    }
}
