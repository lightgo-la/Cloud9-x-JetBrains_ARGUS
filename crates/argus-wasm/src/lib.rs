//! The Wasm binary of the page: scouting, draft and scenarios. (The import of professional games is a second one, `argus-import`.)
//!
//! Zero-copy contract: `heat_ptr()/heat_len()`, `tracks_ptr()/tracks_len()` and `scene_ptr()/scene_len()`
//! point into Wasm linear memory. JS wraps them with
//! `new Float32Array(wasm.memory.buffer, ptr, len)`. A view is invalidated
//! whenever memory grows, so JS must re-create it after every engine call.

pub mod engine;

use engine::Engine;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console)]
    fn error(s: &str);
}

#[wasm_bindgen(start)]
pub fn start() {
    std::panic::set_hook(Box::new(|info| error(&format!("argus panic: {info}"))));
}

fn js(e: String) -> JsError {
    JsError::new(&e)
}

#[wasm_bindgen]
pub struct Argus {
    e: Engine,
}

impl Default for Argus {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl Argus {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Argus {
        Argus { e: Engine::new() }
    }

    // --- data
    pub fn load_match(&mut self, raw: &str) -> Result<String, JsError> {
        self.e.load_match(raw).map_err(js)
    }
    pub fn clear_matches(&mut self) {
        self.e.clear_matches()
    }
    pub fn matches(&self) -> String {
        self.e.matches_json()
    }
    pub fn teams(&self) -> String {
        self.e.teams_json()
    }
    pub fn profile(&self, team: &str) -> Result<String, JsError> {
        self.e.profile_json(team).map_err(js)
    }

    // --- MacroCore buffers
    pub fn compute_ward_heatmap(&mut self, team: &str, monster: &str, window_s: u32) -> Result<String, JsError> {
        self.e.compute_ward_heatmap(team, monster, window_s).map_err(js)
    }
    pub fn compute_position_heatmap(&mut self, team: &str, role: &str, from_s: u32, to_s: u32) -> Result<String, JsError> {
        self.e.compute_position_heatmap(team, role, from_s, to_s).map_err(js)
    }
    pub fn compute_tracks(&mut self, team: &str) -> Result<String, JsError> {
        self.e.compute_tracks(team).map_err(js)
    }
    pub fn heat_ptr(&self) -> *const f32 {
        self.e.heat().as_ptr()
    }
    pub fn heat_len(&self) -> usize {
        self.e.heat().len()
    }
    pub fn tracks_ptr(&self) -> *const f32 {
        self.e.tracks().as_ptr()
    }
    pub fn tracks_len(&self) -> usize {
        self.e.tracks().len()
    }

    // --- DraftCore
    pub fn champions(&self) -> String {
        self.e.champions_json()
    }
    pub fn series_new(&mut self, mode: &str, best_of: u8, us_side: &str, first: &str) -> Result<String, JsError> {
        self.e.series_new(mode, best_of, us_side, first).map_err(js)
    }
    pub fn load_draft_meta(&mut self, json: &str) -> Result<String, JsError> {
        self.e.load_draft_meta(json).map_err(js)
    }
    pub fn series_save(&self) -> String {
        self.e.series_save_json()
    }
    pub fn series_restore(&mut self, saved: &str) -> Result<String, JsError> {
        self.e.series_restore(saved).map_err(js)
    }
    pub fn set_teams(&mut self, us: &str, them: &str, link: bool) -> String {
        self.e.set_teams(us, them, link)
    }
    pub fn adjustments(&self, team: &str) -> Result<String, JsError> {
        self.e.adjustments_json(team).map_err(js)
    }
    pub fn draft_state(&self) -> String {
        self.e.draft_state_json()
    }
    pub fn draft_apply(&mut self, id: u32) -> Result<String, JsError> {
        self.e.draft_apply(id).map_err(js)
    }
    pub fn draft_apply_name(&mut self, name: &str) -> Result<String, JsError> {
        self.e.draft_apply_name(name).map_err(js)
    }
    pub fn draft_skip_ban(&mut self) -> Result<String, JsError> {
        self.e.draft_skip_ban().map_err(js)
    }
    pub fn draft_undo(&mut self) -> String {
        self.e.draft_undo()
    }
    pub fn draft_reset(&mut self) -> String {
        self.e.draft_reset()
    }
    pub fn draft_next_game(&mut self, us_side: &str, first: &str) -> Result<String, JsError> {
        self.e.draft_next_game(us_side, first).map_err(js)
    }
    pub fn scenario_inputs(&self) -> String {
        self.e.scenario_inputs_json()
    }
    pub fn scenario_suggest(&self) -> String {
        self.e.scenario_suggest_json()
    }
    pub fn map(&self) -> String {
        engine::Engine::map_json()
    }
    pub fn replay(&mut self, request: &str) -> Result<String, JsError> {
        self.e.replay_json(request).map_err(js)
    }
    pub fn scene_ptr(&self) -> *const f32 {
        self.e.scene().as_ptr()
    }
    pub fn scene_len(&self) -> usize {
        self.e.scene().len()
    }
    pub fn simulate(&self, request: &str) -> Result<String, JsError> {
        self.e.simulate_json(request).map_err(js)
    }
    pub fn recommend(&self, depth: u8, beam: u8, width: u8) -> Result<String, JsError> {
        self.e.recommend_json(depth, beam, width).map_err(js)
    }
}
