//! What professional teams currently fight over in the draft: presence (picked or banned) of every champion,
//! recent games counting most, and the roles it was really played in.
//!
//! Why presence and not win rates: on real games, with only earlier games known, the composition score tells the winner no
//! better than a coin (AUC 0.48) and champion win rates hardly (0.54); pair synergies and lane matchups did not help in a one-off study. Presence,
//! however, names the champion professionals take next far more often than the composition score does (`argus-qa grid`).

use crate::champions::ChampionDb;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Weight of a game relative to the next one, and what is left of the past when the patch changes.
const PER_GAME: f32 = 0.995;
const PER_PATCH: f32 = 0.6;
/// A role counts if the champion was played there this often, and in this share of its games.
const ROLE_MIN_GAMES: u32 = 3;
const ROLE_MIN_SHARE: f32 = 0.08;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChampionMeta {
    pub name: String,
    /// Share of recent drafts in which it was picked or banned.
    pub presence: f32,
    pub picks: u32,
    pub bans: u32,
    /// Games per role: top, jungle, mid, bot, support.
    pub roles: [u32; 5],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftMeta {
    pub format: String,
    /// Latest patch seen.
    pub patch: String,
    pub games: u32,
    pub champions: Vec<ChampionMeta>,
}

pub const FORMAT: &str = "argus-draft-meta/v1";

/// Feeds on games in the order they were played.
#[derive(Clone, Default)]
pub struct MetaBuilder {
    patch: String,
    games: u32,
    weight: f32,
    champs: HashMap<String, (f32, ChampionMeta)>,
}

impl MetaBuilder {
    /// `picks`: champion and role index of the ten players; `bans`: banned champions.
    pub fn add<'a>(&mut self, patch: &str, picks: impl IntoIterator<Item = (&'a str, usize)>, bans: impl IntoIterator<Item = &'a str>) {
        let keep = PER_GAME * if patch != self.patch && self.games > 0 { PER_PATCH } else { 1.0 };
        self.patch = patch.to_string();
        self.games += 1;
        self.weight = self.weight * keep + 1.0;
        for c in self.champs.values_mut() {
            c.0 *= keep;
        }
        let mut entry = |name: &str, f: &dyn Fn(&mut ChampionMeta)| {
            let e = self.champs.entry(name.to_string()).or_insert_with(|| (0.0, ChampionMeta { name: name.to_string(), presence: 0.0, picks: 0, bans: 0, roles: [0; 5] }));
            e.0 += 1.0;
            f(&mut e.1);
        };
        for (name, role) in picks {
            entry(name, &|c| {
                c.picks += 1;
                c.roles[role.min(4)] += 1;
            });
        }
        for name in bans {
            entry(name, &|c| c.bans += 1);
        }
    }

    pub fn build(&self) -> DraftMeta {
        let mut champions: Vec<ChampionMeta> = self.champs.values().map(|(w, c)| ChampionMeta { presence: (w / self.weight.max(1e-6)).min(1.0), ..c.clone() }).collect();
        champions.sort_by(|a, b| b.presence.total_cmp(&a.presence).then_with(|| a.name.cmp(&b.name)));
        DraftMeta { format: FORMAT.into(), patch: self.patch.clone(), games: self.games, champions }
    }
}

impl DraftMeta {
    pub fn parse(json: &str) -> Result<DraftMeta, String> {
        let m: DraftMeta = serde_json::from_str(json).map_err(|e| format!("invalid draft statistics: {e}"))?;
        if m.format != FORMAT {
            return Err(format!("unknown draft statistics format {:?}", m.format));
        }
        Ok(m)
    }

    /// Presence per champion id, 0..1.
    pub fn priority(&self, db: &ChampionDb) -> Vec<f32> {
        let mut v = vec![0.0; db.len()];
        for c in &self.champions {
            if let Some(id) = db.lookup(&c.name) {
                v[id as usize] = if c.presence.is_finite() { c.presence.clamp(0.0, 1.0) } else { 0.0 };
            }
        }
        v
    }

    /// Adds the roles professionals play a champion in to the table's. Roles are never taken away: the table
    /// also knows picks that nobody has shown on stage yet.
    pub fn add_roles(&self, db: &mut ChampionDb) {
        for c in &self.champions {
            let total: u32 = c.roles.iter().fold(0, |a, &b| a.saturating_add(b));
            if let Some(id) = db.lookup(&c.name) {
                let mask = (0..5).filter(|&r| c.roles[r] >= ROLE_MIN_GAMES && c.roles[r] as f32 >= ROLE_MIN_SHARE * total as f32).fold(0u8, |m, r| m | 1 << r);
                db.add_roles(id, mask);
                db.learn_roles(id, c.roles);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use argus_domain::Role;

    fn game(b: &mut MetaBuilder, patch: &str, picks: &[(&str, usize)], bans: &[&str]) {
        b.add(patch, picks.iter().copied(), bans.iter().copied());
    }

    #[test]
    fn recent_games_and_patches_count_most() {
        let mut b = MetaBuilder::default();
        for _ in 0..40 {
            game(&mut b, "15.18", &[("Ahri", 2)], &["Zed"]);
        }
        for _ in 0..10 {
            game(&mut b, "16.1", &[("Azir", 2)], &["Zed"]);
        }
        let m = b.build();
        let p = |n: &str| m.champions.iter().find(|c| c.name == n).unwrap().presence;
        assert_eq!((m.patch.as_str(), m.games), ("16.1", 50));
        assert!((p("Zed") - 1.0).abs() < 1e-4, "in every game: {}", p("Zed"));
        assert!(p("Azir") > 10.0 / 50.0 * 1.4 && p("Ahri") < 40.0 / 50.0 * 0.9, "{} {}", p("Azir"), p("Ahri"));
        let again = DraftMeta::parse(&serde_json::to_string(&m).unwrap()).unwrap();
        assert_eq!(again, m);
    }

    #[test]
    fn real_roles_are_added_and_one_offs_ignored() {
        let mut db = ChampionDb::builtin();
        let id = db.lookup("Orianna").unwrap();
        assert!(!db.get(id).plays(Role::Support));
        let mut b = MetaBuilder::default();
        for i in 0..20 {
            game(&mut b, "16.1", &[("Orianna", if i < 5 { 4 } else { 2 })], &[]);
        }
        game(&mut b, "16.1", &[("Orianna", 1)], &[]);
        b.build().add_roles(&mut db);
        let c = db.get(id);
        assert!(c.plays(Role::Support) && c.plays(Role::Mid) && !c.plays(Role::Jungle));
    }

    #[test]
    fn foreign_files_are_refused() {
        assert!(DraftMeta::parse("{}").is_err());
        assert!(DraftMeta::parse(r#"{"format":"x","patch":"","games":0,"champions":[]}"#).unwrap_err().contains("format"));
        // Champions the table does not know, and nonsense numbers, are harmless.
        let m = DraftMeta::parse(&format!(r#"{{"format":"{FORMAT}","patch":"1","games":1,"champions":[{{"name":"Nobody","presence":3.0,"picks":1,"bans":0,"roles":[4294967295,1,0,0,0]}},{{"name":"Zed","presence":7.0,"picks":1,"bans":0,"roles":[0,0,0,0,0]}}]}}"#)).unwrap();
        let mut db = ChampionDb::builtin();
        m.add_roles(&mut db);
        assert_eq!(m.priority(&db)[db.lookup("Zed").unwrap() as usize], 1.0);
    }
}
