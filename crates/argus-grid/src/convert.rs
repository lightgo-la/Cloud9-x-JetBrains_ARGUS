//! A GRID game as the compact file the browser loads.

use crate::feed::{Game, What};
use argus_domain::adapter::{GridDoc, GridEvent, GridPlayer, GridTeam};
use argus_domain::{Coord, DraftMove, MatchInfo, Monster, Role, Side};
use std::collections::BTreeMap;

pub fn side_name(side: Side) -> String {
    if side == Side::Blue { "blue" } else { "red" }.into()
}

/// GRID's monster ids. Scuttlers, and Atakhan (2025 only), have no place in the analyses.
pub fn monster(id: &str) -> Option<Monster> {
    let id = id.to_ascii_lowercase();
    if id.ends_with("drake") || id == "elderdragon" {
        Some(Monster::Dragon)
    } else if id.starts_with("voidgrub") {
        Some(Monster::Grubs)
    } else if id == "riftherald" {
        Some(Monster::Herald)
    } else if id == "baron" {
        Some(Monster::Baron)
    } else {
        None
    }
}

/// `roles` in the order of `game.players`; `names`: how the two teams (blue, red) are called in ARGUS.
pub fn to_doc(game: &Game, roles: &[Role], names: [&str; 2], event: &str) -> GridDoc {
    let xy = |c: Coord| (Some(c.x.round()), Some(c.y.round()));
    let mut events = Vec::with_capacity(game.events.len() + game.duration as usize);
    // One snapshot per second in which somebody's position is known.
    let mut snaps: BTreeMap<u32, Vec<(String, f32, f32)>> = BTreeMap::new();
    for (i, p) in game.players.iter().enumerate() {
        for (t, c) in &p.track {
            snaps.entry(*t).or_default().push((short_id(i), c.x.round(), c.y.round()));
        }
    }
    for (t, positions) in snaps {
        events.push(GridEvent { kind: "positions-snapshot".into(), occurred_at_ms: t * 1000, positions: Some(positions), ..Default::default() });
    }
    let pid = |id: &str| game.players.iter().position(|p| p.id == id).map(short_id);
    for (t, what) in &game.events {
        let at = GridEvent { occurred_at_ms: t * 1000, ..Default::default() };
        match what {
            What::Kill { killer, victim, assists, pos } => {
                let (x, y) = pos.map(xy).unwrap_or_default();
                events.push(GridEvent { kind: "champion-kill".into(), player_id: killer.as_deref().and_then(pid), victim_id: pid(victim), assist_ids: assists.iter().filter_map(|a| pid(a)).collect(), x, y, ..at });
            }
            What::Npc { id, killer, team, .. } => {
                let Some(m) = monster(id) else { continue };
                events.push(GridEvent { kind: "monster-killed".into(), player_id: killer.as_deref().and_then(pid), team_side: team.map(side_name), monster: Some(m.as_str().into()), x: Some(m.pit().x), y: Some(m.pit().y), ..at });
            }
            What::ControlWard { player, pos } => {
                let (x, y) = xy(*pos);
                events.push(GridEvent { kind: "ward-placed".into(), player_id: pid(player), ward_type: Some("control".into()), x, y, ..at });
            }
            // Only the level that marks the first camp; the rest would double the number of events.
            What::LevelUp { player, level: 2, pos: Some(pos) } => {
                let (x, y) = xy(*pos);
                events.push(GridEvent { kind: "level-up".into(), player_id: pid(player), level: Some(2), x, y, ..at });
            }
            What::LevelUp { .. } => {}
        }
    }
    events.sort_by_key(|e| e.occurred_at_ms);
    GridDoc {
        format: "grid-like/v1".into(),
        series_id: game.series_id.clone(),
        game_id: match_id(game),
        teams: Side::BOTH.iter().map(|&s| GridTeam { side: side_name(s), name: names[s.index()].to_string() }).collect(),
        players: game.players.iter().zip(roles).enumerate().map(|(i, (p, r))| GridPlayer { id: short_id(i), name: p.name.clone(), side: side_name(p.side), role: r.as_str().into(), champion: p.champion.clone() }).collect(),
        duration_ms: game.duration * 1000,
        info: MatchInfo {
            patch: game.patch.clone(),
            date: game.started_at.clone(),
            event: event.to_string(),
            winner: game.winner,
            draft: game.draft.iter().map(|d| DraftMove { side: d.side, ban: d.ban, champion: d.champion.clone() }).collect(),
            control_wards_only: true,
        },
        events,
    }
}

/// `GRID-3000378-G2`: readable, and unique across the data.
pub fn match_id(game: &Game) -> String {
    format!("GRID-{}-G{}", game.series_id, game.number)
}

fn short_id(i: usize) -> String {
    i.to_string()
}
