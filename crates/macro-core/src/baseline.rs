//! How a team compares with the professional teams of its season.
//!
//! Raw shares say little: 9 % of snapshots in a 1-3-1 is a lot (the average is 6 %), and a difference seen in
//! ten games may be luck. So every figure is placed on the distribution of teams, after it was pulled
//! towards the average by as much as the figure fluctuates from game to game.
//!
//! The constants are aggregates over all teams with 16+ games in the GRID hackathon data (2025: 36 teams, 2026: 18
//! teams); `argus-qa grid` recomputes and checks them. Deliberately missing: the lane of the first gank. Its
//! split-half correlation is zero — no professional team has a "gank top" habit a draft could answer.

use serde::Serialize;

#[derive(Clone, Copy, Debug)]
pub struct Norm {
    pub mean: f32,
    /// Standard deviation between teams, without the noise of finitely many games.
    pub sd: f32,
    /// Reliability of a single game (intraclass correlation).
    pub rho: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Trait {
    TopsideStart,
    EnemyJungle,
    EarlyKills,
    ObjectiveVision,
    SideLanes,
    OneThreeOne,
    OneFour,
    Grouped,
}

impl Trait {
    pub const ALL: [Trait; 8] = [Trait::TopsideStart, Trait::EnemyJungle, Trait::EarlyKills, Trait::ObjectiveVision, Trait::SideLanes, Trait::OneThreeOne, Trait::OneFour, Trait::Grouped];
}

#[derive(Clone, Copy, Debug)]
pub struct Baseline {
    pub season: u16,
    /// In the order of [`Trait::ALL`].
    pub norms: [Norm; 8],
}

const fn n(mean: f32, sd: f32, rho: f32) -> Norm {
    Norm { mean, sd, rho }
}

// BASELINES-BEGIN (argus-qa grid)
pub const BASELINE_2025: Baseline = Baseline { season: 2025, norms: [n(0.551, 0.0567, 0.012), n(0.078, 0.0145, 0.076), n(3.097, 0.2886, 0.017), n(1.333, 0.1306, 0.125), n(0.188, 0.0142, 0.099), n(0.061, 0.0116, 0.052), n(0.198, 0.0143, 0.020), n(0.537, 0.0318, 0.043)] };
pub const BASELINE_2026: Baseline = Baseline { season: 2026, norms: [n(0.737, 0.0883, 0.033), n(0.079, 0.0106, 0.032), n(3.210, 0.3113, 0.021), n(0.864, 0.1206, 0.137), n(0.195, 0.0145, 0.039), n(0.077, 0.0159, 0.047), n(0.212, 0.0177, 0.061), n(0.512, 0.0321, 0.081)] };
// BASELINES-END

impl Baseline {
    /// `None` for an unknown patch: synthetic games have no league to be compared with.
    pub fn for_patch(patch: &str) -> Option<&'static Baseline> {
        let major: u32 = patch.split('.').next()?.parse().ok()?;
        match if major > 20 { major - 10 } else { major } {
            16 => Some(&BASELINE_2026),
            15 => Some(&BASELINE_2025),
            _ => None,
        }
    }

    pub fn norm(&self, t: Trait) -> &Norm {
        &self.norms[Trait::ALL.iter().position(|x| *x == t).unwrap_or(0)]
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Place {
    pub code: Trait,
    pub value: f32,
    pub league_mean: f32,
    /// Best guess of the team's true distance from the average, in standard deviations between teams.
    pub z: f32,
    /// Share of professional teams below that, 0..1.
    pub percentile: f32,
    /// 0..1: how much of the observed difference counts after this many games.
    pub certainty: f32,
}

impl Norm {
    pub fn place(&self, code: Trait, value: f32, games: usize) -> Place {
        Place::among(code, value, &[(self, games, value)]).unwrap_or(Place { code, value, league_mean: self.mean, z: 0.0, percentile: 0.5, certainty: 0.0 })
    }
}

impl Place {
    /// Games of several seasons: `parts` are each season's norm, number of games and the team's figure in them; `value` is the figure
    /// over all games. The distances from each season's average are averaged, not the figures.
    pub fn among(code: Trait, value: f32, parts: &[(&Norm, usize, f32)]) -> Option<Place> {
        let n = parts.iter().map(|p| p.1).sum::<usize>() as f32;
        if n == 0.0 {
            return None;
        }
        let mean = |f: &dyn Fn(&Norm, f32) -> f32| parts.iter().map(|(norm, games, v)| *games as f32 * f(norm, *v)).sum::<f32>() / n;
        let rho = mean(&|norm, _| norm.rho);
        let certainty = n * rho / (1.0 + (n - 1.0).max(0.0) * rho);
        let z = (certainty * mean(&|norm, v| (v - norm.mean) / norm.sd.max(1e-6))).clamp(-4.0, 4.0);
        Some(Place { code, value, league_mean: mean(&|norm, _| norm.mean), z, percentile: normal_cdf(z), certainty })
    }
}

/// Logistic approximation of the normal distribution (error below 0.01).
fn normal_cdf(z: f32) -> f32 {
    1.0 / (1.0 + (-(0.07056 * z * z * z + 1.5976 * z)).exp())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn few_games_say_little() {
        let norm = n(0.10, 0.02, 0.05);
        let few = norm.place(Trait::EnemyJungle, 0.14, 3);
        let many = norm.place(Trait::EnemyJungle, 0.14, 60);
        assert!(few.z > 0.0 && few.z < 0.4, "{few:?}");
        assert!(many.z > 1.4 && many.z < 2.0, "{many:?}");
        assert!(many.percentile > 0.9 && few.percentile < 0.65);
        let avg = norm.place(Trait::EnemyJungle, 0.10, 60);
        assert!((avg.percentile - 0.5).abs() < 1e-3 && avg.z == 0.0);
    }

    #[test]
    fn every_season_is_held_against_its_own_average() {
        // Wards fell from 1.33 to 0.86 a game: a team that was average in both years is average, whatever the mixed figure says.
        let (a, b) = (BASELINE_2025.norm(Trait::ObjectiveVision), BASELINE_2026.norm(Trait::ObjectiveVision));
        let mixed = (8.0 * a.mean + 32.0 * b.mean) / 40.0;
        let p = Place::among(Trait::ObjectiveVision, mixed, &[(a, 8, a.mean), (b, 32, b.mean)]).unwrap();
        assert!(p.z.abs() < 1e-3 && (p.percentile - 0.5).abs() < 1e-3 && (p.league_mean - mixed).abs() < 1e-3, "{p:?}");
        // One standard deviation below in both years stays below.
        let low = Place::among(Trait::ObjectiveVision, 0.0, &[(a, 8, a.mean - a.sd), (b, 32, b.mean - b.sd)]).unwrap();
        assert!(low.z < -0.8 && low.z > -1.0, "{low:?}");
        // One season alone: the same as before.
        let (x, y) = (Place::among(Trait::ObjectiveVision, 0.7, &[(b, 20, 0.7)]).unwrap(), b.place(Trait::ObjectiveVision, 0.7, 20));
        assert_eq!((x.z, x.percentile, x.certainty), (y.z, y.percentile, y.certainty));
        assert!(Place::among(Trait::ObjectiveVision, 0.7, &[]).is_none());
    }

    #[test]
    fn seasons_by_patch() {
        assert_eq!(Baseline::for_patch("16.17").map(|b| b.season), Some(2026));
        assert_eq!(Baseline::for_patch("25.09").map(|b| b.season), Some(2025));
        assert!(Baseline::for_patch("").is_none() && Baseline::for_patch("14.1").is_none());
    }
}
