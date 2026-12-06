//! Summoner's Rift geometry in the Riot coordinate system.
//!
//! Blue fountain is bottom-left (≈0,0), red fountain top-right (≈15000,15000).
//! The map is (approximately) point-symmetric around its centre, so the red
//! half of every landmark is obtained with [`Coord::rotate`].

use serde::{Deserialize, Serialize};

pub const MAP_SIZE: f32 = 15_000.0;
/// `x + y` of the river centre line.
pub const RIVER_SUM: f32 = 14_900.0;
pub const CENTER: Coord = Coord::new(RIVER_SUM / 2.0, RIVER_SUM / 2.0);

#[derive(Clone, Copy, Debug, PartialEq, Default, Serialize, Deserialize)]
pub struct Coord {
    pub x: f32,
    pub y: f32,
}

impl Coord {
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
    pub fn dist(self, o: Coord) -> f32 {
        ((self.x - o.x).powi(2) + (self.y - o.y).powi(2)).sqrt()
    }
    pub fn dist2(self, o: Coord) -> f32 {
        (self.x - o.x).powi(2) + (self.y - o.y).powi(2)
    }
    pub fn lerp(self, o: Coord, t: f32) -> Coord {
        Coord::new(self.x + (o.x - self.x) * t, self.y + (o.y - self.y) * t)
    }
    /// 180° rotation around the map centre: blue landmark -> red landmark.
    pub fn rotate(self) -> Coord {
        Coord::new(RIVER_SUM - self.x, RIVER_SUM - self.y)
    }
    /// Signed distance from the river centre line; negative = blue half.
    pub fn river_offset(self) -> f32 {
        (self.x + self.y - RIVER_SUM) * std::f32::consts::FRAC_1_SQRT_2
    }
    pub fn clamp_map(self) -> Coord {
        Coord::new(self.x.clamp(0.0, MAP_SIZE), self.y.clamp(0.0, MAP_SIZE))
    }
    pub fn offset(self, dx: f32, dy: f32) -> Coord {
        Coord::new(self.x + dx, self.y + dy)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Blue,
    Red,
}

impl Side {
    pub const BOTH: [Side; 2] = [Side::Blue, Side::Red];
    pub fn other(self) -> Side {
        match self {
            Side::Blue => Side::Red,
            Side::Red => Side::Blue,
        }
    }
    pub fn index(self) -> usize {
        self as usize
    }
    pub fn fountain(self) -> Coord {
        self.landmark(Coord::new(400.0, 400.0))
    }
    /// Converts a blue-side landmark to this side's equivalent.
    pub fn landmark(self, blue: Coord) -> Coord {
        match self {
            Side::Blue => blue,
            Side::Red => blue.rotate(),
        }
    }
    /// How far past the river (towards the enemy base) `c` is, for this side.
    pub fn enemy_depth(self, c: Coord) -> f32 {
        match self {
            Side::Blue => c.river_offset(),
            Side::Red => -c.river_offset(),
        }
    }
    pub fn parse(s: &str) -> Option<Side> {
        match s.to_ascii_lowercase().as_str() {
            "blue" | "100" | "order" => Some(Side::Blue),
            "red" | "200" | "chaos" => Some(Side::Red),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lane {
    Top,
    Mid,
    Bot,
}

impl Lane {
    pub const ALL: [Lane; 3] = [Lane::Top, Lane::Mid, Lane::Bot];
    /// Where laning (and therefore ganking) happens.
    pub fn focus(self) -> Coord {
        match self {
            Lane::Top => Coord::new(1_700.0, 12_800.0),
            Lane::Mid => CENTER,
            Lane::Bot => Coord::new(12_800.0, 1_700.0),
        }
    }
    /// Radius around [`Lane::focus`] that counts as "being in lane" for gank detection.
    /// Mid is tighter because junglers cross the mid lane between camps.
    pub fn focus_radius(self) -> f32 {
        match self {
            Lane::Mid => 2_000.0,
            _ => 3_000.0,
        }
    }
    pub fn index(self) -> usize {
        self as usize
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Zone {
    BlueBase,
    RedBase,
    TopLane,
    MidLane,
    BotLane,
    River,
    BlueJungle,
    RedJungle,
}

impl Zone {
    pub fn base_of(side: Side) -> Zone {
        match side {
            Side::Blue => Zone::BlueBase,
            Side::Red => Zone::RedBase,
        }
    }
    pub fn lane(self) -> Option<Lane> {
        match self {
            Zone::TopLane => Some(Lane::Top),
            Zone::MidLane => Some(Lane::Mid),
            Zone::BotLane => Some(Lane::Bot),
            _ => None,
        }
    }
}

/// Coarse region classification. Symmetric under [`Coord::rotate`] (top lane maps to bot lane).
pub fn zone(c: Coord) -> Zone {
    if c.x < 3_600.0 && c.y < 3_600.0 {
        return Zone::BlueBase;
    }
    if c.x > 11_300.0 && c.y > 11_300.0 {
        return Zone::RedBase;
    }
    if (c.x < 2_200.0 && c.y >= 3_600.0) || (c.y > 12_700.0 && c.x <= 11_300.0) {
        return Zone::TopLane;
    }
    if (c.y < 2_200.0 && c.x >= 3_600.0) || (c.x > 12_700.0 && c.y <= 11_300.0) {
        return Zone::BotLane;
    }
    if (c.x - c.y).abs() < 1_300.0 {
        return Zone::MidLane;
    }
    if (c.x + c.y - RIVER_SUM).abs() < 1_100.0 {
        return Zone::River;
    }
    if c.x + c.y < RIVER_SUM { Zone::BlueJungle } else { Zone::RedJungle }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Camp {
    Blue,
    Gromp,
    Wolves,
    Raptors,
    Red,
    Krugs,
    Scuttle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Half {
    Top,
    Bot,
}

impl Camp {
    pub fn name(self) -> &'static str {
        match self {
            Camp::Blue => "Blue",
            Camp::Gromp => "Gromp",
            Camp::Wolves => "Wolves",
            Camp::Raptors => "Raptors",
            Camp::Red => "Red",
            Camp::Krugs => "Krugs",
            Camp::Scuttle => "Scuttle",
        }
    }
    /// Which half of the map a camp owned by `owner` sits on.
    /// Because the map is point-symmetric, blue's blue buff is topside while red's is botside.
    pub fn half(self, owner: Side) -> Half {
        let blue_half = match self {
            Camp::Blue | Camp::Gromp | Camp::Wolves => Half::Top,
            Camp::Raptors | Camp::Red | Camp::Krugs => Half::Bot,
            Camp::Scuttle => Half::Top,
        };
        match (owner, blue_half) {
            (Side::Blue, h) => h,
            (Side::Red, Half::Top) => Half::Bot,
            (Side::Red, Half::Bot) => Half::Top,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct CampSite {
    pub camp: Camp,
    /// `None` for river camps (scuttle crabs).
    pub owner: Option<Side>,
    pub pos: Coord,
}

const BLUE_CAMPS: [(Camp, Coord); 6] = [
    (Camp::Blue, Coord::new(3_821.0, 8_101.0)),
    (Camp::Gromp, Coord::new(2_288.0, 8_448.0)),
    (Camp::Wolves, Coord::new(3_783.0, 6_495.0)),
    (Camp::Raptors, Coord::new(7_061.0, 5_325.0)),
    (Camp::Red, Coord::new(7_762.0, 4_011.0)),
    (Camp::Krugs, Coord::new(8_394.0, 2_641.0)),
];

pub fn camp_sites() -> Vec<CampSite> {
    let mut v = Vec::with_capacity(14);
    for side in Side::BOTH {
        for (camp, pos) in BLUE_CAMPS {
            v.push(CampSite { camp, owner: Some(side), pos: side.landmark(pos) });
        }
    }
    v.push(CampSite { camp: Camp::Scuttle, owner: None, pos: Coord::new(4_400.0, 9_600.0) });
    v.push(CampSite { camp: Camp::Scuttle, owner: None, pos: Coord::new(10_500.0, 5_300.0) });
    v
}

pub fn camp_pos(camp: Camp, owner: Side) -> Coord {
    BLUE_CAMPS
        .iter()
        .find(|(c, _)| *c == camp)
        .map(|(_, p)| owner.landmark(*p))
        .unwrap_or(CENTER)
}

pub const DRAGON_PIT: Coord = Coord::new(9_866.0, 4_414.0);
pub const BARON_PIT: Coord = Coord::new(5_007.0, 10_471.0);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zones_are_point_symmetric() {
        let mut checked = 0;
        for xi in 0..60 {
            for yi in 0..60 {
                let c = Coord::new(xi as f32 * 250.0 + 7.0, yi as f32 * 250.0 + 3.0);
                let (a, b) = (zone(c), zone(c.rotate()));
                let expect = match a {
                    Zone::BlueBase => Zone::RedBase,
                    Zone::RedBase => Zone::BlueBase,
                    Zone::TopLane => Zone::BotLane,
                    Zone::BotLane => Zone::TopLane,
                    Zone::BlueJungle => Zone::RedJungle,
                    Zone::RedJungle => Zone::BlueJungle,
                    z => z,
                };
                assert_eq!(b, expect, "{c:?}");
                checked += 1;
            }
        }
        assert_eq!(checked, 3600);
    }

    #[test]
    fn landmarks_are_where_expected() {
        assert_eq!(zone(Lane::Top.focus()), Zone::TopLane);
        assert_eq!(zone(Lane::Bot.focus()), Zone::BotLane);
        assert_eq!(zone(Lane::Mid.focus()), Zone::MidLane);
        assert_eq!(zone(Side::Blue.fountain()), Zone::BlueBase);
        assert_eq!(zone(Side::Red.fountain()), Zone::RedBase);
        for site in camp_sites() {
            let z = zone(site.pos);
            match site.owner {
                Some(Side::Blue) => assert_eq!(z, Zone::BlueJungle, "{site:?}"),
                Some(Side::Red) => assert_eq!(z, Zone::RedJungle, "{site:?}"),
                None => assert_eq!(z, Zone::River, "{site:?}"),
            }
        }
        // Blue's blue buff is topside, red's blue buff is botside.
        assert_eq!(Camp::Blue.half(Side::Blue), Half::Top);
        assert_eq!(Camp::Blue.half(Side::Red), Half::Bot);
        assert!(camp_pos(Camp::Blue, Side::Red).y < CENTER.y);
    }
}
