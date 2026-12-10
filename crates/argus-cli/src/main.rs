//! `argus` — sample generator, offline analysis and native benchmarks.
//!
//!   argus gen <dir> [--games-per-pair N] [--seed S]
//!   argus analyze <file.json>... --team NAME
//!   argus bench [--samples <dir>]
//!   argus import [--data DIR] [--out DIR] [--since YYYY-MM-DD]   (GRID hackathon data -> local library)

use argus_domain::adapter::parse_any;
use argus_domain::{MatchTimeline, Monster};
use argus_sim::riot_export::to_riot_bundle;
use argus_sim::{add_schedule, sample_league};
use draft_core::eval::weights_vs;
use draft_core::search::{SearchConfig, recommend};
use draft_core::{ChampSet, ChampionDb, DraftState, OpponentTendency, TeamContext};
use macro_core::heatmap::{CELLS, WINDOW_MS, objective_vision};
use macro_core::{team_games, team_profile};
use std::path::{Path, PathBuf};
use std::time::Instant;

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("gen") => generate(&args[1..]),
        Some("analyze") => analyze(&args[1..]),
        Some("bench") => bench(&args[1..]),
        Some("import") => import(&args[1..]),
        _ => Err("usage:\n  argus gen <dir> [--games-per-pair N] [--seed S]\n  argus analyze <file.json>... --team NAME\n  argus bench [--samples <dir>]\n  argus import [--data DIR] [--out DIR] [--since YYYY-MM-DD]".to_string()),
    };
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

fn generate(args: &[String]) -> Result<(), String> {
    let dir = PathBuf::from(args.first().ok_or("gen: missing output directory")?);
    let per_pair: usize = arg_value(args, "--games-per-pair").map(|v| v.parse().ok().filter(|&n| n > 0).ok_or("bad --games-per-pair: a number from 1")).transpose()?.unwrap_or(8);
    let seed: u64 = arg_value(args, "--seed").map(|v| v.parse().map_err(|_| "bad --seed")).transpose()?.unwrap_or(2026);
    std::fs::create_dir_all(dir.join("riot")).map_err(|e| e.to_string())?;
    let mut games = sample_league(per_pair, seed);
    add_schedule(&mut games);
    let mut files = Vec::new();
    let mut truths = Vec::new();
    let mut bytes = 0usize;
    for g in &games {
        let name = format!("{}.json", g.doc.game_id);
        let raw = serde_json::to_string(&g.doc).map_err(|e| e.to_string())?;
        bytes += raw.len();
        std::fs::write(dir.join(&name), raw).map_err(|e| e.to_string())?;
        files.push(name);
        truths.push(&g.truth);
    }
    // One Riot Match-V5 sample (60 s frames, ward positions missing) to show the second adapter.
    let riot_name = format!("riot/{}-riot.json", games[0].doc.game_id);
    std::fs::write(dir.join(&riot_name), serde_json::to_string(&to_riot_bundle(&games[0].doc, 60_000)).unwrap()).map_err(|e| e.to_string())?;
    let manifest = serde_json::json!({
        "generated_by": "argus gen", "seed": seed, "games_per_pair": per_pair,
        "note": "Synthetic matches with planted team tendencies — not real match data.",
        "files": files, "riot_sample": riot_name,
    });
    std::fs::write(dir.join("manifest.json"), serde_json::to_string_pretty(&manifest).unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("truth.json"), serde_json::to_string_pretty(&truths).unwrap()).map_err(|e| e.to_string())?;
    println!("wrote {} games ({:.1} MB) + 1 Riot sample to {}", games.len(), bytes as f64 / 1e6, dir.display());
    Ok(())
}

/// Where the app looks for the library, too (`server/server.mjs`).
fn default_library() -> Option<PathBuf> {
    std::env::var_os("ARGUS_LIBRARY").map(PathBuf::from).or_else(|| Some(home()?.join(".argus-lol").join("library")))
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

fn import(args: &[String]) -> Result<(), String> {
    use argus_grid::library;
    let data = arg_value(args, "--data").map(PathBuf::from).or_else(|| std::env::var_os("STL_DATA_DIR").map(PathBuf::from)).unwrap_or_else(|| "../stl-hackathon-2026-grid-starter".into());
    let out = arg_value(args, "--out").map(PathBuf::from).or_else(default_library).ok_or("import: no home folder — pass --out DIR")?;
    let since = arg_value(args, "--since").unwrap_or_default();
    if let Some(repo) = library::inside_repository(&out) {
        // Some people keep their whole home folder under version control. The library ignores itself there
        // (`.gitignore` with `*`), but a project is no place for it.
        if home().is_some_and(|h| h == repo) {
            eprintln!("note: your home folder {} is a git repository; the library is written with a .gitignore that keeps it out", repo.display());
        } else {
            return Err(format!("import: {} is inside the repository {} — the data is licensed and must not be committed; choose a folder outside (--out DIR)", out.display(), repo.display()));
        }
    }
    let t = Instant::now();
    let corpus = library::read_corpus(&data).map_err(|e| format!("{e}\nimport: clone https://github.com/cloud9esports/stl-hackathon-2026-grid-starter (hackathon participants only) and pass --data DIR"))?;
    let index = library::write(&corpus, &out, &since)?;
    println!("{} games of {} teams ({} skipped as invalid) -> {} ({:.0} MB, {:.1} s)", index.games.len(), index.teams.len(), corpus.skipped.len(), out.display(), index.games.iter().map(|g| g.bytes).sum::<usize>() as f64 / 1e6, t.elapsed().as_secs_f64());
    println!("Licensed for the hackathon project only: do not commit, publish or share this folder.");
    Ok(())
}

fn load(paths: &[PathBuf]) -> Result<(Vec<MatchTimeline>, f64, usize), String> {
    let mut out = Vec::new();
    let mut ms = 0.0;
    let mut bytes = 0;
    for p in paths {
        let raw = std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?;
        bytes += raw.len();
        let t = Instant::now();
        out.push(parse_any(&raw).map_err(|e| format!("{}: {e}", p.display()))?);
        ms += t.elapsed().as_secs_f64() * 1e3;
    }
    Ok((out, ms, bytes))
}

fn analyze(args: &[String]) -> Result<(), String> {
    let team = arg_value(args, "--team").ok_or("analyze: --team NAME is required")?;
    let paths: Vec<PathBuf> = args.iter().take_while(|a| *a != "--team").map(PathBuf::from).collect();
    let (matches, parse_ms, _) = load(&paths)?;
    let t = Instant::now();
    let p = team_profile(&matches, &team).ok_or(format!("no games for {team}"))?;
    let ms = t.elapsed().as_secs_f64() * 1e3;
    let td = &p.tendency;
    println!("{} — {} games ({} blue / {} red); parse {parse_ms:.1} ms, analysis {ms:.1} ms", p.team, p.games, p.blue_games, p.red_games);
    println!("  jungle start: topside {} / botside {} / unknown {}", p.jungle.topside, p.jungle.botside, p.jungle.unknown_start);
    println!("  level-1 invades: {}/{}", p.jungle.invades, p.games);
    for c in p.jungle.clusters.iter().take(4) {
        println!("  path [{:?}] {} — {}x", c.side, c.signature, c.count);
    }
    let lanes = ["top", "mid", "bot"];
    for i in 0..3 {
        if p.jungle.first_gank[i] > 0 {
            println!("  first gank {}: {}x (avg {:.0}s)", lanes[i], p.jungle.first_gank[i], p.jungle.mean_first_gank_s[i]);
        }
    }
    println!("  dragon vision: {:.1} wards / window ({:.0}% near pit)", p.dragon_vision.wards_per_window, p.dragon_vision.near_pit_share * 100.0);
    println!("  lane swap {:.0}%, ADC mid after 14:00 {:.0}%", td.lane_swap_rate * 100.0, td.adc_mid_rate * 100.0);
    println!("  late formation: 1-3-1 {:.0}%, 1-4 {:.0}%, grouped {:.0}% → {:?}", td.split_131 * 100.0, td.split_14 * 100.0, td.grouped * 100.0, p.split.dominant);
    println!("  early aggression index {:.2}", td.early_aggression);
    if p.jungle.low_resolution {
        println!("  ! positions every {} s — pathing is interpolated", p.jungle.sample_interval_ms / 1000);
    }
    Ok(())
}

fn time<F: FnMut()>(iters: u32, mut f: F) -> f64 {
    f();
    let t = Instant::now();
    for _ in 0..iters {
        f();
    }
    t.elapsed().as_secs_f64() * 1e6 / iters as f64
}

fn bench(args: &[String]) -> Result<(), String> {
    let db = ChampionDb::builtin();
    let neutral = TeamContext::default();
    let (w, _) = weights_vs(&OpponentTendency { early_aggression: 0.6, split_131: 0.5, split_14: 0.1, gank_top: 0.6 });
    let wary = TeamContext { weights: w, comfort: vec![], ..Default::default() };
    println!("DraftCore ({} champions)", db.len());
    let mut s0 = DraftState::new([ChampSet::EMPTY; 2]);
    let names = ["Azir", "Rell", "Vi", "Jinx", "Orianna", "Sejuani", "Caitlyn"];
    for n in names {
        s0.apply_checked(&db, db.lookup(n).unwrap()).unwrap();
    }
    let all = db.all();
    println!("  bitmask availability (pickable set, 192-bit AND/NOT): {:.1} ns", time(2_000_000, || {
        std::hint::black_box(std::hint::black_box(&s0).pickable(argus_domain::Side::Red, std::hint::black_box(all)));
    }) * 1e3);
    for (depth, beam, width) in [(2u8, 6u8, 12u8), (3, 6, 12), (4, 6, 12), (5, 5, 10), (6, 4, 8)] {
        let cfg = SearchConfig { depth, beam, root_width: width };
        let r = recommend(&db, &wary, &neutral, &s0, cfg).unwrap();
        let us = time(20, || {
            std::hint::black_box(recommend(&db, &wary, &neutral, &s0, cfg));
        });
        println!("  recommend depth {depth} beam {beam} width {width}: {:>9.0} µs  ({} nodes, {:.2} µs/node) → {}", us, r.nodes, us / r.nodes as f64, db.get(r.recs[0].champ).name);
    }

    let dir = arg_value(args, "--samples").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("web/samples"));
    if !Path::new(&dir).join("manifest.json").exists() {
        println!("MacroCore: no samples at {} (run `argus gen {}` first)", dir.display(), dir.display());
        return Ok(());
    }
    let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
    let paths: Vec<PathBuf> = manifest["files"].as_array().unwrap().iter().map(|f| dir.join(f.as_str().unwrap())).collect();
    let (matches, parse_ms, bytes) = load(&paths)?;
    let positions: usize = matches.iter().map(|m| m.position_count()).sum();
    println!("MacroCore ({} games, {:.1} MB JSON, {} position samples)", matches.len(), bytes as f64 / 1e6, positions);
    println!("  parse (adapter → timeline): {:.1} ms total, {:.1} MB/s", parse_ms, bytes as f64 / 1e3 / parse_ms);
    let games = team_games(&matches, "Red Lynx");
    let mut grid = vec![0.0; CELLS];
    println!("  dragon ward heatmap ({} games): {:.0} µs", games.len(), time(50, || {
        std::hint::black_box(objective_vision(&games, Some(Monster::Dragon), WINDOW_MS, &mut grid));
    }));
    println!("  full team profile: {:.1} ms", time(5, || {
        std::hint::black_box(team_profile(&matches, "Red Lynx"));
    }) / 1e3);
    Ok(())
}
