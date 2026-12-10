//! One GRID series feed (JSON Lines, one envelope per line) -> the games played in it.
//!
//! What the feed is like, as far as ARGUS cares:
//! * there is no position stream, but nearly every event carries a partial state with the positions of all
//!   ten players — a new position every 2-3 s in the median, with gaps of 10 s and more in quiet phases;
//! * the game clock has whole seconds; a second feed session, rolled-back games (`series-!started-game`)
//!   and clock rewinds occur;
//! * players have no roles (see `roles.rs`);
//! * wards are not reported. A control ward that leaves the inventory was placed where the player
//!   stands; trinket wards leave no trace.

use argus_domain::{Coord, Side};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::BufRead;

// ------------------------------------------------------------------ wire format (only what is used)

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    #[serde(default)]
    series_id: String,
    #[serde(default)]
    events: Vec<Event>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    #[serde(rename = "type")]
    kind: String,
    actor: Option<Object>,
    target: Option<Object>,
    series_state: Option<SeriesState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Object {
    #[serde(default)]
    id: String,
    state: Option<ObjectState>,
    state_delta: Option<ObjectState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectState {
    name: Option<String>,
    game: Option<ObjectGame>,
    completion_count: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectGame {
    position: Option<Xy>,
    objectives: Option<Vec<Objective>>,
    kill_assists_received_from_player: Option<Vec<Assist>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Objective {
    id: String,
    completion_count: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Assist {
    player_id: String,
}

#[derive(Deserialize, Clone, Copy)]
struct Xy {
    x: f32,
    y: f32,
}

#[derive(Deserialize)]
struct SeriesState {
    games: Option<Vec<GameState>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GameState {
    id: String,
    #[serde(default)]
    sequence_number: u32,
    title_version: Option<Named>,
    started_at: Option<String>,
    clock: Option<Clock>,
    teams: Option<Vec<TeamState>>,
    draft_actions: Option<Vec<DraftAction>>,
}

#[derive(Deserialize)]
struct Named {
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Clock {
    current_seconds: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamState {
    id: String,
    name: Option<String>,
    side: Option<String>,
    total_money_earned: Option<f64>,
    players: Option<Vec<PlayerState>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlayerState {
    id: String,
    name: Option<String>,
    character: Option<Named>,
    position: Option<Xy>,
    total_money_earned: Option<f64>,
    inventory: Option<Inventory>,
}

#[derive(Deserialize)]
struct Inventory {
    items: Option<Vec<Item>>,
}

#[derive(Deserialize)]
struct Item {
    id: String,
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftAction {
    #[serde(default)]
    sequence_number: u32,
    #[serde(rename = "type")]
    kind: String,
    drafter: Option<DraftParty>,
    draftable: Option<Named>,
}

#[derive(Deserialize)]
struct DraftParty {
    id: String,
}

// ------------------------------------------------------------------ result

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Player {
    pub id: String,
    pub name: String,
    pub side: Side,
    pub champion: String,
    /// `(second, position)`, at most one per second; the fountain while dead.
    pub track: Vec<(u32, Coord)>,
    /// Total gold earned after 10:00 (or at the end of a shorter game).
    pub gold10: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Team {
    pub id: String,
    pub name: String,
    pub side: Side,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum What {
    Kill { killer: Option<String>, victim: String, assists: Vec<String>, pos: Option<Coord> },
    /// A neutral objective or river scuttler, by GRID's id (`oceanDrake`, `voidGrub1`, ...).
    Npc { id: String, killer: Option<String>, team: Option<Side>, pos: Option<Coord> },
    ControlWard { player: String, pos: Coord },
    /// Reached `level`; for a jungler, level 2 marks the first camp.
    LevelUp { player: String, level: u8, pos: Option<Coord> },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DraftMove {
    pub side: Side,
    pub ban: bool,
    pub champion: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Game {
    pub series_id: String,
    pub id: String,
    pub number: u32,
    pub patch: String,
    pub started_at: String,
    /// Seconds on the game clock at the end.
    pub duration: u32,
    /// Blue, red.
    pub teams: [Team; 2],
    /// Five blue, five red, in feed order (which is no role order).
    pub players: Vec<Player>,
    pub events: Vec<(u32, What)>,
    /// When GRID reports an objective as (re)spawned; a few seconds before it can be attacked.
    pub spawns: Vec<(u32, String)>,
    pub draft: Vec<DraftMove>,
    pub winner: Option<Side>,
    /// Gold earned by blue minus red at every full minute.
    pub gold_diff: Vec<f32>,
}

#[derive(Default)]
struct PlayerAcc {
    name: String,
    champion: String,
    team: String,
    track: Vec<(u32, Coord)>,
    dead: bool,
    gold10: f64,
}

#[derive(Default)]
struct GameAcc {
    number: u32,
    patch: String,
    started_at: String,
    clock: u32,
    end: u32,
    team_names: BTreeMap<String, String>,
    sides: HashMap<String, Side>,
    order: Vec<String>,
    players: HashMap<String, PlayerAcc>,
    events: Vec<(u32, What)>,
    spawns: Vec<(u32, String)>,
    draft: BTreeMap<u32, (String, String, String)>,
    winner: Option<String>,
    gold: HashMap<String, f64>,
    gold_diff: BTreeMap<u32, f32>,
}

fn coord(p: Xy) -> Coord {
    Coord::new(p.x, p.y)
}

impl GameAcc {
    fn absorb(&mut self, g: &GameState, items: &mut HashMap<String, String>) {
        if let Some(v) = g.title_version.as_ref().and_then(|v| v.name.clone()) {
            self.patch = v;
        }
        if let Some(s) = &g.started_at {
            self.started_at = s.clone();
        }
        self.number = g.sequence_number;
        // A clock past any real game is damage; it would also overflow the times in milliseconds.
        if let Some(t) = g.clock.as_ref().and_then(|c| c.current_seconds).filter(|&t| t < (argus_domain::MAX_GAME_MS / 1000) as f64) {
            let t = t.max(0.0) as u32;
            if t + 2 < self.clock {
                self.rewind(t);
            }
            self.clock = t;
            self.end = self.end.max(t);
        }
        for team in g.teams.iter().flatten() {
            if let Some(n) = &team.name {
                self.team_names.insert(team.id.clone(), n.clone());
            }
            if let Some(s) = team.side.as_deref().and_then(Side::parse) {
                self.sides.insert(team.id.clone(), s);
            }
            if let Some(m) = team.total_money_earned {
                self.gold.insert(team.id.clone(), m);
            }
            for p in team.players.iter().flatten() {
                for it in p.inventory.iter().flat_map(|i| i.items.iter().flatten()) {
                    if let Some(n) = &it.name {
                        items.entry(it.id.clone()).or_insert_with(|| n.clone());
                    }
                }
                if !self.players.contains_key(&p.id) {
                    self.order.push(p.id.clone());
                }
                let acc = self.players.entry(p.id.clone()).or_default();
                acc.team = team.id.clone();
                if let Some(n) = &p.name {
                    acc.name = n.trim().to_string();
                }
                if let Some(c) = p.character.as_ref().and_then(|c| c.name.clone()) {
                    acc.champion = c;
                }
                if let (Some(m), true) = (p.total_money_earned, self.clock <= 600) {
                    acc.gold10 = m;
                }
                if let (Some(pos), false) = (p.position, acc.dead) {
                    push_position(&mut acc.track, self.clock, coord(pos));
                }
            }
        }
        if self.gold.len() == 2 && self.clock > 0 {
            // The first state in each minute closes it.
            let minute = self.clock / 60;
            let side_gold = |s: Side| self.gold.iter().find(|(id, _)| self.sides.get(*id) == Some(&s)).map(|(_, g)| *g as f32);
            if let (Some(b), Some(r)) = (side_gold(Side::Blue), side_gold(Side::Red)) {
                self.gold_diff.entry(minute).or_insert(b - r);
            }
        }
        for a in g.draft_actions.iter().flatten() {
            if let (Some(by), Some(what)) = (&a.drafter, a.draftable.as_ref().and_then(|d| d.name.clone())) {
                self.draft.insert(a.sequence_number, (by.id.clone(), a.kind.clone(), what));
            }
        }
    }

    /// The game was set back to second `t`: what happened after it did not happen.
    fn rewind(&mut self, t: u32) {
        self.events.retain(|e| e.0 <= t);
        self.spawns.retain(|e| e.0 <= t);
        self.gold_diff.retain(|&m, _| m * 60 <= t);
        for p in self.players.values_mut() {
            p.track.retain(|s| s.0 <= t);
            p.dead = false;
        }
        self.end = t;
    }

    fn side_of_player(&self, id: &str) -> Option<Side> {
        self.sides.get(&self.players.get(id)?.team).copied()
    }

    fn send_home(&mut self, id: &str, dead: bool) {
        let (t, side) = (self.clock, self.side_of_player(id));
        if let (Some(p), Some(side)) = (self.players.get_mut(id), side) {
            p.dead = dead;
            // One second later, so that the place of death keeps its own sample.
            push_position(&mut p.track, t + dead as u32, side.fountain());
        }
    }

    fn finish(self, series_id: &str, id: &str) -> Option<Game> {
        let team = |side: Side| {
            let tid = self.sides.iter().find(|(_, s)| **s == side)?.0;
            Some(Team { id: tid.clone(), name: self.team_names.get(tid)?.clone(), side })
        };
        let teams = [team(Side::Blue)?, team(Side::Red)?];
        let mut players = Vec::with_capacity(10);
        for side in Side::BOTH {
            for pid in &self.order {
                let p = &self.players[pid];
                // Substitutes are listed without a champion.
                if self.sides.get(&p.team) == Some(&side) && !p.champion.is_empty() && !p.track.is_empty() {
                    players.push(Player { id: pid.clone(), name: p.name.clone(), side, champion: p.champion.clone(), track: p.track.clone(), gold10: p.gold10 });
                }
            }
        }
        if players.len() != 10 || players.iter().filter(|p| p.side == Side::Blue).count() != 5 {
            return None;
        }
        // A feed that joined late runs on a wrong clock: the first dragon is reported at 4:53 in every season.
        if self.spawns.iter().find(|s| s.1.ends_with("Drake")).is_some_and(|s| s.0.abs_diff(293) > 30) {
            return None;
        }
        let draft = self
            .draft
            .into_values()
            .filter_map(|(by, kind, champion)| Some(DraftMove { side: *self.sides.get(&by)?, ban: kind == "ban", champion }))
            .collect();
        Some(Game {
            series_id: series_id.to_string(),
            id: id.to_string(),
            number: self.number,
            patch: self.patch,
            started_at: self.started_at,
            duration: self.end,
            teams,
            players,
            events: self.events,
            spawns: self.spawns,
            draft,
            winner: self.winner.and_then(|w| self.sides.get(&w).copied()),
            gold_diff: self.gold_diff.into_values().collect(),
        })
    }
}

/// Keeps the latest position of each second, in order.
fn push_position(track: &mut Vec<(u32, Coord)>, t: u32, pos: Coord) {
    match track.last_mut() {
        Some(last) if last.0 == t => last.1 = pos,
        Some(last) if last.0 > t => {}
        Some(last) if last.1 == pos => {}
        _ => track.push((t, pos)),
    }
}

/// Reads a decompressed feed. Games that never got going (remakes, missing players) are left out.
pub fn read_series(input: impl BufRead) -> Result<Vec<Game>, String> {
    let mut games: Vec<(String, GameAcc)> = Vec::new();
    let mut items: HashMap<String, String> = HashMap::new();
    let mut series_id = String::new();
    for (n, line) in input.lines().enumerate() {
        let line = line.map_err(|e| format!("line {}: {e}", n + 1))?;
        if line.trim().is_empty() {
            continue;
        }
        let env: Envelope = serde_json::from_str(&line).map_err(|e| format!("line {}: {e}", n + 1))?;
        if series_id.is_empty() {
            series_id = env.series_id;
        }
        for e in env.events {
            if e.kind == "series-!started-game" {
                let gone = e.target.as_ref().map(|t| t.id.clone()).unwrap_or_default();
                games.retain(|g| g.0 != gone);
                continue;
            }
            // A full state lists every game of the series; only the running one is news.
            let Some(g) = e.series_state.as_ref().and_then(|s| s.games.as_ref()).and_then(|g| g.iter().max_by_key(|g| g.sequence_number)) else {
                // A respawn without a state still ends the death, in the running game: the player's positions count again.
                if let (true, Some((_, acc))) = (e.kind == "game-respawned-player", games.last_mut()) {
                    apply(acc, &e, &items);
                }
                continue;
            };
            let i = match games.iter().position(|x| x.0 == g.id) {
                Some(i) => i,
                None => {
                    games.push((g.id.clone(), GameAcc::default()));
                    games.len() - 1
                }
            };
            let acc = &mut games[i].1;
            acc.absorb(g, &mut items);
            apply(acc, &e, &items);
        }
    }
    Ok(games.into_iter().filter_map(|(id, g)| g.finish(&series_id, &id)).collect())
}

fn apply(acc: &mut GameAcc, e: &Event, items: &HashMap<String, String>) {
    let t = acc.clock;
    let actor = e.actor.as_ref();
    let target = e.target.as_ref();
    let pos_of = |o: Option<&Object>| o.and_then(|o| o.state.as_ref()).and_then(|s| s.game.as_ref()).and_then(|g| g.position).map(coord);
    match e.kind.as_str() {
        "team-won-game" => acc.winner = actor.map(|a| a.id.clone()),
        "game-respawned-player" => {
            if let Some(v) = target {
                acc.send_home(&v.id, false);
            }
        }
        "player-completed-increaseLevel" => {
            // The player's own count in this game; the target counts for the whole team.
            let game = actor.and_then(|a| a.state.as_ref()).and_then(|s| s.game.as_ref());
            let n = game.and_then(|g| g.objectives.iter().flatten().find(|o| o.id == "increaseLevel")).and_then(|o| o.completion_count);
            if let (Some(a), Some(n)) = (actor, n.or_else(|| target.and_then(|t| t.state.as_ref()).and_then(|s| s.completion_count))) {
                acc.events.push((t, What::LevelUp { player: a.id.clone(), level: (n + 1).min(30) as u8, pos: pos_of(actor) }));
            }
        }
        "player-lost-item" => {
            if let (Some(a), Some(i)) = (actor, target) {
                let name = items.get(&i.id).or_else(|| i.state.as_ref().and_then(|s| s.name.as_ref()));
                let pos = pos_of(actor).or_else(|| acc.players.get(&a.id).and_then(|p| p.track.last()).map(|s| s.1));
                let home = acc.side_of_player(&a.id).map(|s| s.fountain());
                if let (Some("Control Ward"), Some(pos), Some(home)) = (name.map(String::as_str), pos, home)
                    && pos.dist(home) > 2_500.0
                {
                    acc.events.push((t, What::ControlWard { player: a.id.clone(), pos }));
                }
            }
        }
        k if k.ends_with("-killed-player") => {
            let Some(v) = target else { return };
            let killer = actor.map(|a| a.id.clone()).filter(|id| acc.players.contains_key(id));
            let delta = actor.and_then(|a| a.state_delta.as_ref()).and_then(|s| s.game.as_ref());
            let assists = delta.and_then(|g| g.kill_assists_received_from_player.as_ref()).map(|v| v.iter().map(|a| a.player_id.clone()).collect()).unwrap_or_default();
            let pos = pos_of(target).or_else(|| acc.players.get(&v.id).and_then(|p| p.track.last()).map(|s| s.1));
            acc.events.push((t, What::Kill { killer, victim: v.id.clone(), assists, pos }));
            acc.send_home(&v.id, true);
        }
        k if k.contains("-killed-") && k.ends_with("NPC") => {
            let (Some(npc), Some(a)) = (target, actor) else { return };
            let is_player = acc.players.contains_key(&a.id);
            let team = if is_player { acc.side_of_player(&a.id) } else { acc.sides.get(&a.id).copied() };
            acc.events.push((t, What::Npc { id: npc.id.clone(), killer: is_player.then(|| a.id.clone()), team, pos: pos_of(actor) }));
        }
        k if k.starts_with("game-respawned-") && k.ends_with("NPC") => {
            if let Some(npc) = target {
                acc.spawns.push((t, npc.id.clone()));
            }
        }
        _ => {}
    }
}
