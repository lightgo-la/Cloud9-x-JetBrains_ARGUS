//! Source adapters: provider JSON -> [`MatchTimeline`].
//!
//! Each provider names things differently (`WARD_PLACED` vs `ward-placed`,
//! `UTILITY` vs `support`, team ids `100/200` vs `blue/red`). Adapters
//! normalise all of that so the engines only ever see the internal model.

use crate::geo::{Coord, Side};
use crate::model::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;

#[derive(Debug)]
pub struct AdapterError(pub String);

impl fmt::Display for AdapterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for AdapterError {}

pub trait TimelineAdapter {
    fn id(&self) -> &'static str;
    fn parse(&self, raw: &str) -> Result<MatchTimeline, AdapterError>;
}

pub fn adapters() -> [&'static dyn TimelineAdapter; 2] {
    [&GridLikeAdapter, &RiotMatchV5Adapter]
}

/// How the error for a game on another map (ARAM, Arena, ...) starts. The page recognises it by this text.
pub const OTHER_MAP: &str = "not played on Summoner's Rift";

/// Tries every adapter; returns the first success or all failure reasons.
pub fn parse_any(raw: &str) -> Result<MatchTimeline, AdapterError> {
    let mut reasons = Vec::new();
    for a in adapters() {
        match a.parse(raw) {
            Ok(m) => return Ok(m),
            Err(e) if e.0.starts_with(OTHER_MAP) => return Err(e), // read and understood: the other reasons would only confuse
            Err(e) => reasons.push(format!("{}: {}", a.id(), e)),
        }
    }
    Err(AdapterError(format!("no adapter accepted the file ({})", reasons.join("; "))))
}

/// `WARD_PLACED`, `wardPlaced`, `ward-placed`, `ward_placed` -> `ward-placed`.
pub fn normalize_event_name(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    let mut prev_lower = false;
    for ch in s.chars() {
        if ch == '_' || ch == '-' || ch == ' ' || ch == '.' {
            if !out.ends_with('-') && !out.is_empty() {
                out.push('-');
            }
            prev_lower = false;
        } else if ch.is_ascii_uppercase() {
            if prev_lower && !out.ends_with('-') {
                out.push('-');
            }
            out.push(ch.to_ascii_lowercase());
            prev_lower = false;
        } else {
            out.push(ch);
            prev_lower = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        }
    }
    out
}

// ---------------------------------------------------------------------------
// GRID-style event stream
// ---------------------------------------------------------------------------

/// A GRID-style series event stream (kebab-case event names, per-player ids).
///
/// NOTE: this is ARGUS' own compact, one-file-per-game shape modelled on GRID's event conventions.
/// Real GRID series feeds are converted to it by the `argus-grid` crate (`argus import`).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridDoc {
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub series_id: String,
    pub game_id: String,
    pub teams: Vec<GridTeam>,
    pub players: Vec<GridPlayer>,
    #[serde(default)]
    pub duration_ms: u32,
    #[serde(default)]
    pub info: MatchInfo,
    pub events: Vec<GridEvent>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GridTeam {
    pub side: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GridPlayer {
    pub id: String,
    pub name: String,
    pub side: String,
    pub role: String,
    pub champion: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub occurred_at_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub player_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_side: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ward_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monster: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub victim_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assist_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    /// For `positions-snapshot`: `[playerId, x, y]` per player.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub positions: Option<Vec<(String, f32, f32)>>,
}

pub struct GridLikeAdapter;

impl TimelineAdapter for GridLikeAdapter {
    fn id(&self) -> &'static str {
        "grid-like"
    }

    fn parse(&self, raw: &str) -> Result<MatchTimeline, AdapterError> {
        let doc: GridDoc = serde_json::from_str(raw).map_err(|e| AdapterError(e.to_string()))?;
        grid_to_timeline(&doc)
    }
}

pub fn grid_to_timeline(doc: &GridDoc) -> Result<MatchTimeline, AdapterError> {
    let mut teams = [String::from("Blue"), String::from("Red")];
    for t in &doc.teams {
        let side = Side::parse(&t.side).ok_or_else(|| AdapterError(format!("unknown side {:?}", t.side)))?;
        teams[side.index()] = t.name.clone();
    }
    let mut ids: HashMap<&str, u8> = HashMap::new();
    let mut participants = Vec::with_capacity(10);
    for p in &doc.players {
        let side = Side::parse(&p.side).ok_or_else(|| AdapterError(format!("player {}: unknown side", p.id)))?;
        let role = Role::parse(&p.role).ok_or_else(|| AdapterError(format!("player {}: unknown role {:?}", p.id, p.role)))?;
        let id = participant_id(side, role);
        if ids.values().any(|&v| v == id) {
            return Err(AdapterError(format!("two players on {side:?} {role:?}")));
        }
        ids.insert(p.id.as_str(), id);
        participants.push(Participant { id, side, role, champion: p.champion.clone(), player: p.name.clone() });
    }
    let pid = |s: &Option<String>| s.as_deref().and_then(|s| ids.get(s).copied());
    let side_of = |p: Option<u8>| p.map(|p| if p < 5 { Side::Blue } else { Side::Red });

    let mut tracks: Vec<Vec<PositionSample>> = vec![Vec::new(); 10];
    let mut events = Vec::new();
    for e in &doc.events {
        let t = e.occurred_at_ms;
        let pos = match (e.x, e.y) {
            (Some(x), Some(y)) => Some(Coord::new(x, y)),
            _ => None,
        };
        match normalize_event_name(&e.kind).as_str() {
            "positions-snapshot" => {
                for (id, x, y) in e.positions.iter().flatten() {
                    if let Some(&p) = ids.get(id.as_str()) {
                        tracks[p as usize].push(PositionSample { t, pos: Coord::new(*x, *y) });
                    }
                }
            }
            "player-position" => {
                if let (Some(p), Some(pos)) = (pid(&e.player_id), pos) {
                    tracks[p as usize].push(PositionSample { t, pos });
                }
            }
            "ward-placed" | "player-placed-ward" => {
                let p = pid(&e.player_id);
                events.push(GameEvent {
                    t,
                    participant: p,
                    side: side_of(p).or_else(|| e.team_side.as_deref().and_then(Side::parse)),
                    pos,
                    kind: EventKind::WardPlaced {
                        ward: WardKind::parse(e.ward_type.as_deref().unwrap_or("")),
                        pos_estimated: false,
                    },
                });
            }
            "monster-killed" | "team-killed-monster" | "elite-monster-kill" => {
                let Some(monster) = e.monster.as_deref().and_then(Monster::parse) else { continue };
                let p = pid(&e.player_id);
                events.push(GameEvent {
                    t,
                    participant: p,
                    side: e.team_side.as_deref().and_then(Side::parse).or_else(|| side_of(p)),
                    pos,
                    kind: EventKind::MonsterKilled { monster },
                });
            }
            "level-up" => {
                if let (Some(p), Some(level)) = (pid(&e.player_id), e.level) {
                    events.push(GameEvent { t, participant: Some(p), side: side_of(Some(p)), pos, kind: EventKind::LevelUp { level } });
                }
            }
            "champion-kill" | "player-killed-player" => {
                let Some(victim) = pid(&e.victim_id) else { continue };
                let p = pid(&e.player_id);
                events.push(GameEvent {
                    t,
                    participant: p,
                    side: side_of(p),
                    pos,
                    kind: EventKind::ChampionKill { victim, assists: e.assist_ids.iter().filter_map(|a| ids.get(a.as_str()).copied()).collect() },
                });
            }
            _ => {}
        }
    }
    let mut m = MatchTimeline {
        match_id: doc.game_id.clone(),
        source: "grid-like".into(),
        teams,
        participants,
        tracks,
        events,
        duration: doc.duration_ms,
        info: doc.info.clone(),
    };
    m.finalize().map_err(AdapterError)?;
    Ok(m)
}

// ---------------------------------------------------------------------------
// Riot Match-V5 (timeline, optionally bundled with the match DTO)
// ---------------------------------------------------------------------------

/// Accepts either a raw Match-V5 timeline DTO (`{metadata, info:{frames}}`)
/// or a bundle `{ "match": <match DTO>, "timeline": <timeline DTO>, "teamNames": {"100": .., "200": ..} }`.
/// Tournament exports (Leaguepedia's "V5 data") are the same DTOs without the `metadata` / `info`
/// wrapper; both forms are read.
///
/// What tournament files taught us (found by `argus-qa real`):
/// * `teamPosition` is unreliable there — shuffled, with one `AFK` per team — so it counts only if a team's
///   five positions are the five roles; otherwise the participant order is used, which tournament lobbies
///   keep (top, jungle, mid, bot, support);
/// * `WARD_PLACED` with `wardType: "UNDEFINED"` is not a ward (Jhin traps, Bard shrines, ...);
///   without it the counts equal Riot's own `wardsPlaced`;
/// * player names carry the team tag ("C9 Player"), used as the team name when none is given.
///
/// Known limitations of the source (surfaced, not hidden):
/// * positions exist only once per frame (default 60 s) — 5 s pathing is interpolated;
/// * `WARD_PLACED` has no coordinates — the placer's interpolated position is used
///   and the event is flagged `pos_estimated`.
///
/// Only games on Summoner's Rift are accepted: zones, objectives and walls mean nothing elsewhere.
pub struct RiotMatchV5Adapter;

#[derive(Deserialize)]
struct RiotBundle {
    #[serde(rename = "match")]
    match_: Option<RiotMatch>,
    timeline: Option<RiotTimeline>,
    #[serde(rename = "teamNames")]
    team_names: Option<HashMap<String, String>>,
    /// A timeline DTO on its own, wrapped or not.
    #[serde(flatten)]
    root: RiotTimeline,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotTimeline {
    metadata: Option<RiotMeta>,
    info: Option<RiotTimelineInfo>,
    // Unwrapped form.
    frames: Option<Vec<RiotFrame>>,
    game_id: Option<RiotGameId>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RiotGameId {
    Number(u64),
    Text(String),
}

impl RiotGameId {
    fn with_platform(&self, platform: Option<&str>) -> String {
        let id = match self {
            RiotGameId::Number(n) => n.to_string(),
            RiotGameId::Text(s) => s.clone(),
        };
        platform.map(|p| format!("{p}_{id}")).unwrap_or(id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotMeta {
    match_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotTimelineInfo {
    frames: Vec<RiotFrame>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotFrame {
    timestamp: u32,
    #[serde(default)]
    participant_frames: HashMap<String, RiotParticipantFrame>,
    #[serde(default)]
    events: Vec<RiotEvent>,
}

#[derive(Deserialize)]
struct RiotParticipantFrame {
    position: Option<RiotPos>,
}

#[derive(Deserialize, Clone, Copy)]
struct RiotPos {
    x: f32,
    y: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotEvent {
    #[serde(rename = "type")]
    kind: String,
    timestamp: u32,
    creator_id: Option<u8>,
    ward_type: Option<String>,
    killer_id: Option<u8>,
    killer_team_id: Option<u16>,
    monster_type: Option<String>,
    victim_id: Option<u8>,
    #[serde(default)]
    assisting_participant_ids: Vec<u8>,
    position: Option<RiotPos>,
}

#[derive(Deserialize)]
struct RiotMatch {
    metadata: Option<RiotMeta>,
    info: Option<RiotMatchInfo>,
    // Unwrapped form.
    #[serde(flatten)]
    bare: RiotMatchBare,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotMatchBare {
    #[serde(default)]
    game_duration: u32,
    game_version: Option<String>,
    participants: Option<Vec<RiotMatchParticipant>>,
    platform_id: Option<String>,
    game_id: Option<RiotGameId>,
    map_id: Option<u32>,
    game_creation: Option<u64>,
    #[serde(default)]
    teams: Vec<RiotTeam>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotTeam {
    team_id: u16,
    #[serde(default)]
    win: bool,
    #[serde(default)]
    bans: Vec<RiotBan>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotBan {
    /// -1: no ban.
    champion_id: i32,
    #[serde(default)]
    pick_turn: u32,
}

/// The champion of Riot's numeric id (`data/riot_champion_ids.csv`, from Data Dragon), or None for an id it does not know.
pub fn riot_champion(id: i32) -> Option<&'static str> {
    include_str!("../data/riot_champion_ids.csv")
        .lines()
        .filter(|l| !l.starts_with('#'))
        .skip(1)
        .find_map(|l| l.split_once(',').filter(|(n, _)| n.parse() == Ok(id)).map(|(_, name)| name))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotMatchInfo {
    #[serde(default)]
    game_duration: u32,
    game_version: Option<String>,
    participants: Vec<RiotMatchParticipant>,
    map_id: Option<u32>,
    /// Milliseconds since 1970.
    game_creation: Option<u64>,
    #[serde(default)]
    teams: Vec<RiotTeam>,
}

impl RiotMatchInfo {
    /// The bans in the order they were made (Riot's files have no picks in draft order). Unknown ids are left out.
    fn bans(&self) -> Vec<DraftMove> {
        let mut out: Vec<(u32, DraftMove)> = self
            .teams
            .iter()
            .flat_map(|t| t.bans.iter().map(move |b| (t.team_id, b)))
            .filter_map(|(team, b)| Some((b.pick_turn, DraftMove { side: if team == 200 { Side::Red } else { Side::Blue }, ban: true, champion: riot_champion(b.champion_id)?.into() })))
            .collect();
        out.sort_by_key(|b| b.0);
        out.into_iter().map(|b| b.1).collect()
    }

    /// Nobody wins a game that was remade.
    fn winner(&self) -> Option<Side> {
        match self.teams.iter().filter(|t| t.win).map(|t| t.team_id).collect::<Vec<_>>()[..] {
            [100] => Some(Side::Blue),
            [200] => Some(Side::Red),
            _ => None,
        }
    }
}

/// `2026-08-29T20:06:06Z` from milliseconds since 1970 (days to a date after Howard Hinnant's `civil_from_days`).
pub fn iso_time(ms: u64) -> String {
    let s = ms / 1000;
    let z = s / 86_400 + 719_468;
    let (era, doe) = (z / 146_097, z % 146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    format!("{:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", yoe + era * 400 + (m <= 2) as u64, s / 3600 % 24, s / 60 % 60, s % 60)
}

/// Riot's id of Summoner's Rift since 2014; 12 is the Howling Abyss (ARAM), 30 the Arena.
const SUMMONERS_RIFT: u32 = 11;

/// A timeline does not name its map, but its first frame shows both teams at their fountains. Every other map is smaller (the Howling Abyss
/// ends at 12,850), so nobody stands near red's. In 63 tournament games all red players were within 800 units of it.
fn starts_elsewhere(first: &RiotFrame) -> bool {
    let red: Vec<Coord> = (6..=10u8).filter_map(|id| first.participant_frames.get(&id.to_string())?.position).map(|p| Coord::new(p.x, p.y)).collect();
    first.timestamp < 5_000 && red.len() == 5 && red.iter().all(|p| p.dist(Side::Red.fountain()) > 2_000.0)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotMatchParticipant {
    participant_id: u8,
    team_id: u16,
    champion_name: String,
    #[serde(default)]
    team_position: String,
    riot_id_game_name: Option<String>,
    summoner_name: Option<String>,
}

impl RiotMatchParticipant {
    fn name(&self) -> String {
        [&self.riot_id_game_name, &self.summoner_name].into_iter().flatten().find(|n| !n.is_empty()).cloned().unwrap_or_default()
    }
}

/// Roles of one team's players, given in participant order.
fn team_roles(team: &[&RiotMatchParticipant]) -> Vec<Role> {
    let stated: Vec<Role> = team.iter().filter_map(|p| Role::parse(&p.team_position)).collect();
    if stated.len() == team.len() && Role::ALL.iter().all(|r| stated.contains(r)) {
        return stated;
    }
    (0..team.len()).map(|i| Role::from_index(i % 5)).collect()
}

/// The tag all five players carry in front of their names ("C9 Player" -> "C9").
fn team_tag<'a>(names: &[&'a str]) -> Option<&'a str> {
    let tag = names.first()?.split_once(' ')?.0;
    (names.len() == 5 && !tag.is_empty() && names.iter().all(|n| n.split_once(' ').is_some_and(|(t, _)| t == tag))).then_some(tag)
}

impl TimelineAdapter for RiotMatchV5Adapter {
    fn id(&self) -> &'static str {
        "riot-match-v5"
    }

    fn parse(&self, raw: &str) -> Result<MatchTimeline, AdapterError> {
        let b: RiotBundle = serde_json::from_str(raw).map_err(|e| AdapterError(e.to_string()))?;
        let timeline = b.timeline.unwrap_or(b.root);
        let frames = timeline.info.map(|i| i.frames).or(timeline.frames).ok_or_else(|| AdapterError("missing timeline.info.frames".into()))?;
        if frames.is_empty() {
            return Err(AdapterError("timeline has no frames".into()));
        }
        let mut match_id = timeline.metadata.and_then(|m| m.match_id);
        let mut info = None;
        if let Some(m) = b.match_ {
            let bare_id = m.bare.game_id.as_ref().map(|g| g.with_platform(m.bare.platform_id.as_deref()));
            match_id = match_id.or_else(|| m.metadata.and_then(|m| m.match_id)).or(bare_id);
            let bare = RiotMatchInfo { game_duration: m.bare.game_duration, game_version: m.bare.game_version, participants: m.bare.participants.unwrap_or_default(), map_id: m.bare.map_id, game_creation: m.bare.game_creation, teams: m.bare.teams };
            info = Some(m.info.unwrap_or(bare));
        }
        match info.as_ref().and_then(|i| i.map_id) {
            Some(SUMMONERS_RIFT) => {}
            Some(id) => return Err(AdapterError(format!("{OTHER_MAP} (map {id})"))),
            None if starts_elsewhere(&frames[0]) => return Err(AdapterError(OTHER_MAP.into())),
            None => {}
        }
        let match_id = match_id.or_else(|| timeline.game_id.map(|g| g.with_platform(None))).unwrap_or_else(|| "riot-match".into());

        // Riot participantId (1..=10) -> internal id.
        let mut map = [255u8; 11];
        let mut participants = Vec::with_capacity(10);
        if let Some(info) = &info {
            for side in Side::BOTH {
                let mut team: Vec<&RiotMatchParticipant> = info.participants.iter().filter(|p| (p.team_id == 200) == (side == Side::Red)).collect();
                team.sort_by_key(|p| p.participant_id);
                for (p, role) in team.iter().zip(team_roles(&team)) {
                    let id = participant_id(side, role);
                    if (1..=10).contains(&p.participant_id) {
                        map[p.participant_id as usize] = id;
                    }
                    participants.push(Participant { id, side, role, champion: p.champion_name.clone(), player: p.name() });
                }
            }
        } else {
            // Without the match DTO the conventional order is top, jungle, mid, bot, support.
            for rid in 1..=10u8 {
                let side = if rid <= 5 { Side::Blue } else { Side::Red };
                let role = Role::from_index((rid as usize - 1) % 5);
                let id = participant_id(side, role);
                map[rid as usize] = id;
                participants.push(Participant { id, side, role, champion: "Unknown".into(), player: format!("P{rid}") });
            }
        }
        let internal = |rid: Option<u8>| rid.and_then(|r| map.get(r as usize).copied()).filter(|&v| v < 10);

        let mut tracks: Vec<Vec<PositionSample>> = vec![Vec::new(); 10];
        for f in &frames {
            for (k, pf) in &f.participant_frames {
                let (Ok(rid), Some(pos)) = (k.parse::<u8>(), pf.position) else { continue };
                if let Some(id) = internal(Some(rid)) {
                    tracks[id as usize].push(PositionSample { t: f.timestamp, pos: Coord::new(pos.x, pos.y) });
                }
            }
        }
        let mut teams = Side::BOTH.map(|side| {
            let names: Vec<&str> = participants.iter().filter(|p| p.side == side).map(|p| p.player.as_str()).collect();
            team_tag(&names).unwrap_or(if side == Side::Blue { "Blue Team" } else { "Red Team" }).to_string()
        });
        if let Some(names) = &b.team_names {
            if let Some(n) = names.get("100") {
                teams[0] = n.clone();
            }
            if let Some(n) = names.get("200") {
                teams[1] = n.clone();
            }
        }
        let mut m = MatchTimeline {
            match_id,
            source: "riot-match-v5".into(),
            teams,
            participants,
            tracks,
            events: Vec::new(),
            duration: 0,
            info: info.as_ref().map_or_else(Default::default, |i| MatchInfo { patch: i.game_version.clone().unwrap_or_default(), date: i.game_creation.map(iso_time).unwrap_or_default(), winner: i.winner(), draft: i.bans(), ..Default::default() }),
        };
        // `gameDuration` is seconds since patch 11.20 and milliseconds before it; whole seconds
        // also truncate the end, so Riot's final frame (stamped at game end) wins. Event times are
        // not trusted for this: one corrupt timestamp would stretch the game to 49 days.
        let declared = info.as_ref().map(|i| i.game_duration).unwrap_or(0);
        let declared_ms = if declared > 100_000 { declared } else { declared.saturating_mul(1000) };
        let last_frame = frames.iter().map(|f| f.timestamp).max().unwrap_or(0);
        m.duration = declared_ms.max(last_frame);
        m.finalize().map_err(AdapterError)?;

        let side_of = |p: Option<u8>| p.map(|p| if p < 5 { Side::Blue } else { Side::Red });
        let mut events = Vec::new();
        for f in &frames {
            for e in &f.events {
                let pos = e.position.map(|p| Coord::new(p.x, p.y));
                match normalize_event_name(&e.kind).as_str() {
                    "ward-placed" if e.ward_type.as_deref() == Some("UNDEFINED") => {} // traps, shrines: not wards
                    "ward-placed" => {
                        let p = internal(e.creator_id);
                        let est = p.and_then(|p| m.position_at(p, e.timestamp));
                        events.push(GameEvent {
                            t: e.timestamp,
                            participant: p,
                            side: side_of(p),
                            pos: pos.or(est),
                            kind: EventKind::WardPlaced {
                                ward: WardKind::parse(e.ward_type.as_deref().unwrap_or("")),
                                pos_estimated: pos.is_none(),
                            },
                        });
                    }
                    "elite-monster-kill" => {
                        let Some(monster) = e.monster_type.as_deref().and_then(Monster::parse) else { continue };
                        let p = internal(e.killer_id);
                        let side = match e.killer_team_id {
                            Some(100) => Some(Side::Blue),
                            Some(200) => Some(Side::Red),
                            _ => side_of(p),
                        };
                        events.push(GameEvent { t: e.timestamp, participant: p, side, pos, kind: EventKind::MonsterKilled { monster } });
                    }
                    "champion-kill" => {
                        let Some(victim) = internal(e.victim_id) else { continue };
                        let p = internal(e.killer_id);
                        events.push(GameEvent { t: e.timestamp, participant: p, side: side_of(p), pos, kind: EventKind::ChampionKill { victim, assists: e.assisting_participant_ids.iter().filter_map(|&a| internal(Some(a))).collect() } });
                    }
                    _ => {}
                }
            }
        }
        m.events = events;
        m.finalize().map_err(AdapterError)?;
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_names_normalize() {
        for s in ["WARD_PLACED", "ward-placed", "wardPlaced", "ward_placed", "Ward Placed"] {
            assert_eq!(normalize_event_name(s), "ward-placed", "{s}");
        }
        assert_eq!(normalize_event_name("ELITE_MONSTER_KILL"), "elite-monster-kill");
        assert_eq!(normalize_event_name("positionsSnapshot"), "positions-snapshot");
    }

    fn roster_json(extra_events: &str) -> String {
        let mut players = Vec::new();
        for (side, pfx) in [("blue", "b"), ("red", "r")] {
            for role in ["top", "jungle", "mid", "adc", "support"] {
                players.push(format!(
                    r#"{{"id":"{pfx}{role}","name":"{pfx}-{role}","side":"{side}","role":"{role}","champion":"Ahri"}}"#
                ));
            }
        }
        format!(
            r#"{{"gameId":"g1","teams":[{{"side":"blue","name":"Alpha"}},{{"side":"red","name":"Beta"}}],
            "players":[{}],"events":[
              {{"type":"positions-snapshot","occurredAtMs":0,"positions":[["bjungle",100,200]]}},
              {{"type":"positions-snapshot","occurredAtMs":2000,"positions":[["bjungle",300,400]]}}
              {extra}
            ]}}"#,
            players.join(","),
            extra = if extra_events.is_empty() { String::new() } else { format!(",{extra_events}") }
        )
    }

    #[test]
    fn grid_like_parses_and_normalizes_names() {
        let raw = roster_json(
            r#"{"type":"WARD_PLACED","occurredAtMs":1500,"playerId":"rsupport","x":5,"y":6,"wardType":"control"},
               {"type":"monster-killed","occurredAtMs":1800,"teamSide":"red","monster":"DRAGON"}"#,
        );
        let m = parse_any(&raw).unwrap();
        assert_eq!(m.source, "grid-like");
        assert_eq!(m.teams, ["Alpha".to_string(), "Beta".to_string()]);
        let jg = participant_id(Side::Blue, Role::Jungle);
        assert_eq!(m.tracks[jg as usize].len(), 2);
        assert_eq!(m.events.len(), 2);
        match &m.events[0] {
            GameEvent { participant: Some(9), side: Some(Side::Red), kind: EventKind::WardPlaced { ward: WardKind::Control, pos_estimated: false }, .. } => {}
            e => panic!("unexpected {e:?}"),
        }
    }

    #[test]
    fn duplicate_role_is_rejected() {
        let raw = roster_json("").replace(r#""role":"mid""#, r#""role":"top""#);
        let err = GridLikeAdapter.parse(&raw).unwrap_err();
        assert!(err.0.contains("two players"), "{err}");
    }

    #[test]
    fn riot_timeline_estimates_ward_positions() {
        let raw = r#"{"metadata":{"matchId":"KR_1"},"info":{"frameInterval":60000,"frames":[
            {"timestamp":0,"participantFrames":{"5":{"position":{"x":1000,"y":1000}}},"events":[]},
            {"timestamp":60000,"participantFrames":{"5":{"position":{"x":3000,"y":1000}}},"events":[
                {"type":"WARD_PLACED","timestamp":30000,"creatorId":5,"wardType":"YELLOW_TRINKET"},
                {"type":"ELITE_MONSTER_KILL","timestamp":50000,"killerId":7,"killerTeamId":200,"monsterType":"DRAGON","position":{"x":9866,"y":4414}}
            ]}]}}"#;
        let m = parse_any(raw).unwrap();
        assert_eq!(m.source, "riot-match-v5");
        assert_eq!(m.match_id, "KR_1");
        assert_eq!(m.sample_interval_ms(), 60_000);
        let w = &m.events[0];
        assert_eq!(w.participant, Some(participant_id(Side::Blue, Role::Support)));
        assert_eq!(w.pos, Some(Coord::new(2000.0, 1000.0)));
        assert!(matches!(w.kind, EventKind::WardPlaced { pos_estimated: true, .. }));
        assert!(matches!(m.events[1].kind, EventKind::MonsterKilled { monster: Monster::Dragon }));
        assert_eq!(m.events[1].side, Some(Side::Red));
    }

    #[test]
    fn riot_bundle_uses_match_dto_for_sides_roles_and_names() {
        // Participant 1 is listed as red support; Riot ids must not be assumed to be ordered.
        let mut parts = Vec::new();
        for rid in 1..=10u8 {
            let (team, pos) = match rid {
                1 => (200, "UTILITY"),
                10 => (100, "TOP"),
                r if r <= 5 => (100, ["", "", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"][r as usize]),
                r => (200, ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "", ""][(r - 6) as usize]),
            };
            parts.push(format!(r#"{{"participantId":{rid},"teamId":{team},"championName":"MonkeyKing","teamPosition":"{pos}","riotIdGameName":"p{rid}"}}"#));
        }
        let raw = format!(
            r#"{{"teamNames":{{"100":"Alpha","200":"Beta"}},"match":{{"info":{{"gameDuration":120,"participants":[{}]}}}},
            "timeline":{{"metadata":{{"matchId":"KR_2"}},"info":{{"frames":[
              {{"timestamp":0,"participantFrames":{{"1":{{"position":{{"x":14000,"y":14000}}}}}},"events":[]}},
              {{"timestamp":60000,"participantFrames":{{"1":{{"position":{{"x":13000,"y":14000}}}}}},"events":[
                 {{"type":"WARD_PLACED","timestamp":30000,"creatorId":1,"wardType":"CONTROL_WARD"}}]}}]}}}}}}"#,
            parts.join(",")
        );
        let m = RiotMatchV5Adapter.parse(&raw).unwrap();
        assert_eq!(m.teams, ["Alpha".to_string(), "Beta".to_string()]);
        assert_eq!(m.duration, 120_000);
        // Legacy millisecond durations and a final frame past the truncated seconds are both honoured.
        let legacy = raw.replace(r#""gameDuration":120"#, r#""gameDuration":125500"#);
        assert_eq!(RiotMatchV5Adapter.parse(&legacy).unwrap().duration, 125_500);
        let red_sup = participant_id(Side::Red, Role::Support);
        assert_eq!(m.participants[red_sup as usize].player, "p1");
        assert_eq!(m.tracks[red_sup as usize].len(), 2);
        assert_eq!(m.events[0].participant, Some(red_sup));
        assert_eq!(m.events[0].side, Some(Side::Red));
        assert_eq!(m.participants[participant_id(Side::Blue, Role::Top) as usize].player, "p10");
    }

    /// The shape of a real tournament export: no wrappers, shuffled positions with an `AFK`, tagged names.
    fn tournament_json(wrapped: bool, names: &str) -> String {
        let positions = ["AFK", "BOTTOM", "UTILITY", "TOP", "JUNGLE", "AFK", "UTILITY", "TOP", "BOTTOM", "JUNGLE"];
        let parts: Vec<String> = positions
            .iter()
            .enumerate()
            .map(|(i, pos)| {
                let (team, tag) = if i < 5 { (100, "C9") } else { (200, "FUR") };
                format!(r#"{{"participantId":{},"teamId":{team},"championName":"Ahri","teamPosition":"{pos}","riotIdGameName":"{tag} p{}","summonerName":""}}"#, i + 1, i + 1)
            })
            .collect();
        let m = format!(r#"{{"gameDuration":120,"gameId":480123,"platformId":"LOLTMNT02","participants":[{}]}}"#, parts.join(","));
        let t = r#"{"frameInterval":60000,"gameId":480123,"participants":[{"participantId":1,"puuid":"x"}],"frames":[
            {"timestamp":0,"participantFrames":{"2":{"position":{"x":1000,"y":1000}}},"events":[]},
            {"timestamp":60000,"participantFrames":{"2":{"position":{"x":3000,"y":1000}}},"events":[
              {"type":"WARD_PLACED","timestamp":30000,"creatorId":2,"wardType":"YELLOW_TRINKET"},
              {"type":"WARD_PLACED","timestamp":31000,"creatorId":2,"wardType":"UNDEFINED"},
              {"type":"WARD_PLACED","timestamp":32000,"creatorId":0,"wardType":"CONTROL_WARD"}]}]}"#;
        if wrapped { format!(r#"{{"match":{{"info":{m}}},"timeline":{{"info":{t}}}{names}}}"#) } else { format!(r#"{{"match":{m},"timeline":{t}{names}}}"#) }
    }

    #[test]
    fn tournament_exports_without_wrappers_are_read() {
        let m = parse_any(&tournament_json(false, "")).unwrap();
        assert_eq!((m.source.as_str(), m.match_id.as_str(), m.duration), ("riot-match-v5", "LOLTMNT02_480123", 120_000));
        assert_eq!(m.teams, ["C9".to_string(), "FUR".to_string()], "team tags stand in for missing team names");
        // The stated positions are not five roles: the participant order counts.
        for (side, first) in [(Side::Blue, 1), (Side::Red, 6)] {
            for role in Role::ALL {
                assert!(m.participant(side, role).player.ends_with(&format!("p{}", first + role.index())), "{side:?} {role:?}");
            }
        }
        assert_eq!(m.tracks[participant_id(Side::Blue, Role::Jungle) as usize].len(), 2);
        let wards = |m: &MatchTimeline| m.events.iter().filter(|e| matches!(e.kind, EventKind::WardPlaced { .. })).count();
        assert_eq!(wards(&m), 2, "UNDEFINED is a trap or shrine, not a ward");
        // Same content with wrappers, and explicit names win over tags.
        let named = parse_any(&tournament_json(true, r#","teamNames":{"100":"Cloud9","200":"FURIA"}"#)).unwrap();
        assert_eq!(named.teams, ["Cloud9".to_string(), "FURIA".to_string()]);
        assert_eq!(named.participants.iter().map(|p| p.player.clone()).collect::<Vec<_>>(), m.participants.iter().map(|p| p.player.clone()).collect::<Vec<_>>());
    }

    #[test]
    fn a_bare_timeline_is_read_on_its_own() {
        let raw = r#"{"frameInterval":60000,"gameId":7,"frames":[{"timestamp":0,"participantFrames":{"1":{"position":{"x":1,"y":1}}},"events":[]},{"timestamp":60000,"participantFrames":{},"events":[]}]}"#;
        let m = parse_any(raw).unwrap();
        assert_eq!((m.match_id.as_str(), m.teams[0].as_str()), ("7", "Blue Team"));
    }

    #[test]
    fn games_on_other_maps_are_refused() {
        for wrapped in [false, true] {
            let on = |map: u32| parse_any(&tournament_json(wrapped, "").replacen(r#""gameDuration""#, &format!(r#""mapId":{map},"gameDuration""#), 1));
            assert!(on(11).is_ok());
            assert_eq!(on(12).unwrap_err().0, "not played on Summoner's Rift (map 12)", "one clear reason, not one per adapter");
            assert!(on(30).is_err());
        }
        // A timeline on its own: only the place of red's fountain tells.
        let at = |red: u32, t: u32| {
            let frames: Vec<String> = (1..=10).map(|i| format!(r#""{i}":{{"position":{{"x":{0},"y":{0}}}}}"#, if i <= 5 { 600 } else { red })).collect();
            parse_any(&format!(r#"{{"gameId":7,"frames":[{{"timestamp":{t},"participantFrames":{{{}}},"events":[]}},{{"timestamp":{},"participantFrames":{{}},"events":[]}}]}}"#, frames.join(","), t + 60_000))
        };
        assert!(at(14_340, 0).is_ok());
        assert_eq!(at(12_850, 0).unwrap_err().0, OTHER_MAP);
        assert!(at(8_000, 600_000).is_ok(), "a later part of a game starts anywhere");
    }

    #[test]
    fn riot_files_tell_when_a_game_was_and_who_won() {
        let with = |wrapped, extra: &str| parse_any(&tournament_json(wrapped, "").replacen(r#""gameDuration""#, &format!(r#"{extra}"gameDuration""#), 1)).unwrap().info;
        for wrapped in [false, true] {
            let i = with(wrapped, r#""gameCreation":1788033966853,"teams":[{"teamId":100,"win":false},{"teamId":200,"win":true}],"#);
            assert_eq!((i.date.as_str(), i.winner), ("2026-08-29T20:06:06Z", Some(Side::Red)));
            let remake = with(wrapped, r#""teams":[{"teamId":100,"win":false},{"teamId":200,"win":false}],"#);
            assert_eq!((remake.date.as_str(), remake.winner), ("", None));
        }
        for (ms, iso) in [(0, "1970-01-01T00:00:00Z"), (951_827_696_000, "2000-02-29T12:34:56Z"), (1_735_689_599_000, "2024-12-31T23:59:59Z"), (1_735_689_600_000, "2025-01-01T00:00:00Z")] {
            assert_eq!(iso_time(ms), iso);
        }
    }

    #[test]
    fn riot_bans_are_read_under_their_names() {
        let bans = r#""teams":[{"teamId":100,"win":true,"bans":[{"championId":62,"pickTurn":2},{"championId":-1,"pickTurn":4}]},{"teamId":200,"win":false,"bans":[{"championId":904,"pickTurn":1},{"championId":99999,"pickTurn":3}]}],"#;
        for wrapped in [false, true] {
            let i = parse_any(&tournament_json(wrapped, "").replacen(r#""gameDuration""#, &format!(r#"{bans}"gameDuration""#), 1)).unwrap().info;
            let got: Vec<(Side, &str)> = i.draft.iter().map(|d| (d.side, d.champion.as_str())).collect();
            assert_eq!(got, vec![(Side::Red, "Zaahen"), (Side::Blue, "Wukong")], "in turn order, without empty or unknown ones");
            assert!(i.draft.iter().all(|d| d.ban));
        }
        assert_eq!((riot_champion(1), riot_champion(-1)), (Some("Annie"), None));
    }

    #[test]
    fn team_tags_need_all_five_players() {
        assert_eq!(team_tag(&["C9 a", "C9 b", "C9 c", "C9 d", "C9 e"]), Some("C9"));
        assert_eq!(team_tag(&["C9 a", "C9 b", "C9 c", "C9 d", "TL e"]), None);
        assert_eq!(team_tag(&["solo", "queue", "players", "no", "tag"]), None);
    }

    #[test]
    fn a_game_of_days_is_a_damaged_file() {
        let at = |ms: u64| parse_any(&roster_json("").replacen(r#""events""#, &format!(r#""durationMs":{ms},"events""#), 1));
        assert!(at(95 * 60_000).is_ok());
        assert!(at(u32::MAX as u64).unwrap_err().0.contains("damaged"));
    }

    #[test]
    fn garbage_reports_every_adapter() {
        let err = parse_any("{\"hello\":1}").unwrap_err();
        assert!(err.0.contains("grid-like") && err.0.contains("riot-match-v5"), "{err}");
    }
}
