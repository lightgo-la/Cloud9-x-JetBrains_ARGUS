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

/// Tries every adapter; returns the first success or all failure reasons.
pub fn parse_any(raw: &str) -> Result<MatchTimeline, AdapterError> {
    let mut reasons = Vec::new();
    for a in adapters() {
        match a.parse(raw) {
            Ok(m) => return Ok(m),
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
/// NOTE: this is ARGUS' own documented shape modelled on GRID's event
/// conventions, not a verbatim copy of GRID's schema. Mapping real GRID
/// payloads only requires editing this adapter.
#[derive(Clone, Debug, Serialize, Deserialize)]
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
            "champion-kill" | "player-killed-player" => {
                let Some(victim) = pid(&e.victim_id) else { continue };
                let p = pid(&e.player_id);
                events.push(GameEvent {
                    t,
                    participant: p,
                    side: side_of(p),
                    pos,
                    kind: EventKind::ChampionKill { victim },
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
    };
    m.finalize().map_err(AdapterError)?;
    Ok(m)
}

// ---------------------------------------------------------------------------
// Riot Match-V5 (timeline, optionally bundled with the match DTO)
// ---------------------------------------------------------------------------

/// Accepts either a raw Match-V5 timeline DTO (`{metadata, info:{frames}}`)
/// or a bundle `{ "match": <match DTO>, "timeline": <timeline DTO>, "teamNames": {"100": .., "200": ..} }`.
///
/// Known limitations of the source (surfaced, not hidden):
/// * positions exist only once per frame (default 60 s) — 5 s pathing is interpolated;
/// * `WARD_PLACED` has no coordinates — the placer's interpolated position is used
///   and the event is flagged `pos_estimated`.
pub struct RiotMatchV5Adapter;

#[derive(Deserialize)]
struct RiotBundle {
    #[serde(rename = "match")]
    match_: Option<RiotMatch>,
    timeline: Option<RiotTimeline>,
    #[serde(rename = "teamNames")]
    team_names: Option<HashMap<String, String>>,
    metadata: Option<RiotMeta>,
    info: Option<RiotTimelineInfo>,
}

#[derive(Deserialize)]
struct RiotTimeline {
    metadata: Option<RiotMeta>,
    info: RiotTimelineInfo,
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
    position: Option<RiotPos>,
}

#[derive(Deserialize)]
struct RiotMatch {
    metadata: Option<RiotMeta>,
    info: RiotMatchInfo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RiotMatchInfo {
    #[serde(default)]
    game_duration: u32,
    participants: Vec<RiotMatchParticipant>,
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

impl TimelineAdapter for RiotMatchV5Adapter {
    fn id(&self) -> &'static str {
        "riot-match-v5"
    }

    fn parse(&self, raw: &str) -> Result<MatchTimeline, AdapterError> {
        let b: RiotBundle = serde_json::from_str(raw).map_err(|e| AdapterError(e.to_string()))?;
        let (meta, info) = match (b.timeline, b.metadata, b.info) {
            (Some(t), _, _) => (t.metadata, t.info),
            (None, meta, Some(info)) => (meta, info),
            _ => return Err(AdapterError("missing timeline.info.frames".into())),
        };
        if info.frames.is_empty() {
            return Err(AdapterError("timeline has no frames".into()));
        }
        let match_id = meta
            .and_then(|m| m.match_id)
            .or_else(|| b.match_.as_ref().and_then(|m| m.metadata.as_ref()).and_then(|m| m.match_id.clone()))
            .unwrap_or_else(|| "riot-match".into());

        // Riot participantId (1..=10) -> internal id.
        let mut map = [255u8; 11];
        let mut participants = Vec::with_capacity(10);
        if let Some(m) = &b.match_ {
            for p in &m.info.participants {
                let side = if p.team_id == 200 { Side::Red } else { Side::Blue };
                let role = Role::parse(&p.team_position).unwrap_or_else(|| Role::from_index((p.participant_id as usize - 1) % 5));
                let id = participant_id(side, role);
                if (1..=10).contains(&p.participant_id) {
                    map[p.participant_id as usize] = id;
                }
                let player = p.riot_id_game_name.clone().or_else(|| p.summoner_name.clone()).unwrap_or_default();
                participants.push(Participant { id, side, role, champion: p.champion_name.clone(), player });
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
        for f in &info.frames {
            for (k, pf) in &f.participant_frames {
                let (Ok(rid), Some(pos)) = (k.parse::<u8>(), pf.position) else { continue };
                if let Some(id) = internal(Some(rid)) {
                    tracks[id as usize].push(PositionSample { t: f.timestamp, pos: Coord::new(pos.x, pos.y) });
                }
            }
        }
        let mut teams = [String::from("Blue Team"), String::from("Red Team")];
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
        };
        // `gameDuration` is seconds since patch 11.20 and milliseconds before it; whole seconds
        // also truncate the end, so Riot's final frame (stamped at game end) wins. Event times are
        // not trusted for this: one corrupt timestamp would stretch the game to 49 days.
        let declared = b.match_.as_ref().map(|m| m.info.game_duration).unwrap_or(0);
        let declared_ms = if declared > 100_000 { declared } else { declared.saturating_mul(1000) };
        let last_frame = info.frames.iter().map(|f| f.timestamp).max().unwrap_or(0);
        m.duration = declared_ms.max(last_frame);
        m.finalize().map_err(AdapterError)?;

        let side_of = |p: Option<u8>| p.map(|p| if p < 5 { Side::Blue } else { Side::Red });
        let mut events = Vec::new();
        for f in &info.frames {
            for e in &f.events {
                let pos = e.position.map(|p| Coord::new(p.x, p.y));
                match normalize_event_name(&e.kind).as_str() {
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
                        events.push(GameEvent { t: e.timestamp, participant: p, side: side_of(p), pos, kind: EventKind::ChampionKill { victim } });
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

    #[test]
    fn garbage_reports_every_adapter() {
        let err = parse_any("{\"hello\":1}").unwrap_err();
        assert!(err.0.contains("grid-like") && err.0.contains("riot-match-v5"), "{err}");
    }
}
