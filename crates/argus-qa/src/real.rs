//! Real games against Riot's own figures. Synthetic QA proves that planted patterns are recovered; this
//! proves that real files are read correctly and that the patch-dependent timers are the game's.
//!
//! What it cannot prove: pathing, ganks, invades and formations have no official figures to compare with.

use crate::tally::Book;
use argus_domain::adapter::parse_any;
use argus_domain::rules::objective_spawns;
use argus_domain::{EventKind, Half, Lane, MatchTimeline, Millis, Monster, Role, Side, zone};
use draft_core::ChampionDb;
use macro_core::{TeamGame, jungle};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::Path;

/// A timer is suspicious if nobody ever kills the objective within this time after its first spawn.
/// (The old 6:00 for the void grubs was 2:04 off; Baron is rarely taken at once, 0:37-1:00 in 34 games.)
const PROMPT_KILL_MS: Millis = 90_000;
const MIN_GAMES_FOR_TIMERS: usize = 10;

fn clock(ms: i64) -> String {
    format!("{}{}:{:02}", if ms < 0 { "-" } else { "" }, ms.abs() / 60_000, ms.abs() / 1000 % 60)
}

fn kills(m: &MatchTimeline, monster: Monster) -> impl Iterator<Item = (Millis, Option<Side>)> + '_ {
    m.events.iter().filter(move |e| matches!(e.kind, EventKind::MonsterKilled { monster: k } if k == monster)).map(|e| (e.t, e.side))
}

/// Most frequent lane of a player between 4:00 and 9:00.
fn laning(m: &MatchTimeline, pid: u8) -> Option<Lane> {
    let mut n = [0usize; 3];
    for s in m.tracks[pid as usize].iter().filter(|s| (240_000..=540_000).contains(&s.t)) {
        // Off-lane samples count for the nearest lane corridor.
        let lane = zone(s.pos).lane().unwrap_or(match s.pos.y - s.pos.x {
            d if d > 5_500.0 => Lane::Top,
            d if d < -5_500.0 => Lane::Bot,
            _ => Lane::Mid,
        });
        n[lane.index()] += 1;
    }
    let best = [Lane::Top, Lane::Mid, Lane::Bot].into_iter().max_by_key(|l| n[l.index()])?;
    (n[best.index()] > 0).then_some(best)
}

pub fn run(dir: &Path) -> Result<bool, String> {
    let mut files: Vec<_> = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?.filter_map(|e| Some(e.ok()?.path())).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
    files.sort();
    if files.is_empty() {
        return Err(format!("no .json files in {} — run `node tests/real/fetch.mjs` first", dir.display()));
    }
    let db = ChampionDb::builtin();
    let (mut book, mut info) = (Book::default(), Book::default());
    let mut unknown: BTreeSet<String> = BTreeSet::new();
    let mut first_delay: [Vec<i64>; 4] = Default::default();
    let (mut official_wards, mut our_wards) = (0i64, 0i64);

    for f in &files {
        let name = f.file_stem().unwrap_or_default().to_string_lossy().to_string();
        let raw = std::fs::read_to_string(f).map_err(|e| e.to_string())?;
        let parsed = parse_any(&raw);
        book.check("file: accepted", parsed.is_ok(), || format!("{name}: {}", parsed.as_ref().err().map(|e| e.to_string()).unwrap_or_default()));
        let Ok(m) = parsed else { continue };
        let doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let dto = if doc["match"]["info"].is_object() { &doc["match"]["info"] } else { &doc["match"] };

        let secs = dto["gameDuration"].as_i64().unwrap_or(0);
        book.check("file: game length equals gameDuration", (m.duration as i64 / 1000 - secs).abs() <= 1, || format!("{name}: {} s vs {secs} s", m.duration / 1000));
        for p in &m.participants {
            let known = db.lookup(&p.champion).is_some();
            book.check("draft: champion is in the attribute table", known, || p.champion.clone());
            if !known {
                unknown.insert(p.champion.clone());
            }
        }
        // Roles: laners must be found in their lane.
        for side in Side::BOTH {
            for (role, lane) in [(Role::Top, Lane::Top), (Role::Mid, Lane::Mid), (Role::Bot, Lane::Bot)] {
                let p = m.participant(side, role);
                let seen = laning(&m, p.id);
                info.check("roles: laner mostly in the lane of the role, 4:00-9:00", seen == Some(lane), || format!("{name} {} ({role:?}) mostly {seen:?}", p.player));
            }
        }
        // Wards per player and objective kills per team, as counted by Riot.
        for p in dto["participants"].as_array().into_iter().flatten() {
            let Some(want) = p["wardsPlaced"].as_i64() else { continue };
            let champ = p["championName"].as_str().unwrap_or("");
            let side = if p["teamId"] == 200 { Side::Red } else { Side::Blue };
            let Some(us) = m.members(side).iter().find(|x| x.champion == champ) else { continue };
            let got = m.events.iter().filter(|e| e.participant == Some(us.id) && matches!(e.kind, EventKind::WardPlaced { .. })).count() as i64;
            official_wards += want;
            our_wards += got;
            info.check("wards: each player within 1 of Riot's wardsPlaced", (want - got).abs() <= 1, || format!("{name} {champ}: {got} vs {want}"));
        }
        for t in dto["teams"].as_array().into_iter().flatten() {
            let side = if t["teamId"] == 200 { Side::Red } else { Side::Blue };
            for (monster, key) in [(Monster::Dragon, "dragon"), (Monster::Grubs, "horde"), (Monster::Herald, "riftHerald"), (Monster::Baron, "baron")] {
                let Some(want) = t["objectives"][key]["kills"].as_u64() else { continue };
                let got = kills(&m, monster).filter(|k| k.1 == Some(side)).count() as u64;
                book.check("objectives: kills per team equal Riot's", want == got, || format!("{name} {side:?} {key}: {got} vs {want}"));
            }
        }
        // Timers: an objective cannot die before it spawns.
        let spawns = objective_spawns(&m);
        for (i, monster) in Monster::ALL.into_iter().enumerate() {
            let at: Vec<Millis> = spawns.iter().filter(|s| s.0 == monster).map(|s| s.1).collect();
            let ks: Vec<Millis> = kills(&m, monster).map(|k| k.0).collect();
            let per_spawn = if monster == Monster::Grubs { 3 } else { 1 };
            for (k, &t) in ks.iter().enumerate() {
                let spawn = at.get(k / per_spawn).copied();
                book.check("timers: nothing dies before its computed spawn", spawn.is_some_and(|s| s <= t), || format!("{name} {monster:?} #{} at {} (spawn {})", k + 1, clock(t as i64), spawn.map(|s| clock(s as i64)).unwrap_or("none".into())));
            }
            if let (Some(&s), Some(&k)) = (at.first(), ks.first()) {
                first_delay[i].push(k as i64 - s as i64);
            }
        }
        // Start side: seen at the first frame after the camps spawn, consistent with the next one.
        for side in Side::BOTH {
            let g = jungle::analyze_game(TeamGame { m: &m, side });
            info.check("jungle: start camp recognised", g.start_half.is_some(), || format!("{name} {side:?}"));
            let jg = m.participant(side, Role::Jungle).id as usize;
            let next = m.tracks[jg].iter().find(|s| s.t >= m.timers().camps + 60_000);
            if let (Some(half), Some(next)) = (g.start_half, next) {
                // Three camps are gone by 2:00, so the jungler has left the half where the clear began.
                let toward_top = next.pos.y - next.pos.x;
                let left = if half == Half::Top { toward_top < 3_000.0 } else { toward_top > -3_000.0 };
                info.check("jungle: a minute later the jungler has left the start side (a full clear)", left, || format!("{name} {side:?} start {half:?} at 2:00 ({:.0}, {:.0})", next.pos.x, next.pos.y));
            }
        }
    }
    if files.len() >= MIN_GAMES_FOR_TIMERS {
        for (i, monster) in Monster::ALL.into_iter().enumerate() {
            let Some(&fastest) = first_delay[i].iter().min() else { continue };
            book.check("timers: someone kills it within 90 s of the first spawn", (0..=PROMPT_KILL_MS as i64).contains(&fastest), || format!("{monster:?}: fastest kill {} after the computed spawn — has the timer changed?", clock(fastest)));
            println!("{monster:?}: first kill {} after the computed spawn at the earliest ({} games)", clock(fastest), first_delay[i].len());
        }
    }
    // Riot's own counter is off by a few for single players (95 events, 92 counted), not in total.
    book.check("wards: total within 1 % of Riot's wardsPlaced", (our_wards - official_wards).abs() * 100 <= official_wards, || format!("{our_wards} vs {official_wards}"));
    println!("Wards: {our_wards} read, {official_wards} according to Riot");
    book.print(&format!("Real games vs Riot's figures ({} files)", files.len()));
    info.print("Plausibility (informational)");
    if !unknown.is_empty() {
        println!("\nMissing in draft-core/data/champions.csv: {unknown:?}");
    }
    Ok(book.failures() == 0)
}
