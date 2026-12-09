//! Patch-dependent timers. Edit here when the game changes: the analysis engine and the sample
//! generator derive their windows from these.
//!
//! Measured on 1,738 professional games of the GRID hackathon data (patches 15.1-16.17): within a period
//! every game agrees to the second. Riot's tournament files confirm 2026 (`argus-qa real`).

use crate::geo::Side;
use crate::model::{EventKind, MatchTimeline, Millis, Monster};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Timers {
    /// Buffs and the other camps.
    pub camps: Millis,
    pub dragon: Millis,
    pub dragon_respawn: Millis,
    /// Once a team has the soul, the next dragon is the Elder, on its own timer.
    pub elder_respawn: Millis,
    pub grubs: Millis,
    /// A second wave comes `grubs_respawn` after the last grub of the first died.
    pub grub_waves: u8,
    pub grubs_respawn: Millis,
    pub herald: Millis,
    pub baron: Millis,
    pub baron_respawn: Millis,
}

/// Patches 15.1-15.8 (shown to players as 25.S1.1-25.08).
pub const EARLY_2025: Timers = Timers {
    camps: 90_000,
    dragon: 300_000,
    dragon_respawn: 300_000,
    elder_respawn: 360_000,
    grubs: 360_000,
    grub_waves: 2,
    grubs_respawn: 240_000,
    herald: 960_000,
    baron: 1_500_000,
    baron_respawn: 360_000,
};
/// Patches 15.9-15.24: one later grub wave, earlier Herald.
pub const LATE_2025: Timers = Timers { grubs: 480_000, grub_waves: 1, herald: 900_000, ..EARLY_2025 };
/// Season 2026 (16.x): the game starts 35 s faster, Baron is back at 20:00.
pub const SEASON_2026: Timers = Timers { camps: 55_000, baron: 1_200_000, ..LATE_2025 };
pub const CURRENT: Timers = SEASON_2026;

/// The season of a patch: "16.17" and its public name "26.17" are 2026. `None` for what is not a patch.
pub fn season(patch: &str) -> Option<u32> {
    let major: u32 = patch.split('.').next()?.trim().parse().ok()?;
    Some(2010 + if major > 20 { major - 10 } else { major })
}

impl Timers {
    /// `"16.17"`, `"16.17.810.4348"` (Riot's version) and `"26.17"` (the public name) are the same patch.
    /// Unknown patches get the current timers, older ones the oldest known.
    pub fn for_patch(patch: &str) -> &'static Timers {
        let mut n = patch.split('.').map(|x| x.parse::<u32>().ok());
        let (Some(Some(major)), minor) = (n.next(), n.next().flatten().unwrap_or(0)) else { return &SEASON_2026 };
        match (if major > 20 { major - 10 } else { major }, minor) {
            (16.., _) => &SEASON_2026,
            (15, 9..) => &LATE_2025,
            _ => &EARLY_2025,
        }
    }
}

// The generator plays the current season.
pub const CAMP_FIRST_SPAWN: Millis = CURRENT.camps;
pub const DRAGON_FIRST_SPAWN: Millis = CURRENT.dragon;
pub const DRAGON_RESPAWN: Millis = CURRENT.dragon_respawn;
pub const ELDER_RESPAWN: Millis = CURRENT.elder_respawn;
pub const DRAGONS_FOR_SOUL: usize = 4;
pub const GRUBS_SPAWN: Millis = CURRENT.grubs;
pub const HERALD_SPAWN: Millis = CURRENT.herald;
pub const BARON_FIRST_SPAWN: Millis = CURRENT.baron;
pub const BARON_RESPAWN: Millis = CURRENT.baron_respawn;
const GRUBS_PER_WAVE: usize = 3;

/// Time and killing side.
type Kill = (Millis, Option<Side>);

/// Respawn timer of the dragon pit after the given dragon kills (killing side, oldest first), under the timers of a patch.
pub fn dragon_respawn(timers: &Timers, killers: impl IntoIterator<Item = Option<Side>>) -> Millis {
    let mut taken = [0usize; 2];
    for side in killers.into_iter().flatten() {
        taken[side.index()] += 1;
    }
    if taken.iter().any(|&n| n >= DRAGONS_FOR_SOUL) { timers.elder_respawn } else { timers.dragon_respawn }
}

/// Spawn times of every objective that spawned before the game ended,
/// derived from the kill events (respawn = kill + timer) and the timers of the game's patch.
pub fn objective_spawns(m: &MatchTimeline) -> Vec<(Monster, Millis)> {
    let timers = m.timers();
    let mut out = Vec::new();
    // `kills_per_spawn`: how many kills empty the pit. `respawn`: timer after the kills so far.
    let mut chain = |monster: Monster, first: Millis, waves: usize, kills_per_spawn: usize, respawn: &dyn Fn(&[Kill]) -> Millis| {
        let ks: Vec<Kill> = m
            .events
            .iter()
            .filter_map(|e| match e.kind {
                EventKind::MonsterKilled { monster: k } if k == monster => Some((e.t, e.side)),
                _ => None,
            })
            .collect();
        let mut spawn = first;
        for _ in 0..waves {
            if spawn >= m.duration {
                break;
            }
            out.push((monster, spawn));
            let Some(i) = ks.iter().position(|&(k, _)| k >= spawn).map(|i| i + kills_per_spawn - 1).filter(|&i| i < ks.len()) else { break };
            // Saturating and strictly increasing: a corrupt kill time near u32::MAX must not wrap
            // around into an endless loop (found by QC fuzzing of Riot timestamps).
            let next = ks[i].0.saturating_add(respawn(&ks[..=i]));
            if next <= spawn {
                break;
            }
            spawn = next;
        }
    };
    chain(Monster::Dragon, timers.dragon, usize::MAX, 1, &|ks| dragon_respawn(timers, ks.iter().map(|k| k.1)));
    chain(Monster::Grubs, timers.grubs, timers.grub_waves as usize, GRUBS_PER_WAVE, &|_| timers.grubs_respawn);
    chain(Monster::Herald, timers.herald, 1, 1, &|_| 0);
    chain(Monster::Baron, timers.baron, usize::MAX, 1, &|_| timers.baron_respawn);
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
        let mut m = MatchTimeline { match_id: "r".into(), source: "t".into(), teams: ["A".into(), "B".into()], participants, tracks: vec![], events, duration, info: Default::default() };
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
    fn the_elder_dragon_has_its_own_timer() {
        // Blue takes four in a row (the soul): the Elder comes 6:00 later, and again 6:00 after it dies.
        let t = [310_000, 620_000, 930_000, 1_240_000, 1_610_000];
        let m = timeline(&t.map(|t| (Monster::Dragon, t)), 2_100_000);
        let dragons: Vec<Millis> = objective_spawns(&m).into_iter().filter(|s| s.0 == Monster::Dragon).map(|s| s.1).collect();
        assert_eq!(dragons, vec![300_000, 610_000, 920_000, 1_230_000, 1_600_000, 1_970_000]);
        // Four dragons shared 2:2 are no soul.
        let split = [Side::Blue, Side::Red, Side::Blue, Side::Red].map(Some);
        assert_eq!(dragon_respawn(&CURRENT, split), DRAGON_RESPAWN);
        assert_eq!(["16.17", "26.1", "15.09", "25.9", "", "x.1"].map(season), [Some(2026), Some(2026), Some(2025), Some(2025), None, None]);
    }

    #[test]
    fn timers_follow_the_patch() {
        for (patch, want) in [("16.17", &SEASON_2026), ("16.17.810.4348", &SEASON_2026), ("26.1", &SEASON_2026), ("15.18", &LATE_2025), ("25.09", &LATE_2025), ("15.8", &EARLY_2025), ("14.3", &EARLY_2025), ("", &SEASON_2026), ("?", &SEASON_2026)] {
            assert_eq!(Timers::for_patch(patch), want, "{patch}");
        }
        // Early 2025: grubs at 6:00 and once more, 4:00 after the third died; Baron at 25:00.
        let mut m = timeline(&[(Monster::Grubs, 374_000), (Monster::Grubs, 383_000), (Monster::Grubs, 388_000), (Monster::Grubs, 657_000)], 1_600_000);
        m.info.patch = "15.1".into();
        let at = |m: &MatchTimeline, x: Monster| objective_spawns(m).into_iter().filter(|s| s.0 == x).map(|s| s.1).collect::<Vec<_>>();
        assert_eq!((at(&m, Monster::Grubs), at(&m, Monster::Baron)), (vec![360_000, 628_000], vec![1_500_000]));
        m.info.patch = "16.17".into();
        assert_eq!((at(&m, Monster::Grubs), at(&m, Monster::Baron)), (vec![480_000], vec![1_200_000]));
    }

    #[test]
    fn corrupt_kill_time_terminates() {
        // A kill stamped near u32::MAX must neither overflow nor wrap into an endless loop.
        // Files that long are refused when read (`MAX_GAME_MS`); the timers must cope all the same.
        let mut m = timeline(&[(Monster::Dragon, u32::MAX - 10), (Monster::Baron, u32::MAX)], 1_800_000);
        m.duration = u32::MAX;
        let spawns = objective_spawns(&m);
        assert!(spawns.len() < 10, "{spawns:?}");
    }
}
