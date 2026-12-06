//! DraftCore — Fearless draft state as bitmasks, composition scoring and
//! beam-limited alpha-beta search for ban/pick recommendations.

pub mod champions;
pub mod champset;
pub mod draft;
pub mod eval;
pub mod search;
pub mod series;

pub use champions::{Champion, ChampionDb};
pub use champset::{ChampId, ChampSet};
pub use draft::{Action, DraftError, DraftState, PRO_ORDER};
pub use eval::{OpponentTendency, TeamContext, Weights};
pub use search::{SearchConfig, SearchResult, recommend};
pub use series::{FearlessMode, Series};
