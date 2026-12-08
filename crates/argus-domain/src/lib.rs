//! Common domain model shared by MacroCore and DraftCore: identifiers,
//! timestamps, map geometry and the normalised match timeline.

pub mod adapter;
pub mod geo;
pub mod terrain;
pub mod model;
pub mod rules;

pub use geo::*;
pub use model::*;
