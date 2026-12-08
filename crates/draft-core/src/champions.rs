//! Champion table with static attribute vectors.

use crate::champset::{ChampId, ChampSet, MAX_CHAMPS};
use argus_domain::Role;
use serde::Serialize;
use std::collections::HashMap;

pub const ATTR_NAMES: [&str; 7] = ["phys", "magic", "tank", "cc", "clear", "side", "early"];
pub const PHYS: usize = 0;
pub const MAGIC: usize = 1;
pub const TANK: usize = 2;
pub const CC: usize = 3;
pub const CLEAR: usize = 4;
pub const SIDE: usize = 5;
pub const EARLY: usize = 6;

#[derive(Clone, Debug, Serialize)]
pub struct Champion {
    pub id: ChampId,
    pub key: String,
    pub name: String,
    /// Bit `role.index()` set for each playable role.
    pub roles: u8,
    /// Logarithm of how likely the champion is played in each role.
    #[serde(skip)]
    pub likely: [f32; 5],
    /// The same from the table alone: its first role is the main one.
    #[serde(skip)]
    prior: [f32; 5],
    pub attrs: [f32; 7],
}

/// The table's opinion counts as much as this many professional games.
const PRIOR_GAMES: f32 = 4.0;
/// Share of the main role, the second, ... in the table.
const PRIOR_SHARE: [f32; 5] = [0.6, 0.25, 0.1, 0.05, 0.03];
/// Nobody expects it there, but a coach may see it (and professionals do such things).
const OFF_ROLE: f32 = 0.002;

impl Champion {
    pub fn plays(&self, r: Role) -> bool {
        self.roles & (1 << r.index()) != 0
    }
}

pub struct ChampionDb {
    champs: Vec<Champion>,
    by_key: HashMap<String, ChampId>,
    all: ChampSet,
    /// Side-lane and early-game strength a team can expect from a role that is still open (upper half of its champions).
    prospects: [[f32; 2]; 5],
}

/// Lowercase alphanumerics, plus Riot's internal names for a few champions.
pub fn normalize_key(s: &str) -> String {
    let k: String = s.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()).collect();
    match k.as_str() {
        "monkeyking" => "wukong".into(),
        "nunu" => "nunuwillump".into(),
        "renata" => "renataglasc".into(),
        _ => k,
    }
}

impl ChampionDb {
    pub fn builtin() -> ChampionDb {
        ChampionDb::from_csv(include_str!("../data/champions.csv")).expect("built-in champion table is valid")
    }

    pub fn from_csv(src: &str) -> Result<ChampionDb, String> {
        let mut champs = Vec::new();
        let mut by_key = HashMap::new();
        for (ln, line) in src.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with("name,") {
                continue;
            }
            let f: Vec<&str> = line.split(',').map(str::trim).collect();
            if f.len() != 9 {
                return Err(format!("line {}: expected 9 fields, got {}", ln + 1, f.len()));
            }
            let mut roles = 0u8;
            let mut prior = [0.0f32; 5];
            for (k, ch) in f[1].chars().enumerate() {
                let r = match ch {
                    'T' => 0,
                    'J' => 1,
                    'M' => 2,
                    'B' => 3,
                    'S' => 4,
                    _ => return Err(format!("line {}: unknown role {ch:?}", ln + 1)),
                };
                roles |= 1 << r;
                prior[r] = PRIOR_SHARE[k.min(4)];
            }
            let mut attrs = [0.0f32; 7];
            for (i, a) in attrs.iter_mut().enumerate() {
                let v: f32 = f[2 + i].parse().map_err(|_| format!("line {}: bad number {:?}", ln + 1, f[2 + i]))?;
                if !(0.0..=5.0).contains(&v) {
                    return Err(format!("line {}: {} out of range 0-5", ln + 1, ATTR_NAMES[i]));
                }
                *a = v;
            }
            if champs.len() >= MAX_CHAMPS {
                return Err(format!("more than {MAX_CHAMPS} champions"));
            }
            let id = champs.len() as ChampId;
            let key = normalize_key(f[0]);
            if by_key.insert(key.clone(), id).is_some() {
                return Err(format!("line {}: duplicate champion {}", ln + 1, f[0]));
            }
            champs.push(Champion { id, key, name: f[0].to_string(), roles, likely: prior.map(|p| p.max(OFF_ROLE).ln()), prior, attrs });
        }
        let all = ChampSet::first_n(champs.len());
        let mut db = ChampionDb { champs, by_key, all, prospects: [[0.0; 2]; 5] };
        db.refresh_prospects();
        Ok(db)
    }

    fn refresh_prospects(&mut self) {
        for r in Role::ALL {
            for (k, attr) in [SIDE, EARLY].into_iter().enumerate() {
                let mut v: Vec<f32> = self.champs.iter().filter(|c| c.plays(r)).map(|c| c.attrs[attr]).collect();
                v.sort_by(|a, b| b.total_cmp(a));
                v.truncate(v.len().div_ceil(2));
                self.prospects[r.index()][k] = if v.is_empty() { 0.0 } else { v.iter().sum::<f32>() / v.len() as f32 };
            }
        }
    }

    /// `[side lane, early game]` to expect from the role if it is still open.
    pub fn prospect(&self, role: usize) -> [f32; 2] {
        self.prospects[role]
    }

    pub fn len(&self) -> usize {
        self.champs.len()
    }
    pub fn is_empty(&self) -> bool {
        self.champs.is_empty()
    }
    /// What professionals play the champion as: `games` per role.
    pub fn learn_roles(&mut self, id: ChampId, games: [u32; 5]) {
        if let Some(c) = self.champs.get_mut(id as usize) {
            let all = PRIOR_GAMES + games.iter().map(|&g| g as f32).sum::<f32>();
            c.likely = std::array::from_fn(|r| ((PRIOR_GAMES * c.prior[r] + games[r] as f32) / all).max(OFF_ROLE).ln());
        }
    }
    /// Lets a champion be played in more roles.
    pub fn add_roles(&mut self, id: ChampId, mask: u8) {
        if let Some(c) = self.champs.get_mut(id as usize) {
            c.roles |= mask & 0b1_1111;
            self.refresh_prospects();
        }
    }

    pub fn get(&self, id: ChampId) -> &Champion {
        &self.champs[id as usize]
    }
    pub fn all(&self) -> ChampSet {
        self.all
    }
    pub fn champions(&self) -> &[Champion] {
        &self.champs
    }
    pub fn lookup(&self, name: &str) -> Option<ChampId> {
        self.by_key.get(&normalize_key(name)).copied()
    }
    pub fn role_mask(&self, id: ChampId) -> u8 {
        self.champs[id as usize].roles
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_table_loads() {
        let db = ChampionDb::builtin();
        assert!(db.len() >= 165, "{}", db.len());
        for r in Role::ALL {
            let n = db.champions().iter().filter(|c| c.plays(r)).count();
            // Fearless Bo5 can lock up to 50 champions; each role needs a deep pool.
            assert!(n >= 25, "{r:?}: {n}");
        }
        for c in db.champions() {
            assert!(c.roles != 0, "{}", c.name);
            assert!(c.attrs[PHYS] + c.attrs[MAGIC] > 0.0, "{} deals no damage", c.name);
        }
    }

    #[test]
    fn riot_and_display_names_resolve() {
        let db = ChampionDb::builtin();
        for (a, b) in [("MonkeyKing", "Wukong"), ("KSante", "K'Sante"), ("Nunu", "Nunu & Willump"), ("Renata", "Renata Glasc"), ("DrMundo", "Dr. Mundo"), ("Kaisa", "Kai'Sa"), ("JarvanIV", "Jarvan IV")] {
            assert_eq!(db.lookup(a), db.lookup(b), "{a}");
            assert!(db.lookup(a).is_some(), "{a}");
        }
        assert_eq!(db.lookup("NotAChampion"), None);
    }

    #[test]
    fn simulator_pools_exist_in_table() {
        let db = ChampionDb::builtin();
        for t in argus_sim::sample_teams() {
            for pool in t.pools {
                for c in pool {
                    assert!(db.lookup(c).is_some(), "{c}");
                }
            }
        }
    }

    #[test]
    fn bad_rows_are_rejected() {
        assert!(ChampionDb::from_csv("A,T,1,1,1,1,1,1").is_err());
        assert!(ChampionDb::from_csv("A,X,1,1,1,1,1,1,1").is_err());
        assert!(ChampionDb::from_csv("A,T,9,1,1,1,1,1,1").is_err());
        assert!(ChampionDb::from_csv("A,T,1,1,1,1,1,1,1\na,T,1,1,1,1,1,1,1").is_err());
    }
}
