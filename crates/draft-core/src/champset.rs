//! 192-bit champion set: the whole draft state is a handful of these,
//! so availability checks are a few AND/OR/NOT instructions.

use serde::{Serialize, Serializer};
use std::ops::{BitAnd, BitOr, Sub};

pub type ChampId = u8;
pub const MAX_CHAMPS: usize = 192;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Default, Debug)]
pub struct ChampSet(pub [u64; 3]);

impl ChampSet {
    pub const EMPTY: ChampSet = ChampSet([0; 3]);

    /// Ids `0..n`.
    pub fn first_n(n: usize) -> ChampSet {
        assert!(n <= MAX_CHAMPS);
        let mut s = ChampSet::EMPTY;
        for (i, w) in s.0.iter_mut().enumerate() {
            let lo = i * 64;
            *w = if n >= lo + 64 {
                u64::MAX
            } else if n > lo {
                (1u64 << (n - lo)) - 1
            } else {
                0
            };
        }
        s
    }
    #[inline]
    pub fn contains(&self, id: ChampId) -> bool {
        (self.0[id as usize >> 6] >> (id & 63)) & 1 == 1
    }
    #[inline]
    pub fn insert(&mut self, id: ChampId) {
        self.0[id as usize >> 6] |= 1 << (id & 63);
    }
    #[inline]
    pub fn remove(&mut self, id: ChampId) {
        self.0[id as usize >> 6] &= !(1 << (id & 63));
    }
    #[inline]
    pub fn with(mut self, id: ChampId) -> ChampSet {
        self.insert(id);
        self
    }
    pub fn len(&self) -> u32 {
        self.0.iter().map(|w| w.count_ones()).sum()
    }
    pub fn is_empty(&self) -> bool {
        self.0 == [0; 3]
    }
    pub fn iter(self) -> ChampIter {
        ChampIter { words: self.0, i: 0 }
    }
}

impl FromIterator<ChampId> for ChampSet {
    fn from_iter<I: IntoIterator<Item = ChampId>>(iter: I) -> Self {
        let mut s = ChampSet::EMPTY;
        for id in iter {
            s.insert(id);
        }
        s
    }
}

impl BitOr for ChampSet {
    type Output = ChampSet;
    fn bitor(self, o: ChampSet) -> ChampSet {
        ChampSet([self.0[0] | o.0[0], self.0[1] | o.0[1], self.0[2] | o.0[2]])
    }
}

impl BitAnd for ChampSet {
    type Output = ChampSet;
    fn bitand(self, o: ChampSet) -> ChampSet {
        ChampSet([self.0[0] & o.0[0], self.0[1] & o.0[1], self.0[2] & o.0[2]])
    }
}

/// Set difference (`a & !b`).
impl Sub for ChampSet {
    type Output = ChampSet;
    fn sub(self, o: ChampSet) -> ChampSet {
        ChampSet([self.0[0] & !o.0[0], self.0[1] & !o.0[1], self.0[2] & !o.0[2]])
    }
}

impl Serialize for ChampSet {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(self.iter())
    }
}

pub struct ChampIter {
    words: [u64; 3],
    i: usize,
}

impl Iterator for ChampIter {
    type Item = ChampId;
    #[inline]
    fn next(&mut self) -> Option<ChampId> {
        while self.i < 3 {
            let w = self.words[self.i];
            if w != 0 {
                self.words[self.i] = w & (w - 1);
                return Some((self.i * 64 + w.trailing_zeros() as usize) as ChampId);
            }
            self.i += 1;
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_ops() {
        let all = ChampSet::first_n(172);
        assert_eq!(all.len(), 172);
        assert!(all.contains(171) && !all.contains(172));
        assert_eq!(ChampSet::first_n(64).0, [u64::MAX, 0, 0]);
        let a: ChampSet = [1, 63, 64, 130, 191].into_iter().collect();
        assert_eq!(a.iter().collect::<Vec<_>>(), vec![1, 63, 64, 130, 191]);
        let b: ChampSet = [63, 130].into_iter().collect();
        assert_eq!((a - b).iter().collect::<Vec<_>>(), vec![1, 64, 191]);
        assert_eq!((a & b), b);
        assert_eq!((a | b), a);
        let mut c = a;
        c.remove(64);
        assert_eq!(c.len(), 4);
        assert_eq!(serde_json::to_string(&b).unwrap(), "[63,130]");
    }
}
