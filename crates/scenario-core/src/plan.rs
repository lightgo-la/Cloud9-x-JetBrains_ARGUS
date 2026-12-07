//! A strategic plan the simulator can run. Field names and enum strings are shared with the
//! AI scenario schema (server/scenario-prompt.mjs) and the UI — keep them in sync.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum JungleStart {
    Topside,
    Botside,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Level1 {
    Invade,
    Defend,
    Standard,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum GankLane {
    Top,
    Mid,
    Bot,
    None,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Timing {
    Early,
    Standard,
    Late,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum JungleFocus {
    Gank,
    CounterGank,
    Farm,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Level3 {
    Low,
    Medium,
    High,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ObjectiveFocus {
    /// Dragon side of the map (bot river).
    Dragon,
    /// Grubs / Herald / Baron side (top river).
    TopSide,
    Balanced,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum LateFormation {
    OneThreeOne,
    OneFour,
    Grouped,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Tempo {
    Early,
    Balanced,
    Scaling,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub jungle_start: JungleStart,
    pub level1: Level1,
    pub first_gank: GankLane,
    pub gank_timing: Timing,
    pub jungle_focus: JungleFocus,
    pub vision: Level3,
    pub objective_focus: ObjectiveFocus,
    pub lane_swap: bool,
    pub late_formation: LateFormation,
    pub tempo: Tempo,
}

impl Default for Plan {
    /// The "no special plan" baseline every scenario is compared with. It has an early gank because most professional
    /// games do (63 % before 8:00); without one every plan would look good just for ganking at all.
    fn default() -> Self {
        Plan {
            jungle_start: JungleStart::Topside,
            level1: Level1::Standard,
            first_gank: GankLane::Mid,
            gank_timing: Timing::Standard,
            jungle_focus: JungleFocus::Farm,
            vision: Level3::Medium,
            objective_focus: ObjectiveFocus::Balanced,
            lane_swap: false,
            late_formation: LateFormation::Grouped,
            tempo: Tempo::Balanced,
        }
    }
}

/// One alternative value for a single plan field (used by the sensitivity search).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Change {
    pub field: &'static str,
    pub value: String,
}

impl Plan {
    /// Every plan that differs from `self` in exactly one field.
    pub fn neighbours(&self) -> Vec<(Change, Plan)> {
        let mut out = Vec::new();
        macro_rules! vary {
            ($field:ident, [$($v:expr),*]) => {
                for v in [$($v),*] {
                    if v != self.$field {
                        let mut p = *self;
                        p.$field = v;
                        let value = serde_json_value(&v);
                        out.push((Change { field: stringify!($field), value }, p));
                    }
                }
            };
        }
        vary!(jungle_start, [JungleStart::Topside, JungleStart::Botside]);
        vary!(level1, [Level1::Invade, Level1::Defend, Level1::Standard]);
        vary!(first_gank, [GankLane::Top, GankLane::Mid, GankLane::Bot, GankLane::None]);
        vary!(gank_timing, [Timing::Early, Timing::Standard, Timing::Late]);
        vary!(jungle_focus, [JungleFocus::Gank, JungleFocus::CounterGank, JungleFocus::Farm]);
        vary!(vision, [Level3::Low, Level3::Medium, Level3::High]);
        vary!(objective_focus, [ObjectiveFocus::Dragon, ObjectiveFocus::TopSide, ObjectiveFocus::Balanced]);
        vary!(lane_swap, [true, false]);
        vary!(late_formation, [LateFormation::OneThreeOne, LateFormation::OneFour, LateFormation::Grouped]);
        vary!(tempo, [Tempo::Early, Tempo::Balanced, Tempo::Scaling]);
        out
    }
}

/// Serde name of a unit enum value (or bool), e.g. `counter_gank`.
fn serde_json_value<T: Serialize>(v: &T) -> String {
    match serde_json::to_value(v) {
        Ok(serde_json::Value::String(s)) => s,
        Ok(other) => other.to_string(),
        Err(_) => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_round_trip_uses_shared_names() {
        let p = Plan { late_formation: LateFormation::OneThreeOne, objective_focus: ObjectiveFocus::TopSide, jungle_focus: JungleFocus::CounterGank, ..Default::default() };
        let j = serde_json::to_string(&p).unwrap();
        assert!(j.contains("\"late_formation\":\"one_three_one\"") && j.contains("\"objective_focus\":\"top_side\"") && j.contains("\"counter_gank\""), "{j}");
        assert_eq!(serde_json::from_str::<Plan>(&j).unwrap(), p);
        assert!(serde_json::from_str::<Plan>(&j.replace("one_three_one", "two_two_one")).is_err());
        assert!(serde_json::from_str::<Plan>(&j.replace("\"tempo\"", "\"x\":1,\"tempo\"")).is_err(), "unknown fields rejected");
    }

    #[test]
    fn neighbours_change_exactly_one_field() {
        let base = Plan::default();
        let n = base.neighbours();
        // 1 + 2 + 3 + 2 + 2 + 2 + 2 + 1 + 2 + 2 alternatives
        assert_eq!(n.len(), 19);
        for (c, p) in &n {
            assert_ne!(*p, base);
            let a = serde_json::to_value(base).unwrap();
            let b = serde_json::to_value(p).unwrap();
            let diffs: Vec<_> = a.as_object().unwrap().iter().filter(|(k, v)| b[k.as_str()] != **v).map(|(k, _)| k.clone()).collect();
            assert_eq!(diffs, vec![c.field.to_string()]);
            assert_eq!(b[c.field].to_string().trim_matches('"'), c.value);
        }
    }
}
