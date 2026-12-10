//! Beam-limited alpha-beta minimax over the remaining draft steps.
//!
//! Blue maximises `score(blue) - score(red)`, red minimises it. At every
//! node only the `beam` most promising moves (by immediate score delta) are
//! expanded; a ban is valued by how much it denies the *opponent*.

use crate::champions::ChampionDb;
use crate::champset::ChampId;
use crate::draft::{Action, DraftState, assign_roles, likely_roles};
use crate::eval::{TeamContext, score};
use argus_domain::Side;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct SearchConfig {
    /// Plies to look ahead, including the move being recommended.
    pub depth: u8,
    /// Moves expanded per inner node.
    pub beam: u8,
    /// Candidates evaluated (and returned) at the root.
    pub root_width: u8,
}

impl Default for SearchConfig {
    fn default() -> Self {
        SearchConfig { depth: 4, beam: 6, root_width: 12 }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Recommendation {
    pub champ: ChampId,
    /// Minimax value from the acting side's perspective (own score − opponent score).
    pub value: f32,
    /// One-ply score gain (for bans: the opponent's gain that is denied).
    pub immediate: f32,
    /// Expected continuation (principal variation) after this move.
    pub line: Vec<ChampId>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SearchResult {
    pub side: Side,
    pub action: Action,
    pub recs: Vec<Recommendation>,
    pub nodes: u64,
    pub leaves: u64,
    pub depth: u8,
}

const MAX_LINE: usize = 20;

#[derive(Clone, Copy)]
struct Line {
    ids: [ChampId; MAX_LINE],
    n: usize,
}

impl Line {
    const EMPTY: Line = Line { ids: [0; MAX_LINE], n: 0 };
    fn prepend(&self, id: ChampId) -> Line {
        let mut l = Line::EMPTY;
        l.ids[0] = id;
        let n = self.n.min(MAX_LINE - 1);
        l.ids[1..=n].copy_from_slice(&self.ids[..n]);
        l.n = n + 1;
        l
    }
}

pub struct Searcher<'a> {
    pub db: &'a ChampionDb,
    /// Indexed by [`Side::index`].
    pub ctx: [&'a TeamContext; 2],
    pub nodes: u64,
    pub leaves: u64,
    /// Disable pruning (tests compare against plain minimax).
    pub prune: bool,
    /// Give up (and say so in `aborted`) after this many nodes.
    pub limit: u64,
    pub aborted: bool,
}

impl<'a> Searcher<'a> {
    pub fn new(db: &'a ChampionDb, blue: &'a TeamContext, red: &'a TeamContext) -> Self {
        Searcher { db, ctx: [blue, red], nodes: 0, leaves: 0, prune: true, limit: u64::MAX, aborted: false }
    }

    fn team(&self, st: &DraftState, side: Side) -> f32 {
        score(self.db, st.picks(side), self.ctx[side.index()])
    }

    fn leaf(&mut self, st: &DraftState) -> f32 {
        self.leaves += 1;
        self.team(st, Side::Blue) - self.team(st, Side::Red)
    }

    /// Top-`k` moves for the side to act, best first, with their one-ply gain.
    pub fn candidates(&self, st: &DraftState, k: usize) -> Vec<(ChampId, f32)> {
        let Some((side, action)) = st.current() else { return Vec::new() };
        let (target, pool) = match action {
            Action::Pick => (side, st.pickable(side, self.db.all())),
            // A ban is worth what the opponent would have gained from the champion.
            Action::Ban => (side.other(), st.bannable(self.db.all()) & st.pickable(side.other(), self.db.all())),
        };
        let current = st.picks(target);
        if current.len() >= 5 {
            return pool.iter().take(k).map(|c| (c, 0.0)).collect();
        }
        let ctx = self.ctx[target.index()];
        let base = score(self.db, current, ctx);
        let mut buf = [0 as ChampId; 5];
        buf[..current.len()].copy_from_slice(current);
        let n = current.len() + 1;
        let mut masks = [0u8; 5];
        // A surprise among the picks so far keeps the role it seems to have; the next ones shall fit around it.
        let (seem, known) = likely_roles(self.db, current);
        for (i, &c) in current.iter().enumerate() {
            masks[i] = self.db.role_mask(c) | if known { 0 } else { 1 << seem[i] };
        }
        let fits = |c: ChampId, masks: &mut [u8; 5]| {
            masks[n - 1] = self.db.role_mask(c);
            assign_roles(&masks[..n]).is_some()
        };
        // Roles are checked directly (a score threshold stopped working once warning steps could
        // offset the role penalty — QC caught candidates without a role). When no available champion fits, every one is
        // allowed rather than none.
        let any_fit = pool.iter().any(|c| fits(c, &mut masks));
        let mut best: Vec<(ChampId, f32)> = Vec::with_capacity(k + 1);
        for c in pool.iter() {
            if any_fit && !fits(c, &mut masks) {
                continue;
            }
            buf[n - 1] = c;
            let gain = score(self.db, &buf[..n], ctx) - base;
            if best.len() < k || gain > best[best.len() - 1].1 {
                let at = best.partition_point(|&(_, g)| g >= gain);
                best.insert(at, (c, gain));
                best.truncate(k);
            }
        }
        best
    }

    /// Minimax value (blue perspective) of `st` searched `depth` plies with the given beam.
    pub fn value(&mut self, st: &DraftState, depth: u8, beam: usize) -> f32 {
        self.minimax(st, depth, f32::NEG_INFINITY, f32::INFINITY, beam).0
    }

    fn minimax(&mut self, st: &DraftState, depth: u8, mut alpha: f32, mut beta: f32, beam: usize) -> (f32, Line) {
        self.nodes += 1;
        self.aborted |= self.nodes > self.limit;
        if self.aborted {
            return (0.0, Line::EMPTY); // the caller throws the whole iteration away
        }
        if depth == 0 || st.is_complete() {
            return (self.leaf(st), Line::EMPTY);
        }
        let maximize = st.current().map(|(s, _)| s == Side::Blue).unwrap_or(true);
        let moves = self.candidates(st, beam);
        if moves.is_empty() {
            return (self.leaf(st), Line::EMPTY);
        }
        let mut best = if maximize { f32::NEG_INFINITY } else { f32::INFINITY };
        let mut best_line = Line::EMPTY;
        for (c, _) in moves {
            let mut child = *st;
            child.apply_unchecked(c);
            let (v, line) = self.minimax(&child, depth - 1, alpha, beta, beam);
            if (maximize && v > best) || (!maximize && v < best) {
                best = v;
                best_line = line.prepend(c);
            }
            if maximize {
                alpha = alpha.max(v);
            } else {
                beta = beta.min(v);
            }
            if self.prune && alpha >= beta {
                break;
            }
        }
        (best, best_line)
    }
}

/// About one second in a browser. The widest settings would take 17 s, with the page frozen.
pub const MAX_NODES: u64 = 250_000;
/// Cheap at any width, so it is searched without looking at the clock.
const SAFE_DEPTH: u8 = 3;

/// The deepest search up to `cfg.depth` that fits into [`MAX_NODES`]; `depth` of the result says how deep that was.
pub fn recommend(db: &ChampionDb, blue: &TeamContext, red: &TeamContext, st: &DraftState, cfg: SearchConfig) -> Option<SearchResult> {
    if cfg.depth <= SAFE_DEPTH {
        return search(db, blue, red, st, cfg, u64::MAX)?;
    }
    // Deeper step by step, keeping the last complete result. Every depth may use the whole budget: shared, the shallower depths would
    // take away what the deepest needs (in 5 of 120 heavy cases one level less than before). A depth costs several times the one before,
    // so all of them together stay within about twice the budget, as when the full depth was tried first.
    let mut best = search(db, blue, red, st, SearchConfig { depth: SAFE_DEPTH, ..cfg }, u64::MAX)??;
    for depth in SAFE_DEPTH + 1..=cfg.depth {
        match search(db, blue, red, st, SearchConfig { depth, ..cfg }, MAX_NODES)? {
            Some(r) => best = r,
            None => break,
        }
    }
    Some(best)
}

/// `None`: no move to make. `Some(None)`: more than `limit` nodes.
fn search(db: &ChampionDb, blue: &TeamContext, red: &TeamContext, st: &DraftState, cfg: SearchConfig, limit: u64) -> Option<Option<SearchResult>> {
    let (side, action) = st.current()?;
    let mut s = Searcher::new(db, blue, red);
    s.limit = limit;
    let roots = s.candidates(st, cfg.root_width.max(1) as usize);
    let sign = if side == Side::Blue { 1.0 } else { -1.0 };
    let mut recs = Vec::with_capacity(roots.len());
    for (c, immediate) in roots {
        let mut child = *st;
        child.apply_unchecked(c);
        // Full window per root move so every returned value is exact (not just a bound).
        let (v, line) = s.minimax(&child, cfg.depth.saturating_sub(1), f32::NEG_INFINITY, f32::INFINITY, cfg.beam.max(1) as usize);
        if s.aborted {
            return Some(None);
        }
        recs.push(Recommendation { champ: c, value: v * sign, immediate, line: line.ids[..line.n].to_vec() });
    }
    recs.sort_by(|a, b| b.value.total_cmp(&a.value).then(b.immediate.total_cmp(&a.immediate)));
    Some(Some(SearchResult { side, action, recs, nodes: s.nodes, leaves: s.leaves, depth: cfg.depth }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deepening must not cost depth: whatever fits into the budget on its own is reached. With one budget shared by all depths, this
    /// state (wide settings, after six picks) got depth 5 instead of 6.
    #[test]
    fn deepening_reaches_every_depth_that_fits_on_its_own() {
        let db = ChampionDb::builtin();
        let ctx = TeamContext::default();
        let mut st = DraftState::new([ChampSet::EMPTY; 2]);
        for _ in 0..6 {
            let c = Searcher::new(&db, &ctx, &ctx).candidates(&st, 1)[0].0;
            st.apply_unchecked(c);
        }
        let cfg = SearchConfig { depth: 6, beam: 16, root_width: 30 };
        let alone = (SAFE_DEPTH..=cfg.depth).rev().find(|&d| matches!(search(&db, &ctx, &ctx, &st, SearchConfig { depth: d, ..cfg }, MAX_NODES), Some(Some(_)))).unwrap();
        assert_eq!(recommend(&db, &ctx, &ctx, &st, cfg).unwrap().depth, alone);
    }
    use crate::champions::{EARLY, TANK};
    use crate::champset::ChampSet;
    use crate::eval::{OpponentTendency, weights_vs};

    fn play(db: &ChampionDb, st: &mut DraftState, names: &[&str]) {
        for n in names {
            st.apply_checked(db, db.lookup(n).unwrap()).unwrap_or_else(|e| panic!("{n}: {e}"));
        }
    }

    #[test]
    fn recommendations_are_legal_and_sorted() {
        let db = ChampionDb::builtin();
        let ctx = TeamContext::default();
        let mut st = DraftState::new([ChampSet::EMPTY; 2]);
        play(&db, &mut st, &["Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", "Caitlyn"]);
        let r = recommend(&db, &ctx, &ctx, &st, SearchConfig::default()).unwrap();
        assert_eq!((r.side, r.action), (Side::Red, Action::Pick));
        assert_eq!(r.recs.len(), 12);
        for w in r.recs.windows(2) {
            assert!(w[0].value >= w[1].value);
        }
        for rec in &r.recs {
            let mut s = st;
            s.apply_checked(&db, rec.champ).unwrap();
            assert!(rec.line.len() <= 3);
            for &next in &rec.line {
                s.apply_checked(&db, next).unwrap();
            }
        }
        assert!(r.nodes > 12);
    }

    #[test]
    fn fills_the_missing_frontline() {
        let db = ChampionDb::builtin();
        let ctx = TeamContext::default();
        let mut st = DraftState::new([ChampSet::EMPTY; 2]);
        // Blue has two squishy damage dealers by its second rotation.
        play(&db, &mut st, &["Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", "Caitlyn", "Ahri", "Graves", "Zed"]);
        let r = recommend(&db, &ctx, &ctx, &st, SearchConfig::default()).unwrap();
        assert_eq!(r.side, Side::Blue);
        let top = db.get(r.recs[0].champ);
        assert!(top.attrs[TANK] >= 3.0, "recommended {} (tank {})", top.name, top.attrs[TANK]);
    }

    #[test]
    fn alpha_beta_matches_plain_minimax() {
        let db = ChampionDb::builtin();
        let ctx = TeamContext::default();
        let (w, _) = weights_vs(&OpponentTendency { early_aggression: 0.8, split_131: 0.6, split_14: 0.1, gank_top: 0.7 });
        let wary = TeamContext { weights: w, comfort: vec![], ..Default::default() };
        let line = ["Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", "Caitlyn", "Ahri", "Graves", "K'Sante", "Nautilus", "Gnar", "Kalista", "Lulu", "Varus", "Braum", "Thresh"];
        let mut checked = 0;
        // Every position from the first pick onwards, both evaluation contexts, several beams.
        for upto in 6..=line.len() {
            let mut st = DraftState::new([ChampSet::EMPTY; 2]);
            play(&db, &mut st, &line[..upto]);
            for (blue, red) in [(&ctx, &ctx), (&wary, &ctx), (&ctx, &wary)] {
                for beam in [3usize, 5, 7] {
                    for depth in 1..=4u8 {
                        let mut a = Searcher::new(&db, blue, red);
                        let mut b = Searcher::new(&db, blue, red);
                        b.prune = false;
                        let (va, _) = a.minimax(&st, depth, f32::NEG_INFINITY, f32::INFINITY, beam);
                        let (vb, _) = b.minimax(&st, depth, f32::NEG_INFINITY, f32::INFINITY, beam);
                        assert!((va - vb).abs() < 1e-4, "step {upto} beam {beam} depth {depth}: {va} vs {vb}");
                        assert!(a.nodes <= b.nodes);
                        checked += 1;
                    }
                }
            }
        }
        assert_eq!(checked, 12 * 3 * 3 * 4);
    }

    #[test]
    fn bans_target_the_opponents_comfort_picks() {
        let db = ChampionDb::builtin();
        let neutral = TeamContext::default();
        let mut comfort = vec![0.0; db.len()];
        let lee = db.lookup("Lee Sin").unwrap();
        comfort[lee as usize] = 1.0;
        let red = TeamContext { weights: Default::default(), comfort, ..Default::default() };
        let st = DraftState::new([ChampSet::EMPTY; 2]);
        let r = recommend(&db, &neutral, &red, &st, SearchConfig::default()).unwrap();
        assert_eq!((r.side, r.action), (Side::Blue, Action::Ban));
        assert_eq!(r.recs[0].champ, lee, "top ban was {}", db.get(r.recs[0].champ).name);
    }

    #[test]
    fn opponent_aggression_shifts_recommendations_early() {
        let db = ChampionDb::builtin();
        let neutral = TeamContext::default();
        let (w, _) = weights_vs(&OpponentTendency { early_aggression: 1.0, ..Default::default() });
        let wary = TeamContext { weights: w, comfort: vec![], ..Default::default() };
        let mut st = DraftState::new([ChampSet::EMPTY; 2]);
        play(&db, &mut st, &["Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani"]);
        let early_avg = |ctx: &TeamContext| {
            let r = recommend(&db, ctx, &neutral, &st, SearchConfig::default()).unwrap();
            r.recs.iter().take(5).map(|x| db.get(x.champ).attrs[EARLY]).sum::<f32>() / 5.0
        };
        let (a, b) = (early_avg(&wary), early_avg(&neutral));
        assert!(a > b, "early avg with aggressive opponent {a} vs neutral {b}");
    }

    #[test]
    fn the_widest_settings_stay_within_the_budget() {
        let db = ChampionDb::builtin();
        let c = TeamContext::default();
        let mut st = DraftState::new([ChampSet::EMPTY; 2]);
        for _ in 0..6 {
            let first = recommend(&db, &c, &c, &st, SearchConfig { depth: 1, beam: 1, root_width: 1 }).unwrap().recs[0].champ;
            st.apply(first).unwrap();
        }
        let wide = recommend(&db, &c, &c, &st, SearchConfig { depth: 8, beam: 16, root_width: 30 }).unwrap();
        assert!(wide.depth >= 4 && wide.depth < 8, "{}", wide.depth);
        assert!(wide.nodes <= MAX_NODES && wide.recs.len() == 30);
        // What is returned is the exact result of the depth it names, and settings that fit are not cut.
        let same = recommend(&db, &c, &c, &st, SearchConfig { depth: wide.depth, beam: 16, root_width: 30 }).unwrap();
        assert!(same.recs.iter().zip(&wide.recs).all(|(a, b)| a.champ == b.champ && a.value == b.value));
        assert_eq!(recommend(&db, &c, &c, &st, SearchConfig { depth: 8, beam: 4, root_width: 8 }).unwrap().depth, 8);
    }
}
