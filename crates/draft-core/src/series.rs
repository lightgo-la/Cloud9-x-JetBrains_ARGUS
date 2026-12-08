//! Best-of-N series with Fearless locks carried between games.

use crate::champions::ChampionDb;
use crate::champset::{ChampId, ChampSet};
use crate::draft::{DraftError, DraftState, NO_BAN};
use argus_domain::Side;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FearlessMode {
    /// Every champion picked by either team is unavailable to both for the rest of the series.
    Hard,
    /// A team cannot re-pick its own previous champions.
    Soft,
    Off,
}

impl FearlessMode {
    pub fn parse(s: &str) -> Option<FearlessMode> {
        match s.to_ascii_lowercase().as_str() {
            "hard" => Some(FearlessMode::Hard),
            "soft" => Some(FearlessMode::Soft),
            "off" | "none" => Some(FearlessMode::Off),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct GameRecord {
    pub number: usize,
    pub us_side: Side,
    pub us_picks: Vec<ChampId>,
    pub them_picks: Vec<ChampId>,
    pub us_bans: Vec<ChampId>,
    pub them_bans: Vec<ChampId>,
}

#[derive(Clone, Debug, Serialize)]
pub struct LockInfo {
    pub champ: ChampId,
    pub game: usize,
    /// True if *we* played it.
    pub by_us: bool,
    /// Which teams can no longer pick it.
    pub locked_us: bool,
    pub locked_them: bool,
}

#[derive(Clone, Debug)]
pub struct Series {
    pub mode: FearlessMode,
    pub best_of: u8,
    pub games: Vec<GameRecord>,
    pub us_side: Side,
    /// The side that drafts first in the current game.
    pub first: Side,
    pub draft: DraftState,
    /// Moves of the current game (`NO_BAN` = skipped ban), for undo.
    history: Vec<ChampId>,
}

/// A series as it is stored between sessions. Champions are named, not numbered: ids move when the
/// attribute table grows.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedSeries {
    pub mode: FearlessMode,
    pub best_of: u8,
    pub us_side: Side,
    /// Series saved before the order could be chosen have blue first.
    #[serde(default = "blue")]
    pub first: Side,
    pub games: Vec<SavedGame>,
    /// Moves of the current game in order; `None` is a skipped ban.
    pub moves: Vec<Option<String>>,
}

fn blue() -> Side {
    Side::Blue
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedGame {
    pub us_side: Side,
    pub us_picks: Vec<String>,
    pub them_picks: Vec<String>,
    pub us_bans: Vec<String>,
    pub them_bans: Vec<String>,
}

impl Series {
    pub fn save(&self, db: &ChampionDb) -> SavedSeries {
        let names = |ids: &[ChampId]| ids.iter().map(|&c| db.get(c).name.clone()).collect::<Vec<_>>();
        SavedSeries {
            mode: self.mode,
            best_of: self.best_of,
            us_side: self.us_side,
            first: self.first,
            games: self
                .games
                .iter()
                .map(|g| SavedGame { us_side: g.us_side, us_picks: names(&g.us_picks), them_picks: names(&g.them_picks), us_bans: names(&g.us_bans), them_bans: names(&g.them_bans) })
                .collect(),
            moves: self.history.iter().map(|&c| (c != NO_BAN).then(|| db.get(c).name.clone())).collect(),
        }
    }

    /// Rebuilds a saved series by replaying it through the rules of the draft, so a stored file can never produce an
    /// impossible one.
    pub fn restore(db: &ChampionDb, saved: &SavedSeries) -> Result<Series, String> {
        if saved.best_of == 0 || saved.games.len() >= saved.best_of as usize {
            return Err(format!("{} finished games do not fit a best of {}", saved.games.len(), saved.best_of));
        }
        let ids = |names: &[String]| names.iter().map(|n| db.lookup(n).ok_or_else(|| format!("unknown champion {n:?}"))).collect::<Result<Vec<ChampId>, String>>();
        let mut s = Series::new(saved.mode, saved.best_of, saved.us_side, saved.first);
        for (i, g) in saved.games.iter().enumerate() {
            let rec = GameRecord { number: i + 1, us_side: g.us_side, us_picks: ids(&g.us_picks)?, them_picks: ids(&g.them_picks)?, us_bans: ids(&g.us_bans)?, them_bans: ids(&g.them_bans)? };
            let picks: ChampSet = rec.us_picks.iter().chain(&rec.them_picks).copied().collect();
            if rec.us_picks.len() != 5 || rec.them_picks.len() != 5 || picks.len() != 10 {
                return Err(format!("game {} does not have ten different picks", i + 1));
            }
            // The finished games have to obey the same rules as the moves below (QC: only the number of picks was checked).
            let bans: ChampSet = rec.us_bans.iter().chain(&rec.them_bans).copied().collect();
            let count = rec.us_bans.len() + rec.them_bans.len();
            if rec.us_bans.len() > 5 || rec.them_bans.len() > 5 || bans.len() as usize != count || rec.us_picks.iter().chain(&rec.them_picks).any(|&c| bans.contains(c)) {
                return Err(format!("game {} has impossible bans", i + 1));
            }
            let (us, them) = s.locks();
            if let Some(&c) = rec.us_picks.iter().find(|&&c| us.contains(c)).or_else(|| rec.them_picks.iter().find(|&&c| them.contains(c))) {
                return Err(format!("game {}: {} was already played in this Fearless series", i + 1, db.get(c).name));
            }
            s.games.push(rec);
        }
        s.reset_game(); // applies the locks of the finished games
        for m in &saved.moves {
            match m {
                Some(name) => {
                    let id = ids(std::slice::from_ref(name))?[0];
                    s.draft.apply(id).map_err(|e| format!("{name}: {e}"))?;
                    s.history.push(id);
                }
                None => s.skip_ban().map_err(|e| e.to_string())?,
            }
        }
        Ok(s)
    }

    /// `first` drafts first; it does not depend on the side of the map.
    pub fn new(mode: FearlessMode, best_of: u8, us_side: Side, first: Side) -> Series {
        Series { mode, best_of: best_of.max(1), games: Vec::new(), us_side, first, draft: DraftState::new([ChampSet::EMPTY; 2]).starting(first), history: Vec::new() }
    }

    fn fresh_draft(&self) -> DraftState {
        DraftState::new(self.locks_by_side()).starting(self.first)
    }

    pub fn game_number(&self) -> usize {
        self.games.len() + 1
    }

    fn used(&self, us: bool) -> ChampSet {
        self.games.iter().flat_map(|g| if us { &g.us_picks } else { &g.them_picks }).copied().collect()
    }

    /// (locked for us, locked for them).
    pub fn locks(&self) -> (ChampSet, ChampSet) {
        match self.mode {
            FearlessMode::Off => (ChampSet::EMPTY, ChampSet::EMPTY),
            FearlessMode::Soft => (self.used(true), self.used(false)),
            FearlessMode::Hard => {
                let all = self.used(true) | self.used(false);
                (all, all)
            }
        }
    }

    fn locks_by_side(&self) -> [ChampSet; 2] {
        let (us, them) = self.locks();
        match self.us_side {
            Side::Blue => [us, them],
            Side::Red => [them, us],
        }
    }

    pub fn lock_info(&self) -> Vec<LockInfo> {
        let (lu, lt) = self.locks();
        let mut out = Vec::new();
        for g in &self.games {
            for (picks, by_us) in [(&g.us_picks, true), (&g.them_picks, false)] {
                for &c in picks {
                    out.push(LockInfo { champ: c, game: g.number, by_us, locked_us: lu.contains(c), locked_them: lt.contains(c) });
                }
            }
        }
        out
    }

    pub fn us_turn(&self) -> Option<bool> {
        self.draft.current().map(|(s, _)| s == self.us_side)
    }

    pub fn apply(&mut self, db: &ChampionDb, id: ChampId) -> Result<(), DraftError> {
        self.draft.apply_checked(db, id)?;
        self.history.push(id);
        Ok(())
    }

    pub fn skip_ban(&mut self) -> Result<(), DraftError> {
        self.draft.skip_ban()?;
        self.history.push(NO_BAN);
        Ok(())
    }

    pub fn undo(&mut self) -> bool {
        if self.history.pop().is_none() {
            return false;
        }
        let mut d = self.fresh_draft();
        for &id in &self.history {
            if id == NO_BAN {
                let _ = d.skip_ban();
            } else {
                d.apply_unchecked(id);
            }
        }
        self.draft = d;
        true
    }

    pub fn reset_game(&mut self) {
        self.history.clear();
        self.draft = self.fresh_draft();
    }

    /// Records the finished game and starts the next one with updated locks.
    pub fn finish_game(&mut self, next_us_side: Side, next_first: Side) -> Result<(), DraftError> {
        if !self.draft.is_complete() {
            return Err(DraftError::GameNotComplete);
        }
        if self.games.len() + 1 >= self.best_of as usize {
            return Err(DraftError::SeriesOver);
        }
        let us = self.us_side;
        let bans = |side: Side| self.draft.bans_of(side).into_iter().filter(|&b| b != NO_BAN).collect();
        self.games.push(GameRecord {
            number: self.games.len() + 1,
            us_side: us,
            us_picks: self.draft.picks(us).to_vec(),
            them_picks: self.draft.picks(us.other()).to_vec(),
            us_bans: bans(us),
            them_bans: bans(us.other()),
        });
        self.us_side = next_us_side;
        self.first = next_first;
        self.reset_game();
        Ok(())
    }

    pub fn history(&self) -> &[ChampId] {
        &self.history
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use argus_domain::Role;

    fn full_game(db: &ChampionDb, s: &mut Series, names: [&str; 20]) {
        for n in names {
            s.apply(db, db.lookup(n).unwrap()).unwrap_or_else(|e| panic!("{n}: {e}"));
        }
        assert!(s.draft.is_complete());
    }

    const G1: [&str; 20] = [
        "Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", // bans
        "Caitlyn", "Ahri", "Graves", "K'Sante", "Nautilus", "Gnar", // picks 1-6
        "Kalista", "Lulu", "Varus", "Braum", // bans
        "Thresh", "Syndra", "Xin Zhao", "Ezreal", // picks 7-10
    ];

    #[test]
    fn hard_fearless_locks_both_teams() {
        let db = ChampionDb::builtin();
        let mut s = Series::new(FearlessMode::Hard, 3, Side::Blue, Side::Blue);
        full_game(&db, &mut s, G1);
        s.finish_game(Side::Red, Side::Blue).unwrap();
        let (us, them) = s.locks();
        assert_eq!(us.len(), 10);
        assert_eq!(us, them);
        // Game 1's bans are free again; picks are not.
        assert!(!us.contains(db.lookup("Azir").unwrap()));
        let cait = db.lookup("Caitlyn").unwrap();
        assert!(us.contains(cait));
        // We are red now: blue bans first and cannot even ban Caitlyn.
        assert_eq!(s.draft.locked[0], s.draft.locked[1]);
        assert!(matches!(s.apply(&db, cait), Err(DraftError::Locked { .. })));
        assert_eq!(s.lock_info().len(), 10);
    }

    #[test]
    fn soft_fearless_locks_only_own_picks() {
        let db = ChampionDb::builtin();
        let mut s = Series::new(FearlessMode::Soft, 5, Side::Blue, Side::Blue);
        full_game(&db, &mut s, G1);
        s.finish_game(Side::Blue, Side::Blue).unwrap();
        let cait = db.lookup("Caitlyn").unwrap(); // our pick in game 1
        let ahri = db.lookup("Ahri").unwrap(); // their pick
        let (us, them) = s.locks();
        assert!(us.contains(cait) && !them.contains(cait));
        assert!(them.contains(ahri) && !us.contains(ahri));
        // We (blue) may ban our own used champion — the opponent could still take it.
        s.apply(&db, cait).unwrap();
        // Red bans; then at our first pick, Ahri is available to us.
        s.apply(&db, db.lookup("Rell").unwrap()).unwrap();
        for n in ["Vi", "Jinx", "Orianna", "Sejuani"] {
            s.apply(&db, db.lookup(n).unwrap()).unwrap();
        }
        s.apply(&db, ahri).unwrap();
    }

    #[test]
    fn undo_and_series_end() {
        let db = ChampionDb::builtin();
        let mut s = Series::new(FearlessMode::Hard, 2, Side::Blue, Side::Blue);
        s.apply(&db, db.lookup("Azir").unwrap()).unwrap();
        s.skip_ban().unwrap();
        assert_eq!(s.draft.step, 2);
        assert!(s.undo());
        assert_eq!(s.draft.step, 1);
        assert!(s.undo());
        assert!(!s.undo());
        assert_eq!(s.finish_game(Side::Red, Side::Blue), Err(DraftError::GameNotComplete));
        full_game(&db, &mut s, G1);
        s.finish_game(Side::Red, Side::Blue).unwrap();
        assert_eq!(s.game_number(), 2);
        // Game 2 of a Bo2 is the last one.
        let g2: Vec<&str> = vec![
            "Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", "Jhin", "Taliyah", "Lee Sin", "Ornn", "Rakan", "Renekton", "Kalista", "Lulu", "Varus", "Braum",
            "Alistar", "Kindred", "Viktor", "Aphelios",
        ];
        for n in g2 {
            s.apply(&db, db.lookup(n).unwrap()).unwrap_or_else(|e| panic!("{n}: {e}"));
        }
        assert_eq!(s.finish_game(Side::Blue, Side::Blue), Err(DraftError::SeriesOver));
    }

    #[test]
    fn a_saved_series_comes_back_exactly() {
        let db = ChampionDb::builtin();
        let mut s = Series::new(FearlessMode::Hard, 3, Side::Blue, Side::Blue);
        full_game(&db, &mut s, G1);
        s.finish_game(Side::Red, Side::Blue).unwrap();
        s.skip_ban().unwrap();
        s.apply(&db, db.lookup("Zed").unwrap()).unwrap();
        let json = serde_json::to_string(&s.save(&db)).unwrap();
        let mut r = Series::restore(&db, &serde_json::from_str(&json).unwrap()).unwrap();
        assert_eq!(r.save(&db), s.save(&db));
        assert_eq!((r.game_number(), r.us_side, r.draft.step), (2, Side::Red, 2));
        assert_eq!(r.locks(), s.locks());
        assert_eq!(r.history(), s.history());
        // Undo works on the restored game, too.
        assert!(r.undo() && r.undo() && !r.undo());
    }

    #[test]
    fn the_draft_order_belongs_to_the_game_and_is_saved() {
        let db = ChampionDb::builtin();
        let mut s = Series::new(FearlessMode::Hard, 3, Side::Blue, Side::Red);
        assert_eq!(s.us_turn(), Some(false), "we are blue, red drafts first");
        full_game(&db, &mut s, G1);
        assert_eq!(s.draft.picks(Side::Red)[0], db.lookup("Caitlyn").unwrap());
        s.finish_game(Side::Red, Side::Red).unwrap();
        assert_eq!(s.us_turn(), Some(true));
        s.apply(&db, db.lookup("Zed").unwrap()).unwrap();
        s.undo();
        assert_eq!(s.us_turn(), Some(true), "undo keeps the order");
        let saved = serde_json::to_value(s.save(&db)).unwrap();
        assert_eq!(Series::restore(&db, &serde_json::from_value(saved.clone()).unwrap()).unwrap().first, Side::Red);
        let mut old = saved;
        old.as_object_mut().unwrap().remove("first");
        assert_eq!(Series::restore(&db, &serde_json::from_value(old).unwrap()).unwrap().first, Side::Blue);
    }

    #[test]
    fn a_draft_survives_a_table_that_knows_fewer_roles() {
        let mut db = ChampionDb::builtin();
        let brand = db.lookup("Brand").unwrap();
        db.add_roles(brand, 1 << Role::Jungle.index());
        let mut s = Series::new(FearlessMode::Off, 1, Side::Blue, Side::Blue);
        for _ in 0..6 {
            s.skip_ban().unwrap();
        }
        // Blue: Brand (jungle), then Syndra (mid) and Alistar (support) around red's picks.
        for n in ["Brand", "Ornn", "Vi", "Syndra", "Alistar", "Jinx"] {
            s.apply(&db, db.lookup(n).unwrap()).unwrap_or_else(|e| panic!("{n}: {e}"));
        }
        let plain = ChampionDb::builtin();
        let r = Series::restore(&plain, &s.save(&db)).unwrap();
        assert_eq!(r.save(&plain), s.save(&db));
    }

    #[test]
    fn finished_games_of_a_save_obey_the_rules() {
        let db = ChampionDb::builtin();
        let names = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let one = SavedGame { us_side: Side::Blue, us_picks: names(&["Ornn", "Vi", "Ahri", "Jinx", "Lulu"]), them_picks: names(&["Gnar", "Sejuani", "Azir", "Kai'Sa", "Rell"]), us_bans: names(&["Yone"]), them_bans: vec![] };
        // The second game swaps the teams' champions.
        let two = SavedGame { us_picks: one.them_picks.clone(), them_picks: one.us_picks.clone(), ..one.clone() };
        let load = |mode, games: &[&SavedGame]| Series::restore(&db, &SavedSeries { mode, best_of: 5, us_side: Side::Blue, first: Side::Blue, games: games.iter().map(|g| (*g).clone()).collect(), moves: vec![] });
        assert!(load(FearlessMode::Hard, &[&one]).is_ok());
        assert!(load(FearlessMode::Hard, &[&one, &two]).unwrap_err().contains("already played"));
        assert!(load(FearlessMode::Soft, &[&one, &two]).is_ok(), "a team may play what the other has played");
        // Each team on its own: one champion played again, nine new ones.
        let fresh = SavedGame { us_picks: names(&["Jax", "Lee Sin", "Orianna", "Xayah", "Rakan"]), them_picks: names(&["Shen", "Viego", "Syndra", "Aphelios", "Thresh"]), ..one.clone() };
        assert!(load(FearlessMode::Hard, &[&one, &fresh]).is_ok());
        let again = |us: bool| {
            let mut g = fresh.clone();
            if us { g.us_picks[0] = "Ornn".into() } else { g.them_picks[0] = "Gnar".into() }
            g
        };
        for mode in [FearlessMode::Soft, FearlessMode::Hard] {
            assert!(load(mode, &[&one, &again(true)]).unwrap_err().contains("Ornn"));
            assert!(load(mode, &[&one, &again(false)]).unwrap_err().contains("Gnar"));
        }
        assert!(load(FearlessMode::Off, &[&one, &one]).is_ok());
        let banned = SavedGame { them_bans: names(&["Ahri"]), ..one.clone() };
        let twice = SavedGame { them_bans: names(&["Yone"]), ..one.clone() };
        for g in [&banned, &twice] {
            assert!(load(FearlessMode::Off, &[g]).unwrap_err().contains("impossible bans"));
        }
    }

    #[test]
    fn a_damaged_save_is_refused() {
        let db = ChampionDb::builtin();
        let mut s = Series::new(FearlessMode::Hard, 3, Side::Blue, Side::Blue);
        full_game(&db, &mut s, G1);
        s.finish_game(Side::Blue, Side::Blue).unwrap();
        let good = s.save(&db);
        let bad = |f: &dyn Fn(&mut SavedSeries)| {
            let mut x = good.clone();
            f(&mut x);
            Series::restore(&db, &x).expect_err("must be refused")
        };
        assert!(bad(&|x| x.moves = vec![Some("Nobody".into())]).contains("unknown champion"));
        assert!(bad(&|x| x.moves = vec![Some("Zed".into()), Some("Zed".into())]).contains("Zed"), "banned twice");
        assert!(bad(&|x| x.best_of = 1).contains("best of 1"));
        assert!(bad(&|x| x.games[0].us_picks.truncate(4)).contains("ten different picks"));
        assert!(bad(&|x| x.games[0].us_picks[0] = x.games[0].them_picks[0].clone()).contains("ten different picks"));
        // Champions locked by game 1 cannot be picked in game 2.
        let locked = good.games[0].us_picks[0].clone();
        let mut moves = vec![None; 6];
        moves.push(Some(locked));
        assert!(!bad(&|x| x.moves = moves.clone()).is_empty());
    }
}
