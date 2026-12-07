//! The feed reader on made-up series in GRID's format: simulated games written the way GRID writes them. No real
//! data is needed (or allowed) here.

use argus_domain::adapter::{GridDoc, grid_to_timeline};
use argus_domain::{DraftMove, EventKind, MatchTimeline, Role, Side};
use argus_grid::feed::{What, read_series};
use argus_grid::{convert, library, roles::Votes};
use argus_sim::{SimGame, sample_teams, simulate};
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;

/// Player order as scrambled as in real feeds.
const ORDER: [usize; 10] = [3, 1, 2, 4, 0, 9, 8, 6, 5, 7];

fn team_id(side: usize) -> String {
    format!("team-{side}")
}

struct Feed {
    lines: Vec<String>,
    seq: u32,
}

impl Feed {
    fn push(&mut self, kind: &str, actor: Value, target: Value, game: Option<Value>, full: bool) {
        self.seq += 1;
        let state = game.map(|g| json!({"id": "77", "games": [g]}));
        self.lines.push(json!({"id": "e", "occurredAt": "2026-03-01T12:00:00Z", "seriesId": "77", "sequenceNumber": self.seq, "events": [{"id": "x", "type": kind, "actor": actor, "target": target, "seriesState": state, "includesFullState": full}]}).to_string());
    }
}

/// Writes a simulated game as GRID reports it. `n`: game number.
fn write_game(f: &mut Feed, g: &SimGame, n: u32, winner: usize) {
    let gid = format!("game-{n}");
    let m = grid_to_timeline(&g.doc).unwrap();
    let pid = |i: usize| format!("p{i}");
    let state = |t: u32, full: bool| {
        let teams: Vec<Value> = (0..2)
            .map(|s| {
                let players: Vec<Value> = ORDER
                    .iter()
                    .filter(|&&i| i / 5 == s)
                    .map(|&i| {
                        let pos = m.position_at(i as u8, t * 1000).unwrap();
                        // The support is poor.
                        let gold = if i % 5 == 4 { 5 } else { 8 } * t;
                        let mut p = json!({"id": pid(i), "name": m.participants[i].player, "position": {"x": pos.x.round(), "y": pos.y.round()}, "totalMoneyEarned": gold});
                        if full {
                            p["character"] = json!({"name": m.participants[i].champion});
                            p["inventory"] = json!({"items": [{"id": "item-cw", "name": "Control Ward"}]});
                        }
                        p
                    })
                    .collect();
                let mut team = json!({"id": team_id(s), "totalMoneyEarned": 40 * t + if s == winner { t } else { 0 }, "players": players});
                if full {
                    team["name"] = json!(m.teams[s]);
                    team["side"] = json!(["blue", "red"][s]);
                }
                team
            })
            .collect();
        let mut game = json!({"id": gid, "sequenceNumber": n, "clock": {"currentSeconds": t}, "teams": teams});
        if full {
            game["titleVersion"] = json!({"name": "16.5"});
            game["startedAt"] = json!(format!("2026-03-01T1{n}:00:00Z"));
            game["draftActions"] = (0..20).map(|k| json!({"sequenceNumber": k + 1, "type": if draft_core::PRO_ORDER[k].1 == draft_core::Action::Ban { "ban" } else { "pick" }, "drafter": {"id": team_id(draft_core::PRO_ORDER[k].0.index())}, "draftable": {"name": format!("C{k}")}})).collect();
        }
        game
    };
    let player = |i: usize, t: u32| {
        let pos = m.position_at(i as u8, t * 1000).unwrap();
        json!({"type": "player", "id": pid(i), "state": {"name": m.participants[i].player, "game": {"position": {"x": pos.x.round(), "y": pos.y.round()}}}})
    };
    f.push("series-started-game", json!({"type": "series", "id": "77"}), json!({"type": "game", "id": gid}), Some(state(0, true)), true);
    let mut events = m.events.iter().peekable();
    f.push("game-respawned-ATierNPC", json!({"id": gid}), json!({"id": "cloudDrake"}), Some(state(293, false)), false);
    // Rewind to the start: the dragon above is reported again in its place.
    f.push("game-set-gameClock", json!({"id": gid}), json!({"id": "clock"}), Some(state(0, false)), false);
    for t in (1..m.duration / 1000).step_by(2) {
        while let Some(e) = events.next_if(|e| e.t / 1000 <= t) {
            let s = e.t / 1000;
            match &e.kind {
                EventKind::ChampionKill { victim, .. } => {
                    let killer = e.participant.unwrap() as usize;
                    let helper = killer / 5 * 5 + (killer + 1) % 5;
                    let mut a = player(killer, s);
                    a["stateDelta"] = json!({"game": {"killAssistsReceivedFromPlayer": [{"playerId": pid(helper)}]}});
                    // The victim is already at the fountain in the simulation's next sample; the place comes with the event.
                    let mut v = player(*victim as usize, s);
                    v["state"]["game"]["position"] = json!({"x": e.pos.unwrap().x, "y": e.pos.unwrap().y});
                    f.push("player-killed-player", a, v, Some(state(t, false)), false);
                }
                EventKind::MonsterKilled { monster } => {
                    let id = match monster.as_str() {
                        "dragon" => "cloudDrake",
                        "grubs" => "voidGrub1",
                        "herald" => "riftHerald",
                        _ => "baron",
                    };
                    f.push("player-killed-ATierNPC", player(e.participant.unwrap() as usize, s), json!({"type": "ATierNPC", "id": id}), Some(state(t, false)), false);
                }
                EventKind::WardPlaced { ward: argus_domain::WardKind::Control, .. } => {
                    f.push("player-lost-item", player(e.participant.unwrap() as usize, s), json!({"type": "item", "id": "item-cw"}), Some(state(t, false)), false);
                }
                _ => {}
            }
        }
        if t == 293 {
            f.push("game-respawned-ATierNPC", json!({"id": gid}), json!({"id": "cloudDrake"}), Some(state(t, false)), false);
        }
        if t == 77 {
            for j in [1, 6] {
                let mut a = player(j, t);
                a["state"]["game"]["objectives"] = json!([{"id": "increaseLevel", "completionCount": 1}]);
                f.push("player-completed-increaseLevel", a, json!({"type": "increaseLevel", "id": "increaseLevel"}), Some(state(t, false)), false);
            }
        }
        for i in (0..10).filter(|&i| t > 2 && t % 60 == 1 && i == (t / 60) as usize % 10) {
            f.push("game-respawned-player", json!({"id": gid}), json!({"id": pid(i)}), None, false);
        }
        f.push("player-used-ability", player((t % 10) as usize, t), json!({"type": "ability", "id": "q"}), Some(state(t, false)), false);
    }
    let end = m.duration / 1000;
    f.push("team-won-game", json!({"type": "team", "id": team_id(winner)}), json!({"type": "game", "id": gid}), Some(state(end, false)), false);
}

fn series() -> (Vec<SimGame>, String) {
    let teams = sample_teams();
    let games = vec![simulate("a", "s", &teams[0], &teams[1], 5), simulate("b", "s", &teams[0], &teams[1], 6)];
    let mut f = Feed { lines: Vec::new(), seq: 0 };
    f.push("grid-started-feed", json!({"id": "grid"}), json!({"id": "feed"}), None, false);
    // A start that was taken back.
    write_game(&mut f, &games[1], 1, 0);
    let aborted = f.lines.len();
    f.lines.truncate(1 + (aborted - 1) / 10);
    f.push("series-!started-game", json!({"id": "77"}), json!({"id": "game-1"}), None, false);
    write_game(&mut f, &games[0], 1, 0);
    write_game(&mut f, &games[1], 2, 1);
    (games, f.lines.join("\n"))
}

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
