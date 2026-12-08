//! argus-qa — large randomised QC and QA campaigns.
//!
//!   argus-qa qc [--runs 10000] [--seed S]      (rules: drafts, files, saves, simulator, suggestions)
//!   argus-qa qa [--runs 1000]  [--seed S]
//!
//! Reports go to target/qa/{qc,qa}-report.json; exit code 1 if any hard check failed.

mod effects;
mod features;
mod grid;
mod plans;
mod qa;
mod qc;
mod real;
mod scene;
mod tally;

use argus_sim::Rng;
use draft_core::ChampionDb;
use std::time::Instant;
use tally::Book;

fn arg<T: std::str::FromStr>(args: &[String], flag: &str, default: T) -> T {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn write(name: &str, v: &serde_json::Value) {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/qa");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(name), serde_json::to_string_pretty(v).unwrap()).unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    tally::quiet_panics();
    let db = ChampionDb::builtin();
    match args.first().map(String::as_str) {
        Some("qc") => {
            let runs: u64 = arg(&args, "--runs", 10_000);
            let seed: u64 = arg(&args, "--seed", 20_261_206);
            let pool = qc::FuzzPool::new();
            let parts = features::Parts::new();
            let (mut draft, mut adapter, mut mac, mut feat) = (Book::default(), Book::default(), Book::default(), Book::default());
            let t0 = Instant::now();
            for i in 0..runs {
                let mut rng = Rng::new(seed.wrapping_add(i.wrapping_mul(0x9E37_79B9)));
                if let Err(p) = tally::guarded(|| qc::draft_run(i, &mut rng, &db, &mut draft)) {
                    draft.check("draft: no panic", false, || format!("run {i}: {p}"));
                }
                qc::adapter_run(i, &mut rng, &pool, &mut adapter);
                qc::macro_run(i, &mut rng, &mut mac);
                // Own random numbers, so that the three campaigns above stay comparable with earlier reports.
                features::run(i, &mut Rng::new(seed ^ i.wrapping_mul(0xA24B_AED4_963E_E407)), &parts, &db, &mut feat);
                if (i + 1) % 1000 == 0 {
                    eprintln!("qc {}/{runs} ({:.0}s)", i + 1, t0.elapsed().as_secs_f64());
                }
            }
            draft.print(&format!("QC draft ({runs} series)"));
            adapter.print(&format!("QC adapters ({runs} mutated files)"));
            mac.print(&format!("QC macro ({runs} malformed timelines)"));
            feat.print(&format!("QC saves, simulator, suggestions, statistics, GRID feeds ({runs} of each)"));
            let fails = draft.failures() + adapter.failures() + mac.failures() + feat.failures();
            println!("\nQC: {runs} runs, {fails} failed checks, {:.1}s", t0.elapsed().as_secs_f64());
            write("qc-report.json", &serde_json::json!({"runs": runs, "seed": seed, "draft": draft, "adapter": adapter, "macro": mac, "features": feat}));
            std::process::exit((fails > 0) as i32);
        }
        Some("qa") => {
            let runs: u64 = arg(&args, "--runs", 1_000);
            let seed: u64 = arg(&args, "--seed", 7_000_000);
            let (mut analysis, mut riot, mut draft, mut plans) = (Book::default(), Book::default(), Book::default(), Book::default());
            let mut worth = plans::PlanStats::default();
            let mut extra = qa::QaExtra::default();
            let t0 = Instant::now();
            for i in 0..runs {
                let s = seed.wrapping_add(i * 104_729);
                qa::game_run(i, s, &mut analysis, &mut riot, &mut extra);
                if let Err(p) = tally::guarded(|| qa::draft_run(i, s, &db, &mut draft, &mut extra.draft)) {
                    draft.check("draft: no panic", false, || format!("run {i}: {p}"));
                }
                plans::run(i, s, &db, &mut plans, &mut worth);
                if (i + 1) % 100 == 0 {
                    eprintln!("qa {}/{runs} ({:.0}s)", i + 1, t0.elapsed().as_secs_f64());
                }
            }
            analysis.print(&format!("QA analysis accuracy ({runs} games × 2 sides)"));
            riot.print("QA same games via Riot Match-V5 (60 s frames)");
            draft.print(&format!("QA draft quality ({runs} drafts)"));
            plans.print(&format!("QA suggested plans ({runs} matchups)"));
            println!("Plan against the default plan: plans, average points, noticeably better / worse");
            for (name, (n, sum, up, down)) in &worth.0 {
                println!("  {name:<17} {n:>5}  {:+5.1}  {:>3.0}% / {:.0}%", sum / *n as f64 * 100.0, *up as f64 / *n as f64 * 100.0, *down as f64 / *n as f64 * 100.0);
            }
            let d = &extra.draft;
            let n = d.games.max(1) as f64;
            let mut lat = d.recommend_ms.clone();
            lat.sort_by(|a, b| a.total_cmp(b));
            let pctl = |q: f64| lat.get(((lat.len() as f64 - 1.0) * q) as usize).copied().unwrap_or(0.0);
            let mut errs = extra.gank_time_error_s.clone();
            errs.sort_by(|a, b| a.total_cmp(b));
            println!("\nDraft: engine score {:.1} vs random {:.1}; warnings/comp {:.2} vs {:.2}; engine wins {:.1}%", d.engine_score / n, d.random_score / n, d.engine_warnings as f64 / n, d.random_warnings as f64 / n, d.engine_wins_vs_random as f64 / n * 100.0);
            println!("Engine warnings: {:?}", d.warning_counts);
            println!("Closed loop: side-lane avg +{:.2} over {} cases, early avg +{:.2} over {} cases", d.link_side_gain / d.link_side_cases.max(1) as f64, d.link_side_cases, d.link_early_gain / d.link_early_cases.max(1) as f64, d.link_early_cases);
            println!("Counter-warnings per comp vs that opponent: linked {:.3} vs unlinked {:.3} ({} cases)", d.counter_warn_linked as f64 / d.counter_cases.max(1) as f64, d.counter_warn_unlinked as f64 / d.counter_cases.max(1) as f64, d.counter_cases);
            println!("Recommend latency (depth 4, native): p50 {:.2} ms, p95 {:.2} ms, max {:.2} ms", pctl(0.5), pctl(0.95), pctl(1.0));
            if !errs.is_empty() {
                println!("First-gank time error: median {:.1}s, p5 {:.1}s, p95 {:.1}s", errs[errs.len() / 2], errs[errs.len() / 20], errs[errs.len() * 19 / 20]);
            }
            println!("\nQA: {runs} runs in {:.1}s", t0.elapsed().as_secs_f64());
            write("qa-report.json", &serde_json::json!({"runs": runs, "seed": seed, "analysis": analysis, "riot": riot, "draft": draft, "plans": plans, "plan_worth": worth, "draft_stats": {
                "engine_score": d.engine_score / n, "random_score": d.random_score / n, "warning_counts": d.warning_counts,
                "latency_ms": {"p50": pctl(0.5), "p95": pctl(0.95), "max": pctl(1.0)}}}));
            let hard = analysis.failures() + riot.failures() + draft.failures() + plans.failures();
            println!("QA: {hard} checks missed their target");
            std::process::exit((hard > 0) as i32);
        }
        Some("effects") => {
            if let Err(e) = effects::run(&grid::data_dir(args.get(1))) {
                eprintln!("{e}");
                std::process::exit(2);
            }
        }
        Some("grid") => match grid::run(&grid::data_dir(args.get(1)), std::path::Path::new(args.get(2).map(String::as_str).unwrap_or("target/real"))) {
            Ok(ok) => std::process::exit(!ok as i32),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(2);
            }
        },
        Some("scene") => match scene::run(&grid::data_dir(args.get(1))) {
            Ok(ok) => std::process::exit(!ok as i32),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(2);
            }
        },
        Some("real") => match real::run(std::path::Path::new(args.get(1).map(String::as_str).unwrap_or("target/real"))) {
            Ok(ok) => std::process::exit(!ok as i32),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(2);
            }
        },
        Some("trace") => {
            let run: u64 = arg(&args, "--run", 0);
            let seed: u64 = arg(&args, "--seed", 7_000_000);
            let side = if arg(&args, "--side", "blue".to_string()) == "red" { argus_domain::Side::Red } else { argus_domain::Side::Blue };
            qa::trace(run, seed.wrapping_add(run * 104_729), side);
        }
        _ => {
            eprintln!("usage: argus-qa qc [--runs N] [--seed S] | argus-qa qa [--runs N] [--seed S] | argus-qa real [DIR] | argus-qa grid [DIR] | argus-qa effects [DIR] | argus-qa scene [DIR]");
            std::process::exit(2);
        }
    }
}
