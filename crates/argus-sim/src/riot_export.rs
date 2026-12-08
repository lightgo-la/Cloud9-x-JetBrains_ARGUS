//! Converts a simulated GRID-style game into a Riot Match-V5 bundle
//! (`{match, timeline, teamNames}`), reproducing the source's real limits:
//! one position per frame and `WARD_PLACED` without coordinates.

use argus_domain::adapter::GridDoc;
use argus_domain::{Role, Side};
use serde_json::{Value, json};

fn riot_position(role: Role) -> &'static str {
    match role {
        Role::Top => "TOP",
        Role::Jungle => "JUNGLE",
        Role::Mid => "MIDDLE",
        Role::Bot => "BOTTOM",
        Role::Support => "UTILITY",
    }
}

fn riot_monster(m: &str) -> &'static str {
    match m {
        "dragon" => "DRAGON",
        "grubs" => "HORDE",
        "herald" => "RIFTHERALD",
        _ => "BARON_NASHOR",
    }
}

pub fn to_riot_bundle(doc: &GridDoc, frame_ms: u32) -> Value {
    let rid = |id: &str| -> Option<(u8, Side, Role)> {
        let p = doc.players.iter().find(|p| p.id == id)?;
        let side = Side::parse(&p.side)?;
        let role = Role::parse(&p.role)?;
        Some(((side.index() * 5 + role.index() + 1) as u8, side, role))
    };
    // Regular frames plus Riot's final frame stamped at the exact end of the game.
    let regular = (doc.duration_ms / frame_ms + 1) as usize;
    let n_frames = regular + !doc.duration_ms.is_multiple_of(frame_ms) as usize;
    let frame_ts = |f: usize| if f < regular { f as u32 * frame_ms } else { doc.duration_ms };
    let mut positions: Vec<Value> = vec![json!({}); n_frames];
    let mut frame_events: Vec<Vec<Value>> = vec![Vec::new(); n_frames];
    let frame_of = |t: u32| (t.div_ceil(frame_ms) as usize).min(n_frames - 1);
    let mut last_snapshot = serde_json::Map::new();

    for e in &doc.events {
        let t = e.occurred_at_ms;
        match e.kind.as_str() {
            "positions-snapshot" => {
                let mut pf = serde_json::Map::new();
                for (id, x, y) in e.positions.iter().flatten() {
                    if let Some((r, _, _)) = rid(id) {
                        pf.insert(r.to_string(), json!({"participantId": r, "position": {"x": *x as i32, "y": *y as i32}}));
                    }
                }
                if t % frame_ms == 0 && ((t / frame_ms) as usize) < regular {
                    positions[(t / frame_ms) as usize] = Value::Object(pf.clone());
                }
                last_snapshot = pf;
            }
            "ward-placed" => {
                let Some((r, _, _)) = e.player_id.as_deref().and_then(rid) else { continue };
                let wt = if e.ward_type.as_deref() == Some("control") { "CONTROL_WARD" } else { "YELLOW_TRINKET" };
                frame_events[frame_of(t)].push(json!({"type": "WARD_PLACED", "timestamp": t, "creatorId": r, "wardType": wt}));
            }
            "monster-killed" => {
                let killer = e.player_id.as_deref().and_then(rid);
                let team = match e.team_side.as_deref() {
                    Some("red") => 200,
                    _ => 100,
                };
                frame_events[frame_of(t)].push(json!({
                    "type": "ELITE_MONSTER_KILL", "timestamp": t,
                    "killerId": killer.map(|k| k.0).unwrap_or(0), "killerTeamId": team,
                    "monsterType": riot_monster(e.monster.as_deref().unwrap_or("")),
                    "position": {"x": e.x.unwrap_or(0.0) as i32, "y": e.y.unwrap_or(0.0) as i32}
                }));
            }
            "champion-kill" => {
                let killer = e.player_id.as_deref().and_then(rid).map(|k| k.0).unwrap_or(0);
                let Some((victim, _, _)) = e.victim_id.as_deref().and_then(rid) else { continue };
                frame_events[frame_of(t)].push(json!({
                    "type": "CHAMPION_KILL", "timestamp": t, "killerId": killer, "victimId": victim,
                    "position": {"x": e.x.unwrap_or(0.0) as i32, "y": e.y.unwrap_or(0.0) as i32}
                }));
            }
            _ => {}
        }
    }

    if n_frames > regular {
        positions[n_frames - 1] = Value::Object(last_snapshot);
    }
    let frames: Vec<Value> = (0..n_frames)
        .map(|f| {
            json!({
                "timestamp": frame_ts(f),
                "participantFrames": positions[f],
                "events": frame_events[f],
            })
        })
        .collect();

    let participants: Vec<Value> = doc
        .players
        .iter()
        .filter_map(|p| {
            let (r, side, role) = rid(&p.id)?;
            Some(json!({
                "participantId": r,
                "teamId": if side == Side::Blue { 100 } else { 200 },
                "championName": p.champion.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>(),
                "teamPosition": riot_position(role),
                "riotIdGameName": p.name,
            }))
        })
        .collect();
    let name = |side: &str| doc.teams.iter().find(|t| t.side == side).map(|t| t.name.clone()).unwrap_or_default();
    json!({
        "teamNames": {"100": name("blue"), "200": name("red")},
        "match": {"metadata": {"matchId": format!("{}-RIOT", doc.game_id)},
                  "info": {"mapId": 11, "gameDuration": doc.duration_ms / 1000, "participants": participants}},
        "timeline": {"metadata": {"matchId": format!("{}-RIOT", doc.game_id)},
                     "info": {"frameInterval": frame_ms, "frames": frames}},
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{sample_teams, simulate};
    use argus_domain::adapter::{grid_to_timeline, parse_any};
    use argus_domain::{EventKind, Monster};

    #[test]
    fn riot_bundle_round_trips_through_the_riot_adapter() {
        let teams = sample_teams();
        let g = simulate("g1", "s", &teams[1], &teams[2], 11);
        let raw = serde_json::to_string(&to_riot_bundle(&g.doc, 60_000)).unwrap();
        let riot = parse_any(&raw).unwrap();
        let grid = grid_to_timeline(&g.doc).unwrap();
        assert_eq!(riot.source, "riot-match-v5");
        assert_eq!(riot.teams, grid.teams);
        assert_eq!(riot.sample_interval_ms(), 60_000);
        assert_eq!(riot.duration, grid.duration, "final frame keeps the exact game length");
        for (a, b) in riot.participants.iter().zip(&grid.participants) {
            assert_eq!((a.side, a.role), (b.side, b.role));
        }
        let kills = |m: &argus_domain::MatchTimeline| {
            m.events.iter().filter(|e| matches!(e.kind, EventKind::MonsterKilled { monster: Monster::Dragon })).map(|e| e.t).collect::<Vec<_>>()
        };
        assert_eq!(kills(&riot), kills(&grid));
        let wards = riot.events.iter().filter(|e| matches!(e.kind, EventKind::WardPlaced { pos_estimated: true, .. })).count();
        let grid_wards = grid.events.iter().filter(|e| matches!(e.kind, EventKind::WardPlaced { .. })).count();
        assert_eq!(wards, grid_wards);
        assert!(wards > 20);
    }
}
