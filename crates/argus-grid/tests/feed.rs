//! The feed reader on made-up series in GRID's format: simulated games written the way GRID writes them. No real
//! data is needed (or allowed) here.

use argus_domain::adapter::{GridDoc, grid_to_timeline};
use argus_domain::{DraftMove, EventKind, MatchTimeline, Role, Side};
use argus_grid::feed::{What, read_series};
use argus_grid::{convert, library, roles::Votes};
use std::fs;
use std::path::PathBuf;

#[path = "writer/mod.rs"]
mod writer;
use writer::*;

fn kills(m: &MatchTimeline) -> Vec<(u32, u8)> {
    m.events.iter().filter_map(|e| if let EventKind::ChampionKill { victim, .. } = e.kind { Some((e.t / 1000, victim)) } else { None }).collect()
}

#[test]
fn a_series_is_read_like_the_games_it_was_made_from() {
    let (sims, feed) = series();
    let games = read_series(feed.as_bytes()).unwrap();
    assert_eq!(games.iter().map(|g| (g.id.as_str(), g.number, g.winner)).collect::<Vec<_>>(), [("game-1", 1, Some(Side::Blue)), ("game-2", 2, Some(Side::Red))], "the rolled-back start is gone");
    let votes = Votes::count(&games);
    for (g, sim) in games.iter().zip(&sims) {
        let want = grid_to_timeline(&sim.doc).unwrap();
        let roles = votes.roles(g);
        let doc = convert::to_doc(g, &roles, ["Blue Team", "Red Team"], "Cup");
        // Through the file format.
        let doc: GridDoc = serde_json::from_str(&serde_json::to_string(&doc).unwrap()).unwrap();
        let got = grid_to_timeline(&doc).unwrap();
        for (a, b) in got.participants.iter().zip(&want.participants) {
            assert_eq!((a.side, a.role, &a.champion, &a.player), (b.side, b.role, &b.champion, &b.player), "roles are inferred from the lanes");
        }
        assert_eq!(got.teams, ["Blue Team".to_string(), "Red Team".to_string()]);
        assert_eq!(got.duration / 1000, want.duration / 1000);
        assert_eq!((got.info.patch.as_str(), got.info.event.as_str(), got.info.control_wards_only, got.info.winner), ("16.5", "Cup", true, g.winner));
        assert_eq!(got.info.draft.len(), 20);
        assert_eq!(got.info.draft[6], DraftMove { side: Side::Blue, ban: false, champion: "C6".into() });
        // The clock of a feed is that of the state, at most two seconds after the event.
        let (a, b) = (kills(&got), kills(&want));
        assert_eq!(a.len(), b.len());
        assert!(a.iter().zip(&b).all(|(x, y)| x.1 == y.1 && x.0 - y.0 <= 2), "{a:?}\n{b:?}");
        assert!(got.events.iter().any(|e| matches!(&e.kind, EventKind::ChampionKill { assists, .. } if assists.len() == 1)));
        let monsters = |m: &MatchTimeline| m.events.iter().filter(|e| matches!(e.kind, EventKind::MonsterKilled { .. })).count();
        assert_eq!(monsters(&got), monsters(&want));
        // A ward that disappears at the fountain was sold or swapped, not placed.
        let away = |e: &argus_domain::GameEvent| want.position_at(e.participant.unwrap(), e.t / 1000 * 1000).unwrap().dist(e.side.unwrap().fountain()) > 2_500.0;
        let control = |m: &MatchTimeline| m.events.iter().filter(|e| matches!(e.kind, EventKind::WardPlaced { ward: argus_domain::WardKind::Control, .. }) && away(e)).count();
        assert_eq!(control(&got), control(&want));
        assert!(got.events.iter().all(|e| !matches!(e.kind, EventKind::WardPlaced { ward: argus_domain::WardKind::Stealth, .. })));
        // Positions of the laning phase.
        let mid = argus_domain::participant_id(Side::Red, Role::Mid);
        for t in (60_000..300_000).step_by(7_000) {
            let d = got.position_at(mid, t).unwrap().dist(want.position_at(mid, t).unwrap());
            assert!(d < 900.0, "{t}: {d}");
        }
        assert!(g.gold_diff.len() as u32 >= g.duration / 60 && (g.gold_diff[20] > 0.0) == (g.winner == Some(Side::Blue)));
        // A player who died is followed again after the respawn (it comes without a state here), to the end of the game.
        for (pid, track) in got.tracks.iter().enumerate() {
            let last = track.last().map_or(0, |s| s.t);
            assert!(got.duration - last <= 120_000, "player {pid}: last position at {last} of {}", got.duration);
        }
    }
}

#[test]
fn a_rewound_clock_undoes_what_came_after() {
    let (_, feed) = series();
    let g = &read_series(feed.as_bytes()).unwrap()[0];
    assert_eq!(g.spawns.iter().filter(|s| s.1 == "cloudDrake").count(), 1, "the dragon before the rewind is forgotten: {:?}", g.spawns);
    assert!(g.players.iter().all(|p| p.track.windows(2).all(|w| w[0].0 < w[1].0)), "one position per second, in order");
    let levels = g.events.iter().filter(|e| matches!(&e.1, What::LevelUp { level: 2, .. })).count();
    assert_eq!(levels, 2);
}

#[test]
fn damaged_feeds_are_reported_not_guessed() {
    assert!(read_series(b"{not json}".as_slice()).unwrap_err().contains("line 1"));
    assert!(read_series(b"".as_slice()).unwrap().is_empty());
    // Nine players: no game ARGUS could analyse.
    let (_, feed) = series();
    let nine = feed.replace("\"p7\"", "\"p8\"");
    assert!(read_series(nine.as_bytes()).unwrap().is_empty());
    // A feed that joined the game late runs on a wrong clock.
    let late = feed.replace("\"currentSeconds\":293}", "\"currentSeconds\":93}");
    assert!(late != feed && read_series(late.as_bytes()).unwrap().is_empty());
}

#[test]
fn the_library_holds_valid_games_and_protects_itself() {
    let base: PathBuf = std::env::temp_dir().join(format!("argus-grid-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let data = base.join("data");
    fs::create_dir_all(data.join("lol")).unwrap();
    fs::create_dir_all(data.join("meta")).unwrap();
    fs::write(data.join("lol/a.jsonl"), series().1).unwrap();
    fs::write(data.join("lol/series.csv"), "series_id,event,stage,scheduled_start,teams,file\n77,\"Cup, Spring\",Final,2026-03-01T12:00:00Z,A vs B,lol/a.jsonl\n").unwrap();
    fs::write(data.join("meta/teams.csv"), "title,team_id,name\nval,team-0,Wrong Title\nlol,team-0,\"The \"\"Blues\"\"\"\nlol,team-1,Reds\n").unwrap();
    fs::write(data.join("meta/games.csv"), "title,game_id,finished,session_valid\nlol,game-1,True,True\nlol,game-2,True,False\n").unwrap();
    let corpus = library::read_corpus(&data).unwrap();
    assert_eq!((corpus.games.len(), corpus.skipped.len()), (1, 1), "invalid sessions do not count");
    let out = base.join("library");
    let index = library::write(&corpus, &out, "").unwrap();
    assert_eq!(index.games[0].teams, ["The \"Blues\"".to_string(), "Reds".to_string()]);
    assert_eq!((index.games[0].id.as_str(), index.games[0].event.as_str(), index.games[0].date.as_str()), ("GRID-77-G1", "Cup, Spring", "2026-03-01"));
    assert_eq!(fs::read_to_string(out.join(".gitignore")).unwrap(), "*\n");
    let doc = fs::read_to_string(out.join("games/GRID-77-G1.json")).unwrap();
    assert_eq!(argus_domain::adapter::parse_any(&doc).unwrap().match_id, "GRID-77-G1");
    let meta = draft_core::DraftMeta::parse(&fs::read_to_string(out.join("meta.json")).unwrap()).unwrap();
    assert_eq!((meta.games, meta.patch.as_str()), (1, "16.5"));
    assert!(library::write(&corpus, &out, "2027-01-01").unwrap().games.is_empty());
    // This project is a repository; a temporary folder is not (unless somebody keeps all of the disk in git).
    assert!(library::inside_repository(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))).is_some() || !std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.git").exists());
    let _ = fs::remove_dir_all(&base);
}
