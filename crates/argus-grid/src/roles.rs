//! GRID's feed does not say who plays which role. Each game is read for where the ten players spend the
//! laning phase; then every player's games vote, so that one odd game (a lane swap, a roaming
//! support) does not turn a top laner into a support.

use crate::feed::{Game, Player};
use argus_domain::{Role, Side, Zone, zone};
use std::collections::HashMap;

/// Laning phase, seconds.
const FROM: u32 = 100;
const TO: u32 = 600;

struct Seen {
    jungle: f32,
    mid: f32,
    top: f32,
    bot: f32,
    gold: f64,
}

fn seen(p: &Player) -> Seen {
    let (mut s, mut n) = (Seen { jungle: 0.0, mid: 0.0, top: 0.0, bot: 0.0, gold: p.gold10 }, 0.0f32);
    for (_, pos) in p.track.iter().filter(|s| (FROM..=TO).contains(&s.0)) {
        let slot = match zone(*pos) {
            Zone::TopLane => &mut s.top,
            Zone::BotLane => &mut s.bot,
            Zone::MidLane => &mut s.mid,
            Zone::BlueJungle | Zone::RedJungle | Zone::River => &mut s.jungle,
            _ => continue,
        };
        *slot += 1.0;
        n += 1.0;
    }
    if n > 0.0 {
        for v in [&mut s.jungle, &mut s.mid, &mut s.top, &mut s.bot] {
            *v /= n;
        }
    }
    s
}

/// Roles of one team's five players as this game alone suggests them.
fn from_lanes(team: &[&Player]) -> Vec<Role> {
    let s: Vec<Seen> = team.iter().map(|p| seen(p)).collect();
    let mut left: Vec<usize> = (0..team.len()).collect();
    let mut out = vec![Role::Top; team.len()];
    let mut take = |left: &mut Vec<usize>, role: Role, key: &dyn Fn(usize) -> f32| {
        let i = left.iter().copied().max_by(|&a, &b| key(a).total_cmp(&key(b))).unwrap_or(0);
        out[i] = role;
        left.retain(|&x| x != i);
    };
    take(&mut left, Role::Jungle, &|i| s[i].jungle);
    take(&mut left, Role::Mid, &|i| s[i].mid);
    // Of the remaining three, two share a side lane — whichever it is, lanes get swapped. The third is the top laner.
    let side = |i: usize| s[i].top - s[i].bot;
    let alone = |i: usize| left.iter().map(|&j| (side(i) - side(j)).abs()).sum::<f32>();
    let top = left.iter().copied().max_by(|&a, &b| alone(a).total_cmp(&alone(b))).unwrap_or(0);
    out[top] = Role::Top;
    left.retain(|&x| x != top);
    // The support earns less than the bot laner.
    left.sort_by(|&a, &b| s[b].gold.total_cmp(&s[a].gold));
    for (i, role) in left.into_iter().zip([Role::Bot, Role::Support]) {
        out[i] = role;
    }
    out
}

/// How often each player was seen in each role.
#[derive(Default)]
pub struct Votes(HashMap<String, [u32; 5]>);

impl Votes {
    pub fn count<'a>(games: impl IntoIterator<Item = &'a Game>) -> Votes {
        let mut v = Votes::default();
        for g in games {
            for side in Side::BOTH {
                let team: Vec<&Player> = g.players.iter().filter(|p| p.side == side).collect();
                for (p, r) in team.iter().zip(from_lanes(&team)) {
                    v.0.entry(p.id.clone()).or_default()[r.index()] += 1;
                }
            }
        }
        v
    }

    /// Roles of a game's players, in the order of `game.players`.
    pub fn roles(&self, game: &Game) -> Vec<Role> {
        let mut out = Vec::with_capacity(10);
        for side in Side::BOTH {
            let team: Vec<&Player> = game.players.iter().filter(|p| p.side == side).collect();
            let here = from_lanes(&team);
            // Share of the player's games in each role, plus a little for what this game shows.
            let score = |i: usize, r: Role| {
                let v = self.0.get(&team[i].id).copied().unwrap_or_default();
                v[r.index()] as f32 / v.iter().sum::<u32>().max(1) as f32 + if here[i] == r { 0.3 } else { 0.0 }
            };
            let mut best = (f32::NEG_INFINITY, here.clone());
            permute(&mut Role::ALL.to_vec(), 0, &mut |p| {
                let s: f32 = p.iter().enumerate().map(|(i, &r)| score(i, r)).sum();
                if s > best.0 {
                    best = (s, p.to_vec());
                }
            });
            out.extend(best.1);
        }
        out
    }
}

fn permute(v: &mut Vec<Role>, k: usize, f: &mut dyn FnMut(&[Role])) {
    if k == v.len() {
        return f(v);
    }
    for i in k..v.len() {
        v.swap(k, i);
        permute(v, k + 1, f);
        v.swap(k, i);
    }
}
