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

/// Standard pro draft: 3 bans each, 3 picks (B R R B B R), 2 bans each (red first), 2 picks (R B B R).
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
    /// The pick leaves no way to assign five distinct roles.
    RoleConflict,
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
        DraftState { step: 0, seq: [NO_BAN; 20], bans: [ChampSet::EMPTY; 2], picks: [ChampSet::EMPTY; 2], locked, pick_list: [[0; 5]; 2], pick_n: [0; 2] }
    }
    pub fn current(&self) -> Option<(Side, Action)> {
        PRO_ORDER.get(self.step as usize).copied()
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
        (0..self.step as usize).filter(|&i| PRO_ORDER[i] == (side, Ban)).map(|i| self.seq[i]).collect()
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

    /// Like [`apply`](Self::apply) but also rejects picks that make role assignment impossible —
    /// unless *no* available champion would keep roles assignable. Roles are ARGUS' heuristic,
    /// not a game rule, so they must never deadlock a draft (e.g. a trimmed champion table late in
    /// a Fearless Bo5); the composition report then shows `role_conflict`.
    pub fn apply_checked(&mut self, db: &ChampionDb, id: ChampId) -> Result<(), DraftError> {
        if id as usize >= db.len() {
            return Err(DraftError::UnknownChampion);
        }
        if let Some((side, Pick)) = self.current() {
            let mut masks: Vec<u8> = self.picks(side).iter().map(|&c| db.role_mask(c)).collect();
            masks.push(db.role_mask(id));
            if assign_roles(&masks).is_none() {
                let last = masks.len() - 1;
                let any_feasible = self.pickable(side, db.all()).iter().any(|c| {
                    masks[last] = db.role_mask(c);
                    assign_roles(&masks).is_some()
                });
                if any_feasible {
                    return Err(DraftError::RoleConflict);
                }
            }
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
        let (side, action) = PRO_ORDER[self.step as usize];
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
        // Blue: a second bot-only champion cannot fit five roles.
        assert_eq!(d.apply_checked(&db, id("Aphelios")), Err(DraftError::RoleConflict));
        d.apply_checked(&db, id("Ornn")).unwrap();
        assert_eq!(d.picks(Side::Blue), &[id("Caitlyn"), id("Ornn")]);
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
    fn roles_never_deadlock_a_draft() {
        // Only two supports exist and both get banned: blue's 5th pick must still be allowed.
        let csv = "A,T,5,0,1,1,1,1,1
B,J,5,0,1,1,1,1,1
C,M,0,5,1,1,1,1,1
D,B,5,0,1,1,1,1,1
E,S,0,1,1,1,1,1,1
F,S,0,1,1,1,1,1,1
                   G,T,5,0,1,1,1,1,1
H,J,5,0,1,1,1,1,1
I,M,0,5,1,1,1,1,1
J,B,5,0,1,1,1,1,1
K,TJMB,3,3,1,1,1,1,1
L,TJMB,3,3,1,1,1,1,1
                   M,T,5,0,1,1,1,1,1
N,J,5,0,1,1,1,1,1
O,M,0,5,1,1,1,1,1
P,B,5,0,1,1,1,1,1
Q,T,5,0,1,1,1,1,1
R,J,5,0,1,1,1,1,1
S,M,0,5,1,1,1,1,1
T,B,5,0,1,1,1,1,1
U,T,5,0,1,1,1,1,1";
        let db = ChampionDb::from_csv(csv).unwrap();
        let id = |n: &str| db.lookup(n).unwrap();
        let mut d = DraftState::new([ChampSet::EMPTY; 2]);
        for n in ["E", "F", "K", "L", "M", "N"] {
            d.apply_checked(&db, id(n)).unwrap(); // bans: both supports gone
        }
        for n in ["A", "G", "H", "B", "C", "I"] {
            d.apply_checked(&db, id(n)).unwrap();
        }
        for n in ["O", "P", "Q", "R"] {
            d.apply_checked(&db, id(n)).unwrap();
        }
        d.apply_checked(&db, id("J")).unwrap(); // red 4th
        d.apply_checked(&db, id("D")).unwrap(); // blue 4th: top, jungle, mid, bot taken
        // Blue's 5th pick has no support available: anything pickable must be accepted.
        d.apply_checked(&db, id("S")).unwrap();
        assert_eq!(d.picks(Side::Blue).len(), 5);
        // While a feasible alternative exists, an infeasible pick is still refused.
        let mut e = DraftState::new([ChampSet::EMPTY; 2]);
        for n in ["K", "L", "M", "N", "O", "P", "A"] {
            e.apply_checked(&db, id(n)).unwrap();
        }
        for n in ["B", "C"] {
            e.apply_checked(&db, id(n)).unwrap();
        }
        assert_eq!(e.apply_checked(&db, id("G")), Err(DraftError::RoleConflict));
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
