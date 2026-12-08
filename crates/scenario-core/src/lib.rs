//! ScenarioCore — strategic plans, a Monte-Carlo plan-comparison model and data-driven plan suggestions.

pub mod plan;
pub mod scene;
pub mod sim;
pub mod suggest;

pub use plan::Plan;
pub use sim::{Comp, NOTICEABLE, Opponent, Place, SimInput, SimResult, Suggestion, Traits, sensitivity, simulate};
