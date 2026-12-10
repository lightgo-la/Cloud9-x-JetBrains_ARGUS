//! Writes simulated games the way GRID writes real ones. Shared by the tests of the reader and by `argus-qa qc`.
#![allow(dead_code)]

use argus_domain::EventKind;
use argus_domain::adapter::grid_to_timeline;
use argus_sim::{SimGame, sample_teams, simulate};
use serde_json::{Value, json};

/// Player order as scrambled as in real feeds.
pub const ORDER: [usize; 10] = [3, 1, 2, 4, 0, 9, 8, 6, 5, 7];

pub fn team_id(side: usize) -> String {
    format!("team-{side}")
}

pub struct Feed {
    pub lines: Vec<String>,
    pub seq: u32,
}

impl Feed {
    pub fn push(&mut self, kind: &str, actor: Value, target: Value, game: Option<Value>, full: bool) {
        self.seq += 1;
        let state = game.map(|g| json!({"id": "77", "games": [g]}));
        self.lines.push(json!({"id": "e", "occurredAt": "2026-03-01T12:00:00Z", "seriesId": "77", "sequenceNumber": self.seq, "events": [{"id": "x", "type": kind, "actor": actor, "target": target, "seriesState": state, "includesFullState": full}]}).to_string());
    }
}

/// Writes a simulated game as GRID reports it. `n`: game number.
pub fn write_game(f: &mut Feed, g: &SimGame, n: u32, winner: usize) {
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
    let mut dead: Vec<(u32, usize)> = Vec::new(); // (respawn second, player)
    for t in (1..m.duration / 1000).step_by(2) {
        // As GRID reports it: the respawn of a killed player, with the state.
        for &(_, i) in dead.iter().filter(|d| d.0 <= t) {
            f.push("game-respawned-player", json!({"id": gid}), json!({"id": pid(i)}), Some(state(t, false)), false);
        }
        dead.retain(|d| d.0 > t);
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
                    dead.push((t + 16, *victim as usize));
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
        // Respawns without a state, too: they must not stop the reader.
        for i in (0..10).filter(|&i| t > 2 && t % 60 == 1 && i == (t / 60) as usize % 10) {
            f.push("game-respawned-player", json!({"id": gid}), json!({"id": pid(i)}), None, false);
        }
        f.push("player-used-ability", player((t % 10) as usize, t), json!({"type": "ability", "id": "q"}), Some(state(t, false)), false);
    }
    let end = m.duration / 1000;
    f.push("team-won-game", json!({"type": "team", "id": team_id(winner)}), json!({"type": "game", "id": gid}), Some(state(end, false)), false);
}

pub fn series() -> (Vec<SimGame>, String) {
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
