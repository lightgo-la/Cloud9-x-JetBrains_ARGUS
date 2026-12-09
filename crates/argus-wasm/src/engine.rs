//! Platform-independent facade over MacroCore, DraftCore and ScenarioCore.
//! Small structured results are JSON strings; large numeric results are
//! written into owned `Vec<f32>` buffers that JS views in place.

use argus_domain::adapter::parse_any;
use argus_domain::terrain::around_walls;
use argus_domain::{Half, MatchTimeline, Monster, Role, Side};
use draft_core::eval::{Adjustment, CompReport, report, weights_vs};
use draft_core::search::{SearchConfig, recommend};
use draft_core::series::FearlessMode;
use draft_core::{Action, ChampId, ChampionDb, OpponentTendency, Series, TeamContext};
use macro_core::heatmap::{CELLS, GRID, objective_vision, position_density};
use macro_core::{PlayerUse, TeamProfile, Tendency, team_games, team_profile, teams};
use serde::Serialize;
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use serde_json::{Value, json};

/// A champion of one player in the loaded games of a team; `champ` is missing if the table does not know it.
#[derive(Serialize, Clone, Debug)]
struct Played {
    champ: Option<ChampId>,
    champion: String,
    role: Role,
    player: String,
    games: usize,
}

/// A champion a team banned, or that was banned against it.
#[derive(Serialize, Clone, Debug)]
struct Banned {
    champ: Option<ChampId>,
    champion: String,
    games: usize,
}

/// What a team has played and banned in the loaded games.
#[derive(Serialize, Clone, Debug, Default)]
struct TeamHistory {
    games: usize,
    pool: Vec<Played>,
    roster: Vec<PlayerUse>,
    drafts: usize,
    bans: Vec<Banned>,
    bans_against: Vec<Banned>,
}

/// Draft weights and history of both teams.
#[derive(Default)]
struct Contexts {
    us: TeamContext,
    them: TeamContext,
    /// Of us and of the opponent.
    played: [TeamHistory; 2],
    opp_tendency: Option<OpponentTendency>,
    adjustments: Vec<Adjustment>,
}

pub struct Engine {
    matches: Vec<MatchTimeline>,
    db: ChampionDb,
    series: Series,
    us_team: Option<String>,
    them_team: Option<String>,
    link: bool,
    /// What the loaded games say about both teams, worked out when it is first needed: loading 77 games one by one took
    /// 800 ms instead of 110 when each file analysed both teams again.
    contexts: OnceCell<Contexts>,
    /// Profiles of the loaded games by team: the scenario and draft views ask for the same team several times per change.
    profiles: RefCell<HashMap<String, Option<Rc<TeamProfile>>>>,
    /// Presence of every champion in professional drafts; empty without statistics.
    priority: Vec<f32>,
    heat: Vec<f32>,
    tracks: Vec<f32>,
    /// Positions of the two games of `replay_json`.
    scene: Vec<f32>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

fn to_opponent(t: &Tendency) -> OpponentTendency {
    // Professional teams have no gank-lane habit (see `macro_core::baseline`): only the planted styles of
    // synthetic games may move the draft that way.
    let gank_top = if t.ganks_reliable && t.split_index.is_none() { t.gank_share[0] } else { 0.0 };
    let [split_131, split_14] = t.split_index.unwrap_or([t.split_131, t.split_14]);
    OpponentTendency { early_aggression: t.early_aggression, split_131, split_14, gank_top }
}

fn parse_side(s: &str) -> Result<Side, String> {
    Side::parse(s).ok_or_else(|| format!("unknown side {s:?}"))
}

impl Engine {
    pub fn new() -> Engine {
        Engine {
            matches: Vec::new(),
            db: ChampionDb::builtin(),
            series: Series::new(FearlessMode::Hard, 5, Side::Blue, Side::Blue),
            us_team: None,
            them_team: None,
            link: true,
            contexts: OnceCell::new(),
            profiles: RefCell::default(),
            priority: Vec::new(),
            heat: vec![0.0; CELLS],
            tracks: Vec::new(),
            scene: Vec::new(),
        }
    }

    // ------------------------------------------------------------------ data

    fn summary(m: &MatchTimeline) -> Value {
        json!({
            "match_id": m.match_id, "source": m.source, "teams": m.teams,
            "duration_s": m.duration / 1000, "positions": m.position_count(),
            "events": m.events.len(), "sample_interval_ms": m.sample_interval_ms(),
        })
    }

    /// Parses any supported format. A match with the same id replaces the old one.
    pub fn load_match(&mut self, raw: &str) -> Result<String, String> {
        let m = parse_any(raw).map_err(|e| e.to_string())?;
        let s = Self::summary(&m);
        let replaced = if let Some(i) = self.matches.iter().position(|x| x.match_id == m.match_id) {
            self.matches[i] = m;
            true
        } else {
            self.matches.push(m);
            false
        };
        self.games_changed();
        let mut s = s;
        s["replaced"] = json!(replaced);
        Ok(s.to_string())
    }

    /// Everything worked out from the games is worked out again when it is next needed.
    fn games_changed(&mut self) {
        self.profiles.get_mut().clear();
        self.contexts = OnceCell::new();
    }

    pub fn clear_matches(&mut self) {
        self.matches.clear();
        self.games_changed();
    }

    pub fn matches_json(&self) -> String {
        Value::Array(self.matches.iter().map(Self::summary).collect()).to_string()
    }

    pub fn teams_json(&self) -> String {
        serde_json::to_string(&teams(&self.matches)).unwrap()
    }

    pub fn profile_json(&self, team: &str) -> Result<String, String> {
        let mut p = (*self.profile(team).ok_or_else(|| format!("no games for team {team:?}"))?).clone();
        // Tracks travel through the zero-copy buffer instead.
        p.jungle.per_game.iter_mut().for_each(|g| g.track.clear());
        p.jungle.clusters.iter_mut().for_each(|c| c.track.clear());
        p.dragon_vision.per_game.clear();
        let mut v = serde_json::to_value(&p).unwrap();
        v["champion_pool"] = json!(self.pool(&p));
        v["bans"] = json!(self.banned(&p.bans));
        v["bans_against"] = json!(self.banned(&p.bans_against));
        Ok(v.to_string())
    }

    /// The champions of a profile under the names of the table: Riot's files say `MonkeyKing`, GRID's `Wukong`.
    fn pool(&self, p: &TeamProfile) -> Vec<Played> {
        let mut out: Vec<Played> = Vec::new();
        for c in &p.champion_pool {
            let champ = self.db.lookup(&c.champion);
            let champion = champ.map_or_else(|| c.champion.clone(), |id| self.db.get(id).name.clone());
            match out.iter_mut().find(|x| x.champion == champion && x.role == c.role && x.player == c.player) {
                Some(x) => x.games += c.games,
                None => out.push(Played { champ, champion, role: c.role, player: c.player.clone(), games: c.games }),
            }
        }
        out.sort_by_key(|c| std::cmp::Reverse(c.games)); // stable: the rest of the order stays
        out
    }

    /// Bans under the names of the table, as `pool` does with picks.
    fn banned(&self, list: &[macro_core::BanUse]) -> Vec<Banned> {
        let mut out: Vec<Banned> = Vec::new();
        for b in list {
            let champ = self.db.lookup(&b.champion);
            let champion = champ.map_or_else(|| b.champion.clone(), |id| self.db.get(id).name.clone());
            match out.iter_mut().find(|x| x.champion == champion) {
                Some(x) => x.games += b.games,
                None => out.push(Banned { champ, champion, games: b.games }),
            }
        }
        out.sort_by_key(|b| std::cmp::Reverse(b.games));
        out
    }

    /// What the map is drawn from: walls, lanes (blue's base to red's) and the buildings of both sides. It never changes.
    pub fn map_json() -> String {
        use argus_domain::terrain::{buildings, lane_line, walls};
        let of = |s| {
            let (towers, inhibitors, nexus) = buildings(s);
            json!({"side": s, "towers": towers, "inhibitors": inhibitors, "nexus": nexus})
        };
        json!({"walls": walls(), "lanes": argus_domain::Lane::ALL.map(lane_line), "buildings": Side::BOTH.map(of)}).to_string()
    }

    // ------------------------------------------------------- zero-copy buffers

    pub fn heat(&self) -> &[f32] {
        &self.heat
    }
    pub fn tracks(&self) -> &[f32] {
        &self.tracks
    }
    pub fn scene(&self) -> &[f32] {
        &self.scene
    }

    /// `monster`: "all" | "dragon" | "grubs" | "herald" | "baron".
    pub fn compute_ward_heatmap(&mut self, team: &str, monster: &str, window_s: u32) -> Result<String, String> {
        let monster = match monster {
            "all" | "" => None,
            m => Some(Monster::parse(m).ok_or_else(|| format!("unknown objective {m:?}"))?),
        };
        let games = team_games(&self.matches, team);
        if games.is_empty() {
            return Err(format!("no games for team {team:?}"));
        }
        let mut r = objective_vision(&games, monster, window_s.max(1).saturating_mul(1000), &mut self.heat);
        r.per_game.clear();
        let mut v = serde_json::to_value(&r).unwrap();
        v["grid"] = json!(GRID);
        Ok(v.to_string())
    }

    pub fn compute_position_heatmap(&mut self, team: &str, role: &str, from_s: u32, to_s: u32) -> Result<String, String> {
        let role = Role::parse(role).ok_or_else(|| format!("unknown role {role:?}"))?;
        let games = team_games(&self.matches, team);
        if games.is_empty() {
            return Err(format!("no games for team {team:?}"));
        }
        let n = position_density(&games, role, from_s.saturating_mul(1000), to_s.saturating_mul(1000), 2_000, &mut self.heat);
        let peak = self.heat.iter().copied().fold(0.0, f32::max);
        Ok(json!({"samples": n, "peak": peak, "grid": GRID}).to_string())
    }

    /// Fills the track buffer with `[x0, y0, x1, y1, ...]` for each path cluster's typical game (its medoid)
    /// track followed by every game's own track; returns the index.
    pub fn compute_tracks(&mut self, team: &str) -> Result<String, String> {
        /// Points per 5 seconds: with fewer the lines cut the corners of walls.
        const FINE: usize = 5;
        let games = team_games(&self.matches, team);
        if games.is_empty() {
            return Err(format!("no games for team {team:?}"));
        }
        let r = macro_core::jungle::analyze(&games);
        self.tracks.clear();
        let mut index = Vec::new();
        let mut push = |tracks: &mut Vec<f32>, kind: &str, label: &str, side: Side, count: usize, pts: &[argus_domain::Coord]| {
            let offset = tracks.len();
            let pts = around_walls(pts, FINE);
            for p in &pts {
                tracks.push(p.x);
                tracks.push(p.y);
            }
            index.push(json!({"kind": kind, "label": label, "side": side, "count": count, "offset": offset, "points": pts.len()}));
        };
        for c in &r.clusters {
            push(&mut self.tracks, "cluster", &c.signature, c.side, c.count, &c.track);
        }
        for g in &r.per_game {
            push(&mut self.tracks, "game", &g.match_id, g.side, 1, &g.track);
        }
        Ok(json!({"step_s": macro_core::jungle::PATH_STEP_MS as usize / 1000 / FINE, "tracks": index, "low_resolution": r.low_resolution}).to_string())
    }

    // ----------------------------------------------------------------- draft

    pub fn champions_json(&self) -> String {
        let v: Vec<Value> = self
            .db
            .champions()
            .iter()
            .map(|c| {
                let roles: Vec<&str> = Role::ALL.iter().filter(|r| c.plays(**r)).map(|r| r.as_str()).collect();
                json!({"id": c.id, "name": c.name, "key": c.key, "roles": roles, "attrs": c.attrs})
            })
            .collect();
        json!({"attrs": draft_core::champions::ATTR_NAMES, "champions": v}).to_string()
    }

    /// `first`: the side that drafts first (since 2026 not always blue).
    pub fn series_new(&mut self, mode: &str, best_of: u8, us_side: &str, first: &str) -> Result<String, String> {
        let mode = FearlessMode::parse(mode).ok_or_else(|| format!("unknown fearless mode {mode:?}"))?;
        self.series = Series::new(mode, best_of, parse_side(us_side)?, parse_side(first)?);
        Ok(self.draft_state_json())
    }

    /// Selects which loaded teams are "us" and "them" for comfort picks and the macro→draft link.
    pub fn set_teams(&mut self, us: &str, them: &str, link: bool) -> String {
        let pick = |s: &str| (!s.is_empty()).then(|| s.to_string());
        self.us_team = pick(us);
        self.them_team = pick(them);
        self.link = link;
        self.contexts = OnceCell::new();
        self.draft_state_json()
    }

    // ------------------------------------------------------------ scenarios

    fn opponent_model(&self) -> (scenario_core::Opponent, Option<String>, usize) {
        let Some(team) = &self.them_team else { return (scenario_core::Opponent::default(), None, 0) };
        let Some(p) = self.profile(team) else { return (scenario_core::Opponent::default(), None, 0) };
        let t = &p.tendency;
        let o = scenario_core::Opponent {
            topside_rate: t.topside_start_rate,
            invade_rate: t.invade_rate,
            gank_share: t.gank_share,
            mean_first_gank_s: t.mean_first_gank_s,
            dragon_wards_per_window: t.dragon_wards_per_window,
            lane_swap_rate: t.lane_swap_rate,
            formation: [t.split_131, t.split_14, t.grouped],
            early_aggression: t.early_aggression,
            ganks_reliable: t.ganks_reliable,
            enough_games: p.games >= scenario_core::suggest::MIN_GAMES,
            traits: (!p.vs_league.is_empty()).then(|| {
                use macro_core::baseline::Trait;
                let at = |code: Trait| p.vs_league.iter().find(|x| x.code == code).map(|x| scenario_core::Place { z: x.z, percentile: x.percentile, certainty: x.certainty }).unwrap_or(scenario_core::Place { z: 0.0, percentile: 0.5, certainty: 0.0 });
                scenario_core::Traits {
                    topside_start: at(Trait::TopsideStart),
                    enemy_jungle: at(Trait::EnemyJungle),
                    early_kills: at(Trait::EarlyKills),
                    objective_vision: at(Trait::ObjectiveVision),
                    side_lanes: at(Trait::SideLanes),
                    one_three_one: at(Trait::OneThreeOne),
                    one_four: at(Trait::OneFour),
                    grouped: at(Trait::Grouped),
                }
            }),
        };
        (o, Some(p.team.clone()), p.games)
    }

    /// Per-role attributes of one side's current picks (neutral 2.5 for roles not picked yet).
    fn comp_of(&self, side: Side) -> (scenario_core::Comp, Vec<Value>) {
        let picks = self.series.draft.picks(side);
        let mut comp = scenario_core::Comp::neutral();
        let mut used = Vec::new();
        let ctx = TeamContext::default();
        for (role, c) in report(&self.db, picks, &ctx, None).roles {
            comp.roles[role.index()] = self.db.get(c).attrs;
            comp.known[role.index()] = true;
            used.push(json!({"role": role, "champion": self.db.get(c).name}));
        }
        (comp, used)
    }

    fn sim_base(&self) -> (scenario_core::SimInput, Value) {
        let (opponent, team, games) = self.opponent_model();
        let us_side = self.series.us_side;
        let (us, us_used) = self.comp_of(us_side);
        let (them, them_used) = self.comp_of(us_side.other());
        let info = json!({
            "opponent_team": team, "opponent_games": games, "opponent": opponent,
            "our_team": self.us_team, "our_side": us_side, "draft_game": self.series.game_number(), "draft_step": self.series.draft.step,
            "our_picks": us_used, "their_picks": them_used,
            "neutral_roles": {"us": us.known.iter().filter(|k| !**k).count(), "them": them.known.iter().filter(|k| !**k).count()},
        });
        (scenario_core::SimInput { us, them, opponent, plan: scenario_core::Plan::default(), runs: 2000, seed: 2026, blue: Some(self.series.us_side == Side::Blue) }, info)
    }

    /// Inputs the scenario tools would use right now (opponent tendencies, both comps).
    pub fn scenario_inputs_json(&self) -> String {
        self.sim_base().1.to_string()
    }

    /// Three data-driven plans (no AI).
    pub fn scenario_suggest_json(&self) -> String {
        let (base, info) = self.sim_base();
        let s = scenario_core::suggest::tuned(&base);
        json!({"inputs": info, "scenarios": s}).to_string()
    }

    /// `{"plans":[{"id":..,"plan":{..}}], "runs":2000, "seed":2026, "sensitivity":true}` → results per plan plus
    /// the default plan as baseline (same seed, so deltas are paired).
    pub fn simulate_json(&self, request: &str) -> Result<String, String> {
        #[derive(serde::Deserialize)]
        struct Item {
            id: String,
            plan: scenario_core::Plan,
        }
        #[derive(serde::Deserialize)]
        struct Req {
            plans: Vec<Item>,
            #[serde(default)]
            runs: Option<u32>,
            #[serde(default)]
            seed: Option<u64>,
            #[serde(default)]
            sensitivity: bool,
        }
        let req: Req = serde_json::from_str(request).map_err(|e| format!("invalid simulation request: {e}"))?;
        if req.plans.is_empty() || req.plans.len() > 6 {
            return Err("simulate 1-6 plans at a time".into());
        }
        let (mut base, info) = self.sim_base();
        base.runs = req.runs.unwrap_or(2000).clamp(100, 20_000);
        base.seed = req.seed.unwrap_or(2026);
        let baseline = scenario_core::simulate(&base);
        let results: Vec<Value> = req
            .plans
            .iter()
            .map(|it| {
                let inp = scenario_core::SimInput { plan: it.plan, ..base.clone() };
                let r = scenario_core::simulate(&inp);
                let suggestions: Vec<_> = if req.sensitivity {
                    scenario_core::sensitivity(&inp, (base.runs / 2).max(400)).into_iter().filter(|s| s.delta >= scenario_core::NOTICEABLE).take(3).collect()
                } else {
                    Vec::new()
                };
                json!({"id": it.id, "plan": it.plan, "result": r, "delta_win": r.win_rate - baseline.win_rate, "suggestions": suggestions})
            })
            .collect();
        Ok(json!({"inputs": info, "runs": base.runs, "seed": base.seed, "baseline": baseline, "results": results, "phases": scenario_core::sim::PHASES}).to_string())
    }

    /// One of the simulated games to watch: `{"plan":{..},"which":"typical","runs":2000,"seed":2026}` (see `scene::Which`). Returns the events of
    /// the game with this plan and with the default plan, or `null` if there is no such game; the positions are in the scene buffer, for each game
    /// `rows` times ten players `x, y` from `offset` on.
    pub fn replay_json(&mut self, request: &str) -> Result<String, String> {
        use scenario_core::scene;
        #[derive(serde::Deserialize)]
        struct Req {
            plan: scenario_core::Plan,
            which: scene::Which,
            #[serde(default)]
            runs: Option<u32>,
            #[serde(default)]
            seed: Option<u64>,
        }
        let req: Req = serde_json::from_str(request).map_err(|e| format!("invalid replay request: {e}"))?;
        let mut inp = self.sim_base().0;
        (inp.plan, inp.runs, inp.seed) = (req.plan, req.runs.unwrap_or(2000).clamp(100, 20_000), req.seed.unwrap_or(2026));
        let Some(show) = scene::show(&inp, req.which, &self.their_paths()) else { return Ok("null".into()) };
        self.scene.clear();
        let mut v = serde_json::to_value(&show).map_err(|e| e.to_string())?;
        for (name, r) in [("plan", &show.plan), ("default", &show.default)] {
            v[name]["offset"] = json!(self.scene.len());
            v[name]["rows"] = json!(r.positions.len() / 10);
            self.scene.extend(r.positions.iter().flat_map(|c| [c.x, c.y]));
        }
        Ok(v.to_string())
    }

    /// How the opponent's jungler usually walks on the side they have in this game, by the half of the map they start on.
    fn their_paths(&self) -> scenario_core::scene::Paths {
        let games = self.them_team.as_deref().map(|t| team_games(&self.matches, t)).unwrap_or_default();
        let report = macro_core::jungle::analyze(&games);
        let side = self.series.us_side.other();
        [Half::Top, Half::Bot].map(|h| report.clusters.iter().filter(|_| !report.low_resolution).find(|c| c.side == side && c.start_half == Some(h)).map(|c| around_walls(&c.track, 1)))
    }

    /// Read-only: how drafting against `team` would re-weight our composition.
    pub fn adjustments_json(&self, team: &str) -> Result<String, String> {
        let p = self.profile(team).ok_or_else(|| format!("no games for team {team:?}"))?;
        let opp = to_opponent(&p.tendency);
        let (weights, adjustments) = weights_vs(&opp);
        Ok(json!({"team": p.team, "tendency": opp, "weights": weights, "adjustments": adjustments}).to_string())
    }

    /// Counts the games of former players, too: replayed with 1,387 professional drafts, leaving them out did not
    /// bring the recommendations closer to what the teams did (picks 61.0 % either way, bans 65.8 and 65.9 %).
    fn comfort_for(&self, team: &Option<String>) -> (Vec<f32>, Option<Tendency>, TeamHistory) {
        let Some(p) = team.as_ref().and_then(|team| self.profile(team)) else { return Default::default() };
        let pool = self.pool(&p);
        let mut comfort = vec![0.0; self.db.len()];
        for c in &pool {
            if let Some(id) = c.champ {
                comfort[id as usize] = (comfort[id as usize] + c.games as f32 / 3.0).min(1.0);
            }
        }
        (comfort, Some(p.tendency.clone()), TeamHistory { games: p.games, pool, roster: p.roster.clone(), drafts: p.drafts, bans: self.banned(&p.bans), bans_against: self.banned(&p.bans_against) })
    }

    /// The profile of a team in the loaded games, worked out once per change of the games.
    fn profile(&self, team: &str) -> Option<Rc<TeamProfile>> {
        let key = team.to_ascii_lowercase();
        if let Some(p) = self.profiles.borrow().get(&key) {
            return p.clone();
        }
        let p = team_profile(&self.matches, team).map(Rc::new);
        self.profiles.borrow_mut().insert(key, p.clone());
        p
    }

    fn contexts(&self) -> &Contexts {
        self.contexts.get_or_init(|| self.build_contexts())
    }

    fn build_contexts(&self) -> Contexts {
        let (us_comfort, us_t, us_played) = self.comfort_for(&self.us_team);
        let (them_comfort, them_t, them_played) = self.comfort_for(&self.them_team);
        let opp_tendency = them_t.as_ref().map(to_opponent);
        let (us_w, adjustments) = match (&opp_tendency, self.link) {
            (Some(t), true) => weights_vs(t),
            _ => (Default::default(), Vec::new()),
        };
        let them_w = match (&us_t, self.link) {
            (Some(t), true) => weights_vs(&to_opponent(t)).0,
            _ => Default::default(),
        };
        Contexts {
            us: TeamContext { weights: us_w, comfort: us_comfort, meta: self.priority.clone() },
            them: TeamContext { weights: them_w, comfort: them_comfort, meta: self.priority.clone() },
            played: [us_played, them_played],
            opp_tendency,
            adjustments,
        }
    }

    /// Champion statistics of professional drafts (`meta.json` of the library); an empty text removes them.
    /// Returns `{"patch", "games"}` or `null`. Champions may gain roles, so the list has to be read again.
    pub fn load_draft_meta(&mut self, json: &str) -> Result<String, String> {
        let out = if json.trim().is_empty() {
            self.db = ChampionDb::builtin();
            self.priority = Vec::new();
            Value::Null
        } else {
            let meta = draft_core::DraftMeta::parse(json)?;
            self.db = ChampionDb::builtin();
            meta.add_roles(&mut self.db);
            self.priority = meta.priority(&self.db);
            json!({"patch": meta.patch, "games": meta.games})
        };
        self.contexts = OnceCell::new();
        Ok(out.to_string())
    }

    fn ctx_by_side(&self) -> (&TeamContext, &TeamContext) {
        let c = self.contexts();
        match self.series.us_side {
            Side::Blue => (&c.us, &c.them),
            Side::Red => (&c.them, &c.us),
        }
    }

    fn comp(&self, side: Side) -> CompReport {
        let us = side == self.series.us_side;
        let c = self.contexts();
        let ctx = if us { &c.us } else { &c.them };
        let opp = if us && self.link { c.opp_tendency.as_ref() } else { None };
        report(&self.db, self.series.draft.picks(side), ctx, opp)
    }

    pub fn draft_state_json(&self) -> String {
        let d = &self.series.draft;
        let steps: Vec<Value> = (0..draft_core::PRO_ORDER.len())
            .map(|i| {
                let (side, action) = d.turn(i);
                let champ = (i < d.step as usize && d.seq[i] != draft_core::draft::NO_BAN).then(|| d.seq[i]);
                json!({"side": side, "action": action, "champ": champ, "done": i < d.step as usize})
            })
            .collect();
        let current = d.current().map(|(side, action)| json!({"side": side, "action": action, "us": side == self.series.us_side}));
        let (lu, lt) = self.series.locks();
        let us = self.series.us_side;
        let c = self.contexts();
        json!({
            "game": self.series.game_number(),
            "best_of": self.series.best_of,
            "mode": self.series.mode,
            "us_side": us,
            "first": self.series.first,
            "us_team": self.us_team, "them_team": self.them_team, "link": self.link,
            "step": d.step,
            "complete": d.is_complete(),
            "current": current,
            "steps": steps,
            "banned": (d.bans[0] | d.bans[1]),
            "picked": {"blue": d.picks(Side::Blue), "red": d.picks(Side::Red)},
            "locked": {"us": lu, "them": lt},
            "lock_info": self.series.lock_info(),
            "played": {"us": c.played[0], "them": c.played[1]},
            "games": self.series.games,
            "comps": {"blue": self.comp(Side::Blue), "red": self.comp(Side::Red)},
            "opponent_tendency": c.opp_tendency,
            "adjustments": c.adjustments,
            "can_undo": !self.series.history().is_empty(),
            "series_over": d.is_complete() && self.series.game_number() >= self.series.best_of as usize,
        })
        .to_string()
    }

    /// The series and the current draft, for storing between sessions.
    pub fn series_save_json(&self) -> String {
        serde_json::to_string(&self.series.save(&self.db)).unwrap()
    }

    /// Continues a stored series. On an error the current one is left as it is.
    pub fn series_restore(&mut self, saved: &str) -> Result<String, String> {
        let saved = serde_json::from_str(saved).map_err(|e| format!("invalid saved series: {e}"))?;
        self.series = draft_core::Series::restore(&self.db, &saved)?;
        Ok(self.draft_state_json())
    }

    pub fn draft_apply(&mut self, id: u32) -> Result<String, String> {
        let id = ChampId::try_from(id).map_err(|_| "unknown champion".to_string())?;
        self.series.apply(&self.db, id).map_err(|e| e.to_string())?;
        Ok(self.draft_state_json())
    }

    pub fn draft_apply_name(&mut self, name: &str) -> Result<String, String> {
        let id = self.db.lookup(name).ok_or_else(|| format!("unknown champion {name:?}"))?;
        self.draft_apply(id as u32)
    }

    pub fn draft_skip_ban(&mut self) -> Result<String, String> {
        self.series.skip_ban().map_err(|e| e.to_string())?;
        Ok(self.draft_state_json())
    }

    pub fn draft_undo(&mut self) -> String {
        self.series.undo();
        self.draft_state_json()
    }

    pub fn draft_reset(&mut self) -> String {
        self.series.reset_game();
        self.draft_state_json()
    }

    pub fn draft_next_game(&mut self, us_side: &str, first: &str) -> Result<String, String> {
        self.series.finish_game(parse_side(us_side)?, parse_side(first)?).map_err(|e| e.to_string())?;
        Ok(self.draft_state_json())
    }

    pub fn recommend_json(&self, depth: u8, beam: u8, width: u8) -> Result<String, String> {
        let (blue, red) = self.ctx_by_side();
        let cfg = SearchConfig { depth: depth.clamp(1, 8), beam: beam.clamp(1, 16), root_width: width.clamp(1, 30) };
        let r = recommend(&self.db, blue, red, &self.series.draft, cfg).ok_or("draft is complete")?;
        let mut v = serde_json::to_value(&r).unwrap();
        v["us"] = json!(r.side == self.series.us_side);
        v["is_ban"] = json!(r.action == Action::Ban);
        if !self.priority.is_empty() {
            for (rec, r) in v["recs"].as_array_mut().into_iter().flatten().zip(&r.recs) {
                rec["presence"] = json!(self.priority[r.champ as usize]);
            }
        }
        Ok(v.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine_with_league() -> Engine {
        let mut e = Engine::new();
        for g in argus_sim::sample_league(4, 5) {
            e.load_match(&serde_json::to_string(&g.doc).unwrap()).unwrap();
        }
        e
    }

    #[test]
    fn macro_api_fills_buffers() {
        let mut e = engine_with_league();
        let teams: Value = serde_json::from_str(&e.teams_json()).unwrap();
        assert_eq!(teams.as_array().unwrap().len(), 3);
        let v: Value = serde_json::from_str(&e.compute_ward_heatmap("Red Lynx", "dragon", 60).unwrap()).unwrap();
        assert!(v["windows"].as_u64().unwrap() > 0);
        let sum: f32 = e.heat().iter().sum();
        assert!((sum - v["wards_per_window"].as_f64().unwrap() as f32).abs() < 1e-3);
        let t: Value = serde_json::from_str(&e.compute_tracks("Red Lynx").unwrap()).unwrap();
        let last = t["tracks"].as_array().unwrap().last().unwrap();
        let end = last["offset"].as_u64().unwrap() as usize + 2 * last["points"].as_u64().unwrap() as usize;
        assert_eq!(end, e.tracks().len());
        let p: Value = serde_json::from_str(&e.profile_json("red lynx").unwrap()).unwrap();
        assert_eq!(p["games"], 8);
        assert!(p["jungle"]["per_game"][0]["track"].as_array().unwrap().is_empty());
        assert!(e.compute_ward_heatmap("Nobody", "all", 60).is_err());
        assert!(e.compute_ward_heatmap("Red Lynx", "atakhan", 60).is_err());
    }

    #[test]
    fn same_match_id_replaces() {
        let mut e = Engine::new();
        let g = &argus_sim::sample_league(1, 1)[0];
        let raw = serde_json::to_string(&g.doc).unwrap();
        let a: Value = serde_json::from_str(&e.load_match(&raw).unwrap()).unwrap();
        let b: Value = serde_json::from_str(&e.load_match(&raw).unwrap()).unwrap();
        assert_eq!((a["replaced"].as_bool(), b["replaced"].as_bool()), (Some(false), Some(true)));
        assert_eq!(serde_json::from_str::<Value>(&e.matches_json()).unwrap().as_array().unwrap().len(), 1);
        assert!(e.load_match("not json").is_err());
    }

    #[test]
    fn closed_loop_changes_weights_and_warnings() {
        let mut e = engine_with_league();
        let off: Value = serde_json::from_str(&e.set_teams("Team Azure", "Red Lynx", false)).unwrap();
        assert!(off["adjustments"].as_array().unwrap().is_empty());
        let on: Value = serde_json::from_str(&e.set_teams("Team Azure", "Red Lynx", true)).unwrap();
        let codes: Vec<&str> = on["adjustments"].as_array().unwrap().iter().map(|a| a["code"].as_str().unwrap()).collect();
        assert!(codes.contains(&"early_weight") && codes.contains(&"side_weight"), "{codes:?}");
        assert!(on["opponent_tendency"]["gank_top"].as_f64().unwrap() > 0.4);
    }

    #[test]
    fn opponent_match_history_drives_first_bans() {
        let mut e = engine_with_league();
        e.series_new("hard", 3, "blue", "blue").unwrap();
        let pool: Vec<String> = team_profile(&e.matches, "Red Lynx").unwrap().champion_pool.iter().map(|c| c.champion.clone()).collect();
        let names = |e: &Engine| -> Vec<String> {
            let r: Value = serde_json::from_str(&e.recommend_json(4, 6, 10).unwrap()).unwrap();
            r["recs"].as_array().unwrap().iter().take(3).map(|x| e.db.get(x["champ"].as_u64().unwrap() as u8).name.clone()).collect()
        };
        e.set_teams("Team Azure", "Red Lynx", false);
        let with_history = names(&e);
        // Comfort is a bonus, not an override: the #1 ban and most of the top 3 come from what they actually play.
        assert!(pool.contains(&with_history[0]), "top ban {with_history:?} not from Red Lynx pool {pool:?}");
        assert!(with_history.iter().filter(|n| pool.contains(n)).count() >= 2, "{with_history:?} vs {pool:?}");
        e.set_teams("Team Azure", "", false);
        let without = names(&e);
        assert_ne!(with_history, without, "opponent history should change the bans");
    }

    #[test]
    fn the_draft_shows_what_both_teams_have_played() {
        let mut e = engine_with_league();
        // A champion that is spelled in two ways, as in Riot's and in GRID's files, is one champion.
        let often = team_profile(&e.matches, "Red Lynx").unwrap().champion_pool[0].champion.clone();
        let mut uses: Vec<&mut String> = e.matches.iter_mut().flat_map(|m| &mut m.participants).map(|p| &mut p.champion).filter(|c| **c == often).collect();
        assert!(uses.len() > 1);
        uses.iter_mut().step_by(2).for_each(|c| **c = c.to_uppercase());
        let d: Value = serde_json::from_str(&e.set_teams("Team Azure", "Red Lynx", true)).unwrap();
        for (who, team) in [("us", "Team Azure"), ("them", "Red Lynx")] {
            let (h, p): (&Value, Value) = (&d["played"][who], serde_json::from_str(&e.profile_json(team).unwrap()).unwrap());
            assert_eq!((&h["games"], &h["pool"], &h["roster"]), (&p["games"], &p["champion_pool"], &p["roster"]), "both steps show the same");
            let pool = h["pool"].as_array().unwrap();
            for role in Role::ALL {
                let of = |list: &Value| list.as_array().unwrap().iter().filter(|c| c["role"] == json!(role)).map(|c| c["games"].as_u64().unwrap()).sum::<u64>();
                assert_eq!((of(&h["pool"]), of(&h["roster"])), (p["games"].as_u64().unwrap(), p["games"].as_u64().unwrap()), "{team} {role:?}");
            }
            assert!(pool.iter().all(|c| e.db.get(c["champ"].as_u64().unwrap() as u8).name == c["champion"].as_str().unwrap()));
            let mut seen: Vec<_> = pool.iter().map(|c| (c["champion"].to_string(), c["role"].to_string(), c["player"].to_string())).collect();
            seen.sort();
            seen.dedup();
            assert_eq!(seen.len(), pool.len());
        }
        let none: Value = serde_json::from_str(&e.set_teams("Team Azure", "", true)).unwrap();
        assert_eq!(none["played"]["them"], json!({"games": 0, "pool": [], "roster": [], "drafts": 0, "bans": [], "bans_against": []}));
    }

    #[test]
    fn former_players_and_the_games_themselves_are_told_apart() {
        let mut e = engine_with_league();
        let team = "Red Lynx";
        let ids: Vec<usize> = (0..e.matches.len()).filter(|&i| e.matches[i].side_of(team).is_some()).collect();
        let profile = |e: &Engine| -> Value { serde_json::from_str(&e.profile_json(team).unwrap()).unwrap() };
        let recent = |v: &Value| v["roster"].as_array().unwrap().iter().map(|p| (p["player"].as_str().unwrap().to_string(), p["recent"].as_bool().unwrap(), p["games"].as_u64().unwrap())).collect::<Vec<_>>();
        // The last game in the list is the newest; until six games before it somebody else played top.
        let old = ids.len() - 6;
        for (k, &i) in ids.iter().enumerate() {
            let m = &mut e.matches[i];
            let side = m.side_of(team).unwrap();
            m.info.winner = Some(if k % 2 == 0 { side } else { side.other() });
            if k < old {
                m.participants.iter_mut().find(|p| p.side == side && p.role == Role::Top).unwrap().player = "Formerly".into();
            }
        }
        e.games_changed(); // the games were changed behind the engine's back
        assert!(recent(&profile(&e)).iter().all(|p| p.1), "without dates nobody is a former player");
        for (k, &i) in ids.iter().enumerate() {
            e.matches[i].info.date = format!("2026-03-{:02}T10:00:00Z", k + 1);
        }
        e.games_changed();
        let p = profile(&e);
        let roster = recent(&p);
        assert_eq!(roster.len(), 6);
        assert_eq!((roster[0].1, roster[0].2), (true, 6), "the present top laner comes first, although with fewer games");
        assert_eq!(roster[1], ("Formerly".into(), false, old as u64));
        let games = p["jungle"]["per_game"].as_array().unwrap();
        for (k, g) in games.iter().enumerate() {
            let m = &e.matches[ids[k]];
            assert_eq!((g["won"].as_bool(), g["date"].as_str()), (Some(k % 2 == 0), Some(m.info.date.as_str())));
            assert!(g["opponent"] != team && m.teams.iter().any(|t| g["opponent"] == t.as_str()));
        }
    }

    #[test]
    fn bans_are_counted_for_and_against_a_team() {
        let mut e = engine_with_league();
        let team = "Red Lynx";
        let mut n = 0;
        for m in e.matches.iter_mut().filter(|m| m.side_of(team).is_some()) {
            let side = m.side_of(team).unwrap();
            let ban = |side, champion: &str| argus_domain::DraftMove { side, ban: true, champion: champion.into() };
            m.info.draft = vec![ban(side, "Azir"), ban(side, if n % 2 == 0 { "Vi" } else { "Zed" }), ban(side.other(), "MonkeyKing"), ban(side.other(), "Wukong")];
            n += 1;
        }
        e.games_changed();
        let p: Value = serde_json::from_str(&e.profile_json(team).unwrap()).unwrap();
        let list = |k: &str| p[k].as_array().unwrap().iter().map(|b| (b["champion"].as_str().unwrap().to_string(), b["games"].as_u64().unwrap())).collect::<Vec<_>>();
        assert_eq!(p["drafts"], json!(n));
        assert_eq!(list("bans")[0], ("Azir".into(), n as u64));
        assert_eq!(list("bans").iter().map(|b| b.1).sum::<u64>(), 2 * n as u64);
        assert_eq!(list("bans_against"), vec![("Wukong".into(), 2 * n as u64)], "two spellings, one champion");
        let d: Value = serde_json::from_str(&e.set_teams("Team Azure", team, true)).unwrap();
        assert_eq!(d["played"]["them"]["bans"], p["bans"]);
    }

    #[test]
    fn scenario_tools_use_scouting_and_draft() {
        let mut e = engine_with_league();
        e.set_teams("Team Azure", "Red Lynx", true);
        let inputs: Value = serde_json::from_str(&e.scenario_inputs_json()).unwrap();
        assert_eq!(inputs["opponent_team"], "Red Lynx");
        assert!(inputs["opponent"]["gank_share"][0].as_f64().unwrap() > 0.4);
        assert_eq!(inputs["neutral_roles"]["us"], 5, "no picks yet");
        let s: Value = serde_json::from_str(&e.scenario_suggest_json()).unwrap();
        let sc = s["scenarios"].as_array().unwrap();
        assert_eq!(sc.len(), 3);
        assert_eq!(sc[0]["template"], "punish_gank");
        // Draft a few picks, then the comps are no longer neutral.
        for _ in 0..10 {
            let r: Value = serde_json::from_str(&e.recommend_json(2, 4, 4).unwrap()).unwrap();
            e.draft_apply(r["recs"][0]["champ"].as_u64().unwrap() as u32).unwrap();
        }
        let inputs: Value = serde_json::from_str(&e.scenario_inputs_json()).unwrap();
        assert!(inputs["neutral_roles"]["us"].as_u64().unwrap() < 5);
        // Simulate the suggestions against the default baseline.
        let plans: Vec<Value> = sc.iter().enumerate().map(|(i, x)| json!({"id": format!("s{i}"), "plan": x["plan"]})).collect();
        let req = json!({"plans": plans, "runs": 1000, "seed": 9, "sensitivity": true}).to_string();
        let out: Value = serde_json::from_str(&e.simulate_json(&req).unwrap()).unwrap();
        assert_eq!(out["results"].as_array().unwrap().len(), 3);
        let r0 = &out["results"][0];
        let w = r0["result"]["win_rate"].as_f64().unwrap();
        let b = out["baseline"]["win_rate"].as_f64().unwrap();
        assert!((r0["delta_win"].as_f64().unwrap() - (w - b)).abs() < 1e-6);
        assert!(r0["suggestions"].as_array().unwrap().len() <= 3);
        assert_eq!(out["result"], Value::Null);
        // Same request twice gives identical numbers (seeded).
        assert_eq!(e.simulate_json(&req).unwrap(), e.simulate_json(&req).unwrap());
        assert!(e.simulate_json(r#"{"plans":[]}"#).is_err());
        assert!(e.simulate_json(r#"{"plans":[{"id":"x","plan":{"jungle_start":"middle"}}]}"#).is_err());
    }

    #[test]
    fn simulator_and_draft_read_the_same_table() {
        use draft_core::champions as d;
        use scenario_core::sim as s;
        assert_eq!([d::PHYS, d::MAGIC, d::TANK, d::CC, d::CLEAR, d::SIDE, d::EARLY], [s::PHYS, s::MAGIC, s::TANK, s::CC, s::CLEAR, s::SIDE, s::EARLY]);
    }

    #[test]
    fn a_draft_can_start_on_the_red_side_and_hold_surprises() {
        let mut e = Engine::new();
        let state = |j: String| serde_json::from_str::<Value>(&j).unwrap();
        let s = state(e.series_new("hard", 3, "blue", "red").unwrap());
        assert_eq!((s["first"].as_str(), s["current"]["side"].as_str(), s["current"]["us"].as_bool(), s["steps"][6]["side"].as_str()), (Some("red"), Some("red"), Some(false), Some("red")));
        for _ in 0..6 {
            e.draft_skip_ban().unwrap();
        }
        // Red: Annie mid and Taliyah bot, as in a professional game of 2026. The table knows Taliyah only as mid and jungle.
        for n in ["Annie", "Ornn", "Vi", "Taliyah", "Nautilus"] {
            e.draft_apply_name(n).unwrap_or_else(|x| panic!("{n}: {x}"));
        }
        let mut s = state(e.draft_apply_name("Jinx").unwrap());
        assert_eq!(s["comps"]["red"]["roles"].as_array().unwrap().len(), 3);
        for _ in 0..4 {
            s = state(e.draft_skip_ban().unwrap());
        }
        assert_eq!(s["current"]["side"], "blue");
        // The recommendations still make sense around it, and the simulator knows all five roles.
        while !s["complete"].as_bool().unwrap() {
            let r = state(e.recommend_json(2, 4, 4).unwrap());
            s = state(e.draft_apply(r["recs"][0]["champ"].as_u64().unwrap() as u32).unwrap());
        }
        for side in ["blue", "red"] {
            let mut roles: Vec<&str> = s["comps"][side]["roles"].as_array().unwrap().iter().map(|r| r[0].as_str().unwrap()).collect();
            roles.sort();
            assert_eq!(roles, ["bot", "jungle", "mid", "support", "top"]);
        }
        assert_eq!(state(e.scenario_inputs_json())["neutral_roles"], json!({"us": 0, "them": 0}));
        assert!(e.draft_next_game("red", "blue").is_ok());
        assert!(e.series_new("hard", 3, "blue", "green").is_err());
    }

    #[test]
    fn a_simulated_game_can_be_watched() {
        let mut e = engine_with_league();
        e.set_teams("Team Azure", "Red Lynx", true);
        let plan = serde_json::to_value(scenario_core::Plan { first_gank: scenario_core::plan::GankLane::Top, ..Default::default() }).unwrap();
        let ask = |e: &mut Engine, which: &str| serde_json::from_str::<Value>(&e.replay_json(&json!({"plan": plan, "which": which, "runs": 300, "seed": 5}).to_string()).unwrap()).unwrap();
        let r = ask(&mut e, "typical");
        let rows = |r: &Value, k: &str| r[k]["rows"].as_u64().unwrap() as usize;
        assert_eq!(e.scene().len(), 20 * (rows(&r, "plan") + rows(&r, "default")));
        assert_eq!(r["default"]["offset"].as_u64().unwrap() as usize, 20 * rows(&r, "plan"));
        assert!(e.scene().iter().all(|v| (0.0..=15_000.0).contains(v)));
        let kinds: Vec<&str> = r["plan"]["events"].as_array().unwrap().iter().map(|x| x["kind"].as_str().unwrap()).collect();
        assert!(kinds.contains(&"dragon") && kinds.contains(&"our_gank") && kinds.last() == Some(&"end"), "{kinds:?}");
        assert_eq!(ask(&mut e, "won")["plan"]["win"], true);
        // The same numbers as the simulation shows.
        let sim: Value = serde_json::from_str(&e.simulate_json(&json!({"plans": [{"id": "a", "plan": plan}], "runs": 300, "seed": 5}).to_string()).unwrap()).unwrap();
        assert!((sim["results"][0]["result"]["win_rate"].as_f64().unwrap() * 300.0 - r["won"].as_f64().unwrap()).abs() < 1e-3);
        // Their jungler walks a scouted way: the first clear is one of the tracks on the Scout map.
        assert!(e.their_paths().iter().any(|p| p.as_ref().is_some_and(|p| p.len() >= 40)));
        assert!(e.replay_json("{}").is_err());
        assert_eq!(e.replay_json(&json!({"plan": scenario_core::Plan::default(), "which": "only_plan"}).to_string()).unwrap(), "null");
    }

    #[test]
    fn full_fearless_series_through_the_facade() {
        let mut e = engine_with_league();
        e.series_new("hard", 3, "blue", "blue").unwrap();
        e.set_teams("Team Azure", "Red Lynx", true);
        // Let the engine draft both sides with its own top recommendation.
        for game in 0..3 {
            for _ in 0..20 {
                let r: Value = serde_json::from_str(&e.recommend_json(3, 5, 6).unwrap()).unwrap();
                let id = r["recs"][0]["champ"].as_u64().unwrap() as u32;
                e.draft_apply(id).unwrap();
            }
            let st: Value = serde_json::from_str(&e.draft_state_json()).unwrap();
            assert_eq!(st["complete"], true);
            for side in ["blue", "red"] {
                assert!(st["comps"][side]["roles"].is_array(), "game {game} {side}: roles not assignable");
            }
            if game < 2 {
                e.draft_next_game(if game == 0 { "red" } else { "blue" }, "blue").unwrap();
            } else {
                assert_eq!(st["series_over"], true);
                assert!(e.draft_next_game("blue", "blue").is_err());
            }
        }
        let st: Value = serde_json::from_str(&e.draft_state_json()).unwrap();
        // 2 finished games × 10 picks are locked for both teams under hard fearless.
        assert_eq!(st["locked"]["us"].as_array().unwrap().len(), 20);
        assert!(e.recommend_json(3, 5, 6).is_err());
    }
}
