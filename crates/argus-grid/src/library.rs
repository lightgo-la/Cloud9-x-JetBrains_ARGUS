//! The local library: what `argus import` makes of the licensed GRID data for the app.
//!
//! ```text
//! <library>/index.json       teams and games to choose from
//! <library>/meta.json        champion statistics for the draft (aggregates)
//! <library>/games/<id>.json  one compact file per game
//! ```
//! It contains the data in another form, so it is subject to the same licence: it is written outside the
//! project, never committed and never published.

use crate::convert::{match_id, to_doc};
use crate::feed::Game;
use crate::read_files;
use crate::roles::Votes;
use argus_domain::{Role, Side};
use draft_core::{DraftMeta, MetaBuilder};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug)]
pub struct IndexGame {
    pub id: String,
    /// `YYYY-MM-DD`
    pub date: String,
    pub event: String,
    pub patch: String,
    pub number: u32,
    /// Blue, red.
    pub teams: [String; 2],
    pub winner: Option<Side>,
    pub bytes: usize,
}

#[derive(Serialize, Debug)]
pub struct IndexTeam {
    pub name: String,
    pub games: usize,
    pub games_2026: usize,
    pub last: String,
}

#[derive(Serialize, Debug)]
pub struct Index {
    pub format: &'static str,
    pub source: &'static str,
    pub notice: &'static str,
    pub teams: Vec<IndexTeam>,
    /// Newest first.
    pub games: Vec<IndexGame>,
}

pub const NOTICE: &str = "Match data (c) GRID eSports GmbH and Riot Games, Inc.; licensed for the hackathon project only. Do not publish or commit.";

/// One row per line, `"` quoting, no line breaks inside fields — what the data repository contains.
fn csv(path: &Path) -> Result<Vec<HashMap<String, String>>, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let split = |line: &str| {
        let (mut out, mut cur, mut quoted) = (Vec::new(), String::new(), false);
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '"' if quoted && chars.peek() == Some(&'"') => {
                    cur.push('"');
                    chars.next();
                }
                '"' => quoted = !quoted,
                ',' if !quoted => out.push(std::mem::take(&mut cur)),
                _ => cur.push(c),
            }
        }
        out.push(cur);
        out
    };
    let mut lines = text.lines();
    let head = split(lines.next().unwrap_or_default().trim_start_matches('\u{feff}'));
    Ok(lines.filter(|l| !l.is_empty()).map(|l| head.iter().cloned().zip(split(l)).collect()).collect())
}

pub struct Corpus {
    pub games: Vec<Game>,
    pub roles: Vec<Vec<Role>>,
    /// Current name of each team id.
    pub team_names: HashMap<String, String>,
    /// Event of each series id.
    pub events: HashMap<String, String>,
    pub skipped: Vec<String>,
}

/// Reads the LoL part of the hackathon repository: valid, finished games, oldest first.
pub fn read_corpus(data: &Path) -> Result<Corpus, String> {
    let series = csv(&data.join("lol/series.csv"))?;
    let get = |r: &HashMap<String, String>, k: &str| r.get(k).cloned().unwrap_or_default();
    let lol = |file: &str| -> Result<Vec<HashMap<String, String>>, String> { Ok(csv(&data.join(file))?.into_iter().filter(|r| get(r, "title") == "lol").collect()) };
    let mut team_names: HashMap<String, String> = lol("meta/teams.csv")?.iter().map(|r| (get(r, "team_id"), get(r, "name"))).collect();
    // Two ids may share a name.
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut ids: Vec<String> = team_names.keys().cloned().collect();
    ids.sort();
    for id in ids {
        let n = seen.entry(team_names[&id].clone()).or_default();
        *n += 1;
        if *n > 1 {
            let name = format!("{} ({n})", team_names[&id]);
            team_names.insert(id, name);
        }
    }
    let valid: HashMap<String, bool> = lol("meta/games.csv")?.iter().map(|r| (get(r, "game_id"), get(r, "session_valid") == "True" && get(r, "finished") == "True")).collect();
    let files: Vec<PathBuf> = series.iter().map(|r| data.join(get(r, "file"))).collect();
    let (all, mut skipped) = read_files(&files);
    let mut games = Vec::with_capacity(all.len());
    for g in all {
        if valid.get(&g.id).copied().unwrap_or(false) && g.winner.is_some() {
            games.push(g);
        } else {
            skipped.push(format!("{}: not a valid finished game", match_id(&g)));
        }
    }
    games.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.number.cmp(&b.number)));
    let votes = Votes::count(&games);
    let roles = games.iter().map(|g| votes.roles(g)).collect();
    let events = series.iter().map(|r| (get(r, "series_id"), get(r, "event"))).collect();
    Ok(Corpus { games, roles, team_names, events, skipped })
}

impl Corpus {
    pub fn team<'a>(&'a self, game: &'a Game, side: Side) -> &'a str {
        let t = &game.teams[side.index()];
        self.team_names.get(&t.id).map(String::as_str).unwrap_or(&t.name)
    }
}

/// Champion statistics of the games since an ISO date, for the draft.
pub fn draft_meta(corpus: &Corpus, since: &str) -> DraftMeta {
    let mut b = MetaBuilder::default();
    for (g, roles) in corpus.games.iter().zip(&corpus.roles).filter(|(g, _)| g.started_at.as_str() >= since) {
        add_to_meta(&mut b, g, roles);
    }
    b.build()
}

pub fn add_to_meta(b: &mut MetaBuilder, g: &Game, roles: &[Role]) {
    b.add(&g.patch, g.players.iter().zip(roles).map(|(p, r)| (p.champion.as_str(), r.index())), g.draft.iter().filter(|d| d.ban).map(|d| d.champion.as_str()));
}

/// The data may not get into a repository: the first parent folder that is one, if any.
pub fn inside_repository(path: &Path) -> Option<PathBuf> {
    let full = std::path::absolute(path).ok()?;
    full.ancestors().find(|p| p.join(".git").exists()).map(Path::to_path_buf)
}

/// Writes the library. `since`: ISO date; older games count for nothing but the role votes.
pub fn write(corpus: &Corpus, out: &Path, since: &str) -> Result<Index, String> {
    let dir = out.join("games");
    fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let io = |p: &Path, text: String| fs::write(p, text).map_err(|e| format!("{}: {e}", p.display()));
    // Belt and braces: should the folder ever end up inside a repository, git ignores it.
    io(&out.join(".gitignore"), "*\n".into())?;
    let mut games = Vec::new();
    for (g, roles) in corpus.games.iter().zip(&corpus.roles).filter(|(g, _)| g.started_at.as_str() >= since) {
        let names = [corpus.team(g, Side::Blue), corpus.team(g, Side::Red)];
        let event = corpus.events.get(&g.series_id).map(String::as_str).unwrap_or("");
        let doc = serde_json::to_string(&to_doc(g, roles, names, event)).map_err(|e| e.to_string())?;
        let id = match_id(g);
        games.push(IndexGame { id: id.clone(), date: g.started_at.chars().take(10).collect(), event: event.into(), patch: g.patch.clone(), number: g.number, teams: names.map(String::from), winner: g.winner, bytes: doc.len() });
        io(&dir.join(format!("{id}.json")), doc)?;
    }
    games.reverse();
    let mut teams: BTreeMap<&str, (usize, usize, &str)> = BTreeMap::new();
    for g in &games {
        for t in &g.teams {
            let e = teams.entry(t).or_insert((0, 0, &g.date));
            e.0 += 1;
            e.1 += g.patch.starts_with("16.") as usize;
        }
    }
    let mut teams: Vec<IndexTeam> = teams.into_iter().map(|(name, (games, games_2026, last))| IndexTeam { name: name.into(), games, games_2026, last: last.into() }).collect();
    teams.sort_by(|a, b| b.last.cmp(&a.last).then(b.games.cmp(&a.games)));
    let index = Index { format: "argus-library/v1", source: "GRID", notice: NOTICE, teams, games };
    io(&out.join("meta.json"), serde_json::to_string(&draft_meta(corpus, since)).map_err(|e| e.to_string())?)?;
    io(&out.join("index.json"), serde_json::to_string(&index).map_err(|e| e.to_string())?)?;
    Ok(index)
}
