//! `argus import` for the local server (`server/import.mjs`), which needs no Rust for it. Reading the feeds is most of the work: each thread of the
//! server has its own instance for `read_feed`, and one more collects the games and makes the library of them. It is not part of the public page.

use argus_grid::library::{self, Corpus, Lists};
use argus_grid::{Game, read_feed as read};
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    /// Where the files of the library go: an object with `put(path, text)`, which may throw.
    pub type Sink;
    #[wasm_bindgen(method, catch)]
    fn put(this: &Sink, path: &str, text: &str) -> Result<(), JsValue>;
}

fn games_json(name: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&read(name, data)?).map_err(|e| e.to_string())
}

/// One feed (`.zst` or plain) -> its games, in a form `Importer.add` takes.
#[wasm_bindgen]
pub fn read_feed(name: &str, data: &[u8]) -> Result<Vec<u8>, JsError> {
    games_json(name, data).map_err(|e| JsError::new(&e))
}

#[wasm_bindgen]
pub struct Importer {
    lists: Lists,
    /// By number of the feed: the threads finish in any order, the library must not depend on it.
    read: BTreeMap<u32, Result<Vec<Game>, String>>,
}

#[wasm_bindgen]
impl Importer {
    /// The text of `lol/series.csv`, `meta/teams.csv` and `meta/games.csv`.
    #[wasm_bindgen(constructor)]
    pub fn new(series: &str, teams: &str, games: &str) -> Importer {
        Importer { lists: Lists::new(series, teams, games), read: BTreeMap::new() }
    }

    /// The feeds to read, relative to the data folder.
    pub fn feeds(&self) -> Vec<String> {
        self.lists.feeds()
    }

    pub fn add(&mut self, feed: u32, games: &[u8]) -> Result<(), JsError> {
        self.read.insert(feed, Ok(serde_json::from_slice(games)?));
        Ok(())
    }

    /// A feed that could not be read.
    pub fn skip(&mut self, feed: u32, why: String) {
        self.read.insert(feed, Err(why));
    }

    /// Hands out the files of the library and returns `{"games", "teams", "skipped"}` as JSON.
    pub fn finish(self, sink: &Sink) -> Result<String, JsError> {
        let mut broken = None;
        let out = self.library(|path, text| {
            sink.put(path, text).map_err(|e| {
                broken = Some(e);
                path.to_string()
            })
        });
        match broken {
            // The reason is JavaScript's own error: a full disk, a missing permission.
            Some(e) => Err(JsError::new(&e.as_string().unwrap_or_else(|| format!("{e:?}")))),
            None => out.map_err(|e| JsError::new(&e)),
        }
    }
}

impl Importer {
    fn library(self, put: impl FnMut(&str, &str) -> Result<(), String>) -> Result<String, String> {
        let (mut games, mut errors) = (Vec::new(), Vec::new());
        for r in self.read.into_values() {
            match r {
                Ok(g) => games.extend(g),
                Err(e) => errors.push(e),
            }
        }
        let corpus = Corpus::new(&self.lists, games, errors);
        if corpus.games.is_empty() {
            return Err("no valid game found".into());
        }
        let index = library::files(&corpus, "", put)?;
        Ok(serde_json::json!({ "games": index.games.len(), "teams": index.teams.len(), "skipped": corpus.skipped.len() }).to_string())
    }
}

// Not inside `tests`: its path would begin in a folder that does not exist, which only Windows accepts.
#[cfg(test)]
#[path = "../../argus-grid/tests/writer/mod.rs"]
mod writer;

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn makes_the_same_library_as_the_command_in_any_order() {
        let dir = std::env::temp_dir().join(format!("argus-import-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for d in ["data/lol", "data/meta"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        let feed = writer::series().1;
        let lists = [
            "series_id,event,file\n77,Cup,lol/a.jsonl\n78,Cup,lol/b.jsonl\n79,Cup,lol/c.jsonl\n",
            "title,team_id,name\nlol,team-0,Blues\nlol,team-1,Reds\n",
            "title,game_id,finished,session_valid\nlol,game-1,True,True\nlol,game-2,True,True\nlol,game-3,True,True\n",
        ];
        for (name, text) in Lists::FILES.iter().zip(lists).chain([(&"lol/a.jsonl", feed.as_str()), (&"lol/b.jsonl", &feed.replace("\"77\"", "\"78\"").replace("game-2", "game-3")), (&"lol/c.jsonl", "{broken")]) {
            std::fs::write(dir.join("data").join(name), text).unwrap();
        }
        let read = |p: &Path| std::fs::read(p).unwrap();
        let mut i = Importer::new(lists[0], lists[1], lists[2]);
        for (k, f) in i.feeds().iter().enumerate().rev() {
            match games_json(f, &read(&dir.join("data").join(f))) {
                Ok(g) => i.read.insert(k as u32, Ok(serde_json::from_slice(&g).unwrap())),
                Err(e) => i.read.insert(k as u32, Err(e)),
            };
        }
        let mut got = BTreeMap::new();
        let done = i
            .library(|path, text| {
                got.insert(path.to_string(), text.to_string());
                Ok(())
            })
            .unwrap();
        library::write(&library::read_corpus(&dir.join("data")).unwrap(), &dir.join("library"), "").unwrap();
        assert!(got.len() > 5 && got.iter().all(|(p, text)| read(&dir.join("library").join(p)) == text.as_bytes()), "{:?}", got.keys());
        assert!(done.contains("\"teams\":2"), "{done}");
        assert!(Importer::new("", "", "").library(|_, _| panic!("nothing to write")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
