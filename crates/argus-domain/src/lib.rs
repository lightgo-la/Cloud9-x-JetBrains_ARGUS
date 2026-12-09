//! Common domain model shared by MacroCore and DraftCore: identifiers,
//! timestamps, map geometry and the normalised match timeline.

pub mod adapter;
pub mod geo;
pub mod terrain;
pub mod model;
pub mod rules;

/// What the champion table rates, in the order of its columns: the draft and the simulator read the same arrays.
pub mod attrs {
    pub const ATTR_NAMES: [&str; 7] = ["phys", "magic", "tank", "cc", "clear", "side", "early"];
    pub const PHYS: usize = 0;
    pub const MAGIC: usize = 1;
    pub const TANK: usize = 2;
    pub const CC: usize = 3;
    pub const CLEAR: usize = 4;
    pub const SIDE: usize = 5;
    pub const EARLY: usize = 6;
}

pub use geo::*;
pub use model::*;
