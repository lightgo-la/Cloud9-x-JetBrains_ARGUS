//! Patch-dependent objective timers. Edit here when the game changes;
//! both the analysis engine and the sample generator read these.

use crate::model::{EventKind, MatchTimeline, Millis, Monster};

pub const DRAGON_FIRST_SPAWN: Millis = 300_000;
pub const DRAGON_RESPAWN: Millis = 300_000;
pub const GRUBS_SPAWN: Millis = 360_000;
pub const HERALD_SPAWN: Millis = 900_000;
pub const BARON_FIRST_SPAWN: Millis = 1_200_000;
pub const BARON_RESPAWN: Millis = 360_000;

/// Spawn times of every objective that spawned before the game ended,
/// derived from the kill events (respawn = kill + timer).
pub fn objective_spawns(m: &MatchTimeline) -> Vec<(Monster, Millis)> {
    let kills = |monster: Monster| -> Vec<Millis> {
        m.events
            .iter()
            .filter_map(|e| match e.kind {
                EventKind::MonsterKilled { monster: k } if k == monster => Some(e.t),
                _ => None,
            })
            .collect()
    };
    let mut out = Vec::new();
    let mut chain = |monster: Monster, first: Millis, respawn: Option<Millis>| {
        let ks = kills(monster);
        let mut spawn = first;
        while spawn < m.duration {
            out.push((monster, spawn));
            let Some(respawn) = respawn else { break };
            // Saturating and strictly increasing: a corrupt kill time near u32::MAX must not wrap
            // around into an endless loop (found by QC fuzzing of Riot timestamps).
            match ks.iter().find(|&&k| k >= spawn) {
                Some(&k) if k.saturating_add(respawn) > spawn => spawn = k.saturating_add(respawn),
                _ => break,
            }
        }
    };
    chain(Monster::Dragon, DRAGON_FIRST_SPAWN, Some(DRAGON_RESPAWN));
    chain(Monster::Grubs, GRUBS_SPAWN, None);
    chain(Monster::Herald, HERALD_SPAWN, None);
    chain(Monster::Baron, BARON_FIRST_SPAWN, Some(BARON_RESPAWN));
    out.sort_by_key(|&(_, t)| t);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geo::Side;
    use crate::model::*;

    fn timeline(kills: &[(Monster, Millis)], duration: Millis) -> MatchTimeline {
        let participants = Side::BOTH
            .iter()
            .flat_map(|&side| Role::ALL.iter().map(move |&role| Participant { id: participant_id(side, role), side, role, champion: "Ahri".into(), player: "p".into() }))
            .collect();
        let events = kills.iter().map(|&(monster, t)| GameEvent { t, participant: None, side: Some(Side::Blue), pos: None, kind: EventKind::MonsterKilled { monster } }).collect();
        let mut m = MatchTimeline { match_id: "r".into(), source: "t".into(), teams: ["A".into(), "B".into()], participants, tracks: vec![], events, duration };
        m.finalize().unwrap();
        m
    }

    #[test]
    fn respawns_follow_kills() {
        let m = timeline(&[(Monster::Dragon, 400_000), (Monster::Dragon, 760_000), (Monster::Baron, 1_300_000)], 1_800_000);
        let dragons: Vec<Millis> = objective_spawns(&m).into_iter().filter(|s| s.0 == Monster::Dragon).map(|s| s.1).collect();
        assert_eq!(dragons, vec![300_000, 700_000, 1_060_000]);
        let barons: Vec<Millis> = objective_spawns(&m).into_iter().filter(|s| s.0 == Monster::Baron).map(|s| s.1).collect();
        assert_eq!(barons, vec![1_200_000, 1_660_000]);
    }

    #[test]
    fn corrupt_kill_time_terminates() {
        // A kill stamped near u32::MAX must neither overflow nor wrap into an endless loop.
        let m = timeline(&[(Monster::Dragon, u32::MAX - 10), (Monster::Baron, u32::MAX)], u32::MAX);
        let spawns = objective_spawns(&m);
        assert!(spawns.len() < 10, "{spawns:?}");
    }
}
