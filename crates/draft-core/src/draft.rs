//! Tournament draft state (20 steps) as a `Copy` value — cheap to clone in search.

use crate::champions::ChampionDb;
use crate::champset::{ChampId, ChampSet};
use argus_domain::Side;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Ban,
    Pick,
}

use Action::*;
use Side::*;

/// Standard pro draft: 3 bans each, 3 picks (B R R B B R), 2 bans each (red first), 2 picks (R B B R). Written for a game in which
/// blue drafts first. Since 2026 side and draft order are chosen separately ("First Selection"): see [`DraftState::first`].
pub const PRO_ORDER: [(Side, Action); 20] = [
    (Blue, Ban), (Red, Ban), (Blue, Ban), (Red, Ban), (Blue, Ban), (Red, Ban),
    (Blue, Pick), (Red, Pick), (Red, Pick), (Blue, Pick), (Blue, Pick), (Red, Pick),
    (Red, Ban), (Blue, Ban), (Red, Ban), (Blue, Ban),
    (Red, Pick), (Blue, Pick), (Blue, Pick), (Red, Pick),
];

/// Recorded in the sequence for a skipped ban.
pub const NO_BAN: ChampId = 255;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "error", rename_all = "snake_case")]
pub enum DraftError {
    DraftComplete,
    AlreadyBanned,
    AlreadyPicked,
    /// Fearless: used earlier in the series by the given side.
    Locked { side: Side },
    NotABanTurn,
    UnknownChampion,
    GameNotComplete,
    SeriesOver,
}

impl std::fmt::Display for DraftError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DraftState {
    /// The side that bans and picks first.
    pub first: Side,
    pub step: u8,
    pub seq: [ChampId; 20],
    pub bans: [ChampSet; 2],
    pub picks: [ChampSet; 2],
    /// Fearless locks per side (indexed by [`Side::index`]).
    pub locked: [ChampSet; 2],
    pick_list: [[ChampId; 5]; 2],
    pick_n: [u8; 2],
}

impl DraftState {
    pub fn new(locked: [ChampSet; 2]) -> DraftState {
        DraftState { first: Blue, step: 0, seq: [NO_BAN; 20], bans: [ChampSet::EMPTY; 2], picks: [ChampSet::EMPTY; 2], locked, pick_list: [[0; 5]; 2], pick_n: [0; 2] }
    }
    /// The same draft, opened by the given side.
    pub fn starting(self, first: Side) -> DraftState {
        DraftState { first, ..self }
    }
    /// Who does what in step `i` (below 20).
    #[inline]
    pub fn turn(&self, i: usize) -> (Side, Action) {
        let (side, action) = PRO_ORDER[i];
        (if self.first == Blue { side } else { side.other() }, action)
    }
    pub fn current(&self) -> Option<(Side, Action)> {
        (!self.is_complete()).then(|| self.turn(self.step as usize))
    }
    pub fn is_complete(&self) -> bool {
        self.step as usize >= PRO_ORDER.len()
    }
    pub fn taken(&self) -> ChampSet {
        self.bans[0] | self.bans[1] | self.picks[0] | self.picks[1]
    }
    pub fn pickable(&self, side: Side, all: ChampSet) -> ChampSet {
        all - self.taken() - self.locked[side.index()]
    }
    /// A champion locked for *both* sides cannot be picked by anyone, so banning it is meaningless.
    pub fn bannable(&self, all: ChampSet) -> ChampSet {
        all - self.taken() - (self.locked[0] & self.locked[1])
    }
    pub fn picks(&self, side: Side) -> &[ChampId] {
        let i = side.index();
        &self.pick_list[i][..self.pick_n[i] as usize]
    }
    pub fn bans_of(&self, side: Side) -> Vec<ChampId> {
        (0..self.step as usize).filter(|&i| self.turn(i) == (side, Ban)).map(|i| self.seq[i]).collect()
    }

    /// Validates availability (not roles) and advances.
    pub fn apply(&mut self, id: ChampId) -> Result<(), DraftError> {
        let (side, action) = self.current().ok_or(DraftError::DraftComplete)?;
        if self.bans[0].contains(id) || self.bans[1].contains(id) {
            return Err(DraftError::AlreadyBanned);
        }
        if self.picks[0].contains(id) || self.picks[1].contains(id) {
            return Err(DraftError::AlreadyPicked);
        }
        match action {
            Ban if self.locked[0].contains(id) && self.locked[1].contains(id) => return Err(DraftError::Locked { side }),
            Pick if self.locked[side.index()].contains(id) => return Err(DraftError::Locked { side }),
            _ => {}
        }
        self.apply_unchecked(id);
        Ok(())
    }

    /// [`apply`](Self::apply) for input from outside. Roles never stand in the way: they are the table's opinion, not a rule of the
    /// game, and a coach who follows a real draft must be able to enter it (5 % of the professional ones did not fit the table).
    /// The composition report shows `role_conflict` instead, and the search suggests champions that fit.
    pub fn apply_checked(&mut self, db: &ChampionDb, id: ChampId) -> Result<(), DraftError> {
        if id as usize >= db.len() {
            return Err(DraftError::UnknownChampion);
        }
        self.apply(id)
    }

    pub fn skip_ban(&mut self) -> Result<(), DraftError> {
        match self.current() {
            Some((_, Ban)) => {
                self.seq[self.step as usize] = NO_BAN;
                self.step += 1;
                Ok(())
            }
            Some(_) => Err(DraftError::NotABanTurn),
            None => Err(DraftError::DraftComplete),
        }
    }

    /// Search hot path: caller guarantees legality.
    #[inline]
    pub fn apply_unchecked(&mut self, id: ChampId) {
        let (side, action) = self.turn(self.step as usize);
        let i = side.index();
        match action {
            Ban => self.bans[i].insert(id),
            Pick => {
                self.picks[i].insert(id);
                self.pick_list[i][self.pick_n[i] as usize] = id;
                self.pick_n[i] += 1;
            }
        }
        self.seq[self.step as usize] = id;
        self.step += 1;
    }
}

/// Assigns each pick (given as a role bitmask) a distinct role.
/// Returns the role index per pick, or `None` if impossible.
pub fn assign_roles(masks: &[u8]) -> Option<[u8; 5]> {
    fn dfs(masks: &[u8], i: usize, used: u8, out: &mut [u8; 5]) -> bool {
        if i == masks.len() {
            return true;
        }
        let mut free = masks[i] & !used & 0b1_1111;
        while free != 0 {
            let r = free.trailing_zeros() as u8;
            free &= free - 1;
            out[i] = r;
            if dfs(masks, i + 1, used | (1 << r), out) {
                return true;
            }
        }
        false
    }
    if masks.len() > 5 {
        return None;
    }
    let mut out = [0u8; 5];
    dfs(masks, 0, 0, &mut out).then_some(out)
}

/// The likeliest distinct roles of up to five picks, and whether the table knows every champion in its role. If it does not (a
/// professional surprise, a second bot laner), somebody is put where nobody expects them.
pub fn likely_roles(db: &ChampionDb, picks: &[ChampId]) -> ([u8; 5], bool) {
    fn dfs(db: &ChampionDb, picks: &[ChampId], any: bool, used: u8, sum: f32, now: &mut [u8; 5], best: &mut (f32, [u8; 5])) {
        let i = used.count_ones() as usize;
        if i == picks.len() {
            if sum > best.0 {
                *best = (sum, *now);
            }
            return;
        }
        let c = db.get(picks[i]);
        for r in 0..5u8 {
            if used & (1 << r) == 0 && (any || c.roles & (1 << r) != 0) {
                now[i] = r;
                dfs(db, picks, any, used | (1 << r), sum + c.likely[r as usize], now, best);
            }
        }
    }
    let picks = &picks[..picks.len().min(5)];
    for any in [false, true] {
        let mut best = (f32::NEG_INFINITY, [0; 5]);
        dfs(db, picks, any, 0, 0.0, &mut [0; 5], &mut best);
        if best.0 > f32::NEG_INFINITY {
            return (best.1, !any);
        }
    }
    ([0, 1, 2, 3, 4], false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn order_is_balanced() {
        for side in Side::BOTH {
            for action in [Ban, Pick] {
                assert_eq!(PRO_ORDER.iter().filter(|&&s| s == (side, action)).count(), 5);
            }
        }
    }

    #[test]
    fn availability_rules() {
        let db = ChampionDb::builtin();
        let id = |n: &str| db.lookup(n).unwrap();
        let mut locked = [ChampSet::EMPTY; 2];
        locked[0].insert(id("Azir")); // soft fearless: only blue used Azir
        let mut d = DraftState::new(locked);
        d.apply(id("Azir")).unwrap(); // blue may still ban it (red could pick it)
        assert_eq!(d.apply(id("Azir")), Err(DraftError::AlreadyBanned));
        for n in ["Rell", "Vi", "Jinx", "Orianna"] {
            d.apply(id(n)).unwrap();
        }
        d.skip_ban().unwrap();
        assert_eq!(d.bans_of(Side::Red), vec![id("Rell"), id("Jinx"), NO_BAN]);
        assert_eq!(d.skip_ban(), Err(DraftError::NotABanTurn));
        // Blue first pick.
        d.apply_checked(&db, id("Caitlyn")).unwrap();
        assert_eq!(d.apply(id("Caitlyn")), Err(DraftError::AlreadyPicked));
        // Red picks two.
        d.apply_checked(&db, id("Ahri")).unwrap();
        d.apply_checked(&db, id("Sejuani")).unwrap();
        // Blue: a second bot laner is unusual, but nothing forbids it.
        d.apply_checked(&db, id("Aphelios")).unwrap();
        assert_eq!(d.picks(Side::Blue), &[id("Caitlyn"), id("Aphelios")]);
        assert_eq!(d.apply_checked(&db, 254), Err(DraftError::UnknownChampion));
    }

    #[test]
    fn either_side_can_draft_first() {
        let db = ChampionDb::builtin();
        for first in Side::BOTH {
            let mut d = DraftState::new([ChampSet::EMPTY; 2]).starting(first);
            let mut sides = Vec::new();
            for c in 0..20 {
                sides.push(d.current().unwrap().0 == first);
                d.apply_checked(&db, c).unwrap();
            }
            assert!(d.is_complete() && d.current().is_none());
            let t = true;
            let f = false;
            assert_eq!(sides, [t, f, t, f, t, f, t, f, f, t, t, f, f, t, f, t, f, t, t, f]);
            assert_eq!(d.picks(first), &[6, 9, 10, 17, 18], "the first side has the first pick and not the last");
            assert_eq!(d.bans_of(first.other()), &[1, 3, 5, 12, 14]);
        }
    }

    #[test]
    fn the_likeliest_roles_are_chosen() {
        let mut db = ChampionDb::builtin();
        let ids = |db: &ChampionDb, names: [&str; 5]| names.map(|n| db.lookup(n).unwrap());
        let comp = ids(&db, ["Pantheon", "Corki", "Nami", "Taliyah", "Jayce"]);
        // What professionals play them as in 2026: jungle, bot, support, mid, top.
        for (c, games) in comp.iter().zip([[2, 40, 1, 0, 9], [0, 0, 8, 60, 0], [0, 0, 0, 0, 50], [0, 6, 70, 1, 0], [40, 8, 9, 0, 0]]) {
            db.learn_roles(*c, games);
        }
        assert_eq!(likely_roles(&db, &comp), ([1, 3, 4, 2, 0], true));
        // Taliyah bot next to a mid laner is not in the table: Annie stays mid or goes support, everybody has a role.
        let odd = ids(&db, ["Annie", "Taliyah", "Nami", "Ornn", "Vi"]);
        let (roles, known) = likely_roles(&db, &odd);
        assert_eq!((roles[2..].to_vec(), known), (vec![4, 0, 1], false));
        let mut all = roles;
        all.sort();
        assert_eq!(all, [0, 1, 2, 3, 4]);
        // Without statistics the first role of the table counts.
        let plain = ChampionDb::builtin();
        assert_eq!(likely_roles(&plain, &[plain.lookup("Brand").unwrap()]).0[0], 4);
    }

    #[test]
    fn hard_lock_blocks_bans_and_picks() {
        let db = ChampionDb::builtin();
        let ahri = db.lookup("Ahri").unwrap();
        let both: ChampSet = [ahri].into_iter().collect();
        let mut d = DraftState::new([both, both]);
        assert_eq!(d.apply(ahri), Err(DraftError::Locked { side: Side::Blue }));
        assert!(!d.bannable(db.all()).contains(ahri));
        assert!(!d.pickable(Side::Red, db.all()).contains(ahri));
    }

    #[test]
    fn role_assignment() {
        let t = 1 << 0;
        let j = 1 << 1;
        let m = 1 << 2;
        let b = 1 << 3;
        let s = 1 << 4;
        assert!(assign_roles(&[t | m, t]).is_some());
        assert_eq!(assign_roles(&[t | m, t]).unwrap()[..2], [2, 0]);
        assert!(assign_roles(&[b, b]).is_none());
        assert!(assign_roles(&[t, j, m, b, s]).is_some());
        assert!(assign_roles(&[t | j, t | j, t | j]).is_none());
    }
}
