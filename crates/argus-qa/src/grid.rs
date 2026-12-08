//! The analyses on real GRID games: against evidence in the feed itself, and as traits of teams.
//!
//!   argus-qa grid [DATA_DIR [RIOT_DIR]]      (RIOT_DIR, default target/real: the same games from `tests/real/fetch.mjs`; default: $STL_DATA_DIR or ../stl-hackathon-2026-grid-starter)
//!
//! Prints and checks aggregates only; nothing from the data is written anywhere.

use crate::tally::Book;
use argus_domain::adapter::grid_to_timeline;
use argus_domain::{EventKind, MatchTimeline, Monster, Role, Side, camp_sites, rules::objective_spawns, zone};
use argus_grid::{Game, convert, feed::What, read_files, roles::Votes};
use macro_core::baseline::{Baseline, Trait};
use macro_core::{TeamGame, jungle, team_profile};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const MIN_TEAM_GAMES: usize = 16;

pub fn data_dir(arg: Option<&String>) -> PathBuf {
    arg.map(PathBuf::from).or_else(|| std::env::var_os("STL_DATA_DIR").map(PathBuf::from)).unwrap_or_else(|| "../stl-hackathon-2026-grid-starter".into())
}

pub fn feeds(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let lol = dir.join("lol");
    let mut files: Vec<PathBuf> = std::fs::read_dir(&lol).map_err(|e| format!("{}: {e} — clone the hackathon data next to this project or set STL_DATA_DIR", lol.display()))?.filter_map(|e| Some(e.ok()?.path())).filter(|p| p.to_string_lossy().ends_with("_grid.jsonl.zst")).collect();
    files.sort();
    Ok(files)
}

fn correlation(pairs: &[(f64, f64)]) -> f64 {
    let n = pairs.len() as f64;
    let mean = |f: fn(&(f64, f64)) -> f64| pairs.iter().map(f).sum::<f64>() / n;
    let (mx, my) = (mean(|p| p.0), mean(|p| p.1));
    let (mut c, mut vx, mut vy) = (0.0, 0.0, 0.0);
    for (x, y) in pairs {
        c += (x - mx) * (y - my);
        vx += (x - mx).powi(2);
        vy += (y - my).powi(2);
    }
    c / (vx * vy).sqrt().max(1e-12)
}

fn against_feed(games: &[Game], timelines: &[MatchTimeline], book: &mut Book, info: &mut Book) {
    let votes = Votes::count(games);
    for (g, m) in games.iter().zip(timelines) {
        let who = || format!("{} {}", convert::match_id(g), g.patch);
        let roles = votes.roles(g);
        // Timers: GRID reports objectives as spawned 3-20 s before they can be attacked.
        let spawns = objective_spawns(m);
        for (monster, id) in [(Monster::Grubs, "voidGrub1"), (Monster::Herald, "riftHerald"), (Monster::Baron, "baron")] {
            let ours = spawns.iter().filter(|s| s.0 == monster).map(|s| s.1 / 1000);
            let theirs: Vec<u32> = g.spawns.iter().filter(|s| s.1 == id).map(|s| s.0).collect();
            for (a, b) in ours.zip(&theirs) {
                book.check("timers: objectives spawn when GRID says so", (0..=25).contains(&(a as i64 - *b as i64)), || format!("{} {monster:?} ours {a}s GRID {b}s", who()));
            }
        }
        for side in Side::BOTH {
            let p = jungle::analyze_game(TeamGame { m, side });
            let jg = &g.players[g.players.iter().zip(&roles).position(|(p, r)| p.side == side && *r == Role::Jungle).unwrap_or(0)].id;
            // Where the jungler reached levels 3 and 4 a camp died.
            let near = |pos: argus_domain::Coord| camp_sites().into_iter().filter(|c| c.pos.dist(pos) < 1_000.0).min_by(|a, b| a.pos.dist2(pos).total_cmp(&b.pos.dist2(pos)));
            for (_, w) in &g.events {
                let What::LevelUp { player, level: 3 | 4, pos: Some(pos) } = w else { continue };
                if let (true, Some(c)) = (player == jg, near(*pos)) {
                    let label = if c.owner.is_some_and(|o| o != side) { format!("enemy {}", c.camp.name()) } else { c.camp.name().to_string() };
                    info.check("jungle: camps of levels 3 and 4 are in the sequence", p.camps.contains(&label), || format!("{} {side:?} {label} not in {:?}", who(), p.camps));
                }
            }
            // The start without the level mark, as for sources that have no levels.
            let mut bare = m.clone();
            bare.events.retain(|e| !matches!(e.kind, EventKind::LevelUp { .. }));
            let b = jungle::analyze_game(TeamGame { m: &bare, side });
            if p.start_half.is_some() {
                info.check("jungle: start side also found without level marks", b.start_half == p.start_half, || format!("{} {side:?}: {:?} vs {:?}", who(), b.camps.first(), p.camps.first()));
            }
            // Lane kills of the jungler must not come before the first gank.
            let camps = m.timers().camps;
            let kill = g.events.iter().find_map(|(t, w)| match w {
                What::Kill { killer, assists, pos: Some(pos), .. } if t * 1000 > camps + jungle::GANK_AFTER_MS && t * 1000 < jungle::GANK_TO_MS && (killer.as_ref() == Some(jg) || assists.contains(jg)) && zone(*pos).lane().is_some() => Some(*t),
                _ => None,
            });
            if let Some(t) = kill {
                info.check("jungle: the first gank is seen before the jungler's first lane kill", p.first_lane_ms.is_some_and(|f| f <= t * 1000 + 15_000), || format!("{} {side:?} kill at {t}s, first gank {:?}", who(), p.first_lane_ms));
            }
        
        }
    }
}

/// Split-half reliability of every trait and the constants of `macro_core::baseline`.
fn traits(games: &[Game], timelines: &[MatchTimeline], book: &mut Book) {
    for (season, major) in [(2025u16, "15."), (2026, "16.")] {
        let mut teams: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        for (i, g) in games.iter().enumerate().filter(|(_, g)| g.patch.starts_with(major)) {
            for t in &g.teams {
                teams.entry(&t.id).or_default().push(i);
            }
        }
        teams.retain(|_, v| v.len() >= MIN_TEAM_GAMES);
        let profile = |id: &str, idx: &[usize]| -> Vec<f64> {
            // Team names change with sponsors: rename to the id.
            let ms: Vec<MatchTimeline> = idx
                .iter()
                .map(|&i| {
                    let mut m = timelines[i].clone();
                    m.teams = [games[i].teams[0].id.clone(), games[i].teams[1].id.clone()];
                    m
                })
                .collect();
            let p = team_profile(&ms, id).expect("team has games");
            Trait::ALL.iter().map(|t| p.vs_league.iter().find(|x| x.code == *t).map(|x| x.value as f64).unwrap_or(f64::NAN)).collect()
        };
        let mut sizes: Vec<usize> = teams.values().map(Vec::len).collect();
        sizes.sort();
        let median = sizes[sizes.len() / 2] as f64;
        type Row = (Vec<f64>, Vec<f64>, Vec<f64>);
        let rows: Vec<Row> = teams
            .iter()
            .map(|(id, idx)| {
                let half = |k: usize| idx.iter().copied().skip(k).step_by(2).collect::<Vec<_>>();
                (profile(id, idx), profile(id, &half(0)), profile(id, &half(1)))
            })
            .collect();
        println!("\nSeason {season}: {} teams with {MIN_TEAM_GAMES}+ games (median {median}), {} games", teams.len(), games.iter().filter(|g| g.patch.starts_with(major)).count());
        println!("{:<16} {:>7} {:>8} {:>11} {:>7}", "trait", "mean", "sd true", "split-half", "rho");
        let base = Baseline::for_patch(&format!("{major}1")).expect("known season");
        let mut consts = Vec::new();
        for (k, t) in Trait::ALL.iter().enumerate() {
            let full: Vec<f64> = rows.iter().map(|r| r.0[k]).collect();
            let mean = full.iter().sum::<f64>() / full.len() as f64;
            let var = full.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (full.len() - 1) as f64;
            let r = correlation(&rows.iter().map(|r| (r.1[k], r.2[k])).collect::<Vec<_>>()).clamp(0.02, 0.98);
            // Spearman-Brown: reliability of one game and of the whole season.
            let half = median / 2.0;
            let rho = r / (half * (1.0 - r) + r);
            let whole = 2.0 * r / (1.0 + r);
            let sd = (var * whole).sqrt();
            println!("{:<16} {mean:>7.3} {sd:>8.4} {r:>11.2} {rho:>7.3}", format!("{t:?}"));
            consts.push(format!("n({mean:.3}, {sd:.4}, {rho:.3})"));
            let c = base.norm(*t);
            book.check("baseline constants match the data", (c.mean as f64 - mean).abs() < 0.02 * mean.abs().max(0.05) && (c.sd as f64 / sd - 1.0).abs() < 0.1, || format!("{season} {t:?}: constants {c:?}, data mean {mean:.3} sd {sd:.4}"));
        }
        println!("pub const BASELINE_{season}: Baseline = Baseline {{ season: {season}, norms: [{}] }};", consts.join(", "));
    }
}

/// The same games in Riot's own files (`tests/real/fetch.mjs`): an independent source for everything both know.
fn against_riot(games: &[Game], timelines: &[MatchTimeline], riot: &Path, book: &mut Book, info: &mut Book) {
    let key = |c: &str| draft_core::champions::normalize_key(c);
    let champions = |m: &MatchTimeline| {
        let mut v: Vec<String> = m.participants.iter().map(|p| key(&p.champion)).collect();
        v.sort();
        v
    };
    let (mut same, mut apart) = (0, Vec::new());
    let files = std::fs::read_dir(riot).into_iter().flatten().filter_map(|e| std::fs::read_to_string(e.ok()?.path()).ok());
    for r in files.filter_map(|raw| argus_domain::adapter::parse_any(&raw).ok()) {
        let want = champions(&r);
        let Some(i) = timelines.iter().position(|m| m.duration.abs_diff(r.duration) < 20_000 && champions(m) == want) else { continue };
        let (g, m) = (&games[i], &timelines[i]);
        let who = || format!("{} / {}", convert::match_id(g), r.match_id);
        same += 1;
        for (a, b) in m.participants.iter().zip(&r.participants) {
            book.check("riot: same side and role for every player", key(&a.champion) == key(&b.champion), || format!("{} {:?} {:?}: {} vs {}", who(), a.side, a.role, a.champion, b.champion));
            for s in &r.tracks[b.id as usize] {
                // Only where GRID has samples around the frame.
                let t = &m.tracks[a.id as usize];
                let k = t.partition_point(|x| x.t <= s.t);
                if k > 0 && k < t.len() && t[k].t - t[k - 1].t <= 4_000 {
                    apart.push(m.position_at(a.id, s.t).map_or(0.0, |p| p.dist(s.pos)));
                }
            }
        }
        let count = |m: &MatchTimeline, f: fn(&EventKind) -> bool| m.events.iter().filter(|e| f(&e.kind)).count();
        let kills = (count(m, |k| matches!(k, EventKind::ChampionKill { .. })), count(&r, |k| matches!(k, EventKind::ChampionKill { .. })));
        book.check("riot: same number of kills", kills.0 == kills.1, || format!("{} {kills:?}", who()));
        let objectives = (count(m, |k| matches!(k, EventKind::MonsterKilled { .. })), count(&r, |k| matches!(k, EventKind::MonsterKilled { .. })));
        info.check("riot: same number of objectives", objectives.0 == objectives.1, || format!("{} {objectives:?}", who()));
        for side in Side::BOTH {
            let (a, b) = (jungle::analyze_game(TeamGame { m, side }), jungle::analyze_game(TeamGame { m: &r, side }));
            if b.start_half.is_some() {
                info.check("riot: same start side as Riot's frame at 1:00", a.start_half == b.start_half, || format!("{} {side:?} {:?} vs {:?}", who(), a.camps.first(), b.camps.first()));
                info.check("riot: same first camp as Riot's frame at 1:00", a.camps.first() == b.camps.first(), || format!("{} {side:?} {:?} vs {:?}", who(), a.camps.first(), b.camps.first()));
            }
        }
    }
    apart.sort_by(|a, b| a.total_cmp(b));
    if let Some(median) = apart.get(apart.len() / 2) {
        println!("\nSame games in Riot's files: {same}; positions differ by {median:.0} units in the median ({:.0} in 90 %; the map is 15,000 wide)", apart[apart.len() * 9 / 10]);
        book.check("riot: positions agree within 300 units in the median", *median < 300.0, || format!("{median:.0}"));
    }
}

/// Probability that a game blue won ranks above one it lost.
fn auc(v: &mut [(f32, bool)]) -> f64 {
    v.sort_by(|a, b| a.0.total_cmp(&b.0));
    let (mut ranks, mut won, mut i) = (0.0, 0.0, 0);
    while i < v.len() {
        let j = i + v[i..].iter().take_while(|x| x.0 == v[i].0).count();
        for x in &v[i..j] {
            if x.1 {
                ranks += (i + j + 1) as f64 / 2.0;
                won += 1.0;
            }
        }
        i = j;
    }
    (ranks - won * (won + 1.0) / 2.0) / (won * (v.len() as f64 - won)).max(1.0)
}

/// Professional drafts replayed: is the champion they took among our ten? Only earlier games are known at each point.
fn drafts(corpus: &argus_grid::library::Corpus, book: &mut Book) {
    use draft_core::search::Searcher;
    use draft_core::{Action, ChampSet, ChampionDb, DraftState, MetaBuilder, TeamContext};
    const WARM_UP: usize = 300;
    let mut db = ChampionDb::builtin();
    let mut meta = MetaBuilder::default();
    let mut played: BTreeMap<(&str, u16), f32> = BTreeMap::new();
    let mut locks: BTreeMap<&str, ChampSet> = BTreeMap::new();
    // [season][composition alone, with professional priority][pick, ban] -> (hits, all)
    let mut hits = [[[(0usize, 0usize); 2]; 2]; 2];
    let (mut comp, mut rates) = (Vec::new(), Vec::new());
    let mut record: Vec<(f32, f32)> = vec![(0.0, 0.0); db.len()];
    for (n, (g, roles)) in corpus.games.iter().zip(&corpus.roles).enumerate() {
        let picks = Side::BOTH.map(|s| g.players.iter().filter(|p| p.side == s).filter_map(|p| db.lookup(&p.champion)).collect::<Vec<_>>());
        if n >= WARM_UP {
            let score = picks.each_ref().map(|p| draft_core::eval::composition(&db, p, &TeamContext::default()));
            let rate = picks.each_ref().map(|p| p.iter().map(|&c| (record[c as usize].0 + 10.0) / (record[c as usize].1 + 20.0)).sum::<f32>());
            comp.push((score[0] - score[1], g.winner == Some(Side::Blue)));
            rates.push((rate[0] - rate[1], g.winner == Some(Side::Blue)));
        }
        for s in Side::BOTH {
            for &c in &picks[s.index()] {
                record[c as usize].0 += (g.winner == Some(s)) as u8 as f32;
                record[c as usize].1 += 1.0;
            }
        }
        let mut st = DraftState::new([locks.get(g.series_id.as_str()).copied().unwrap_or(ChampSet::EMPTY); 2]).starting(g.draft.first().map_or(Side::Blue, |m| m.side));
        let standard = g.draft.len() == 20 && g.draft.iter().enumerate().all(|(i, m)| st.turn(i) == (m.side, if m.ban { Action::Ban } else { Action::Pick }));
        if g.draft.len() == 20 {
            // Two of 1,684 were recorded in another order.
            book.gate("draft: professional drafts have one of the two orders", 0.995, standard, || argus_grid::convert::match_id(g));
            let open = st;
            let refused = g.draft.iter().find_map(|m| st.apply_checked(&db, db.lookup(&m.champion)?).err().map(|e| format!("{} {}: {e}", argus_grid::convert::match_id(g), m.champion)));
            book.check("draft: every professional draft can be entered", refused.is_none(), || refused.clone().unwrap_or_default());
            st = open;
            if n >= WARM_UP {
                // Roles as we would show them, with only earlier games known.
                let mut known = ChampionDb::builtin();
                meta.build().add_roles(&mut known);
                for s in Side::BOTH {
                    let team: Vec<_> = g.players.iter().zip(roles).filter(|(p, _)| p.side == s).filter_map(|(p, r)| Some((db.lookup(&p.champion)?, *r))).collect();
                    let (seen, _) = draft_core::draft::likely_roles(&known, &team.iter().map(|t| t.0).collect::<Vec<_>>());
                    book.gate("draft: all five roles of a professional team are recognised", 0.9, team.iter().zip(seen).all(|(t, r)| t.1.index() == r as usize), || format!("{} {s:?}", argus_grid::convert::match_id(g)));
                }
            }
        }
        if n >= WARM_UP && standard {
            let m = meta.build();
            m.add_roles(&mut db);
            let priority = m.priority(&db);
            let comfort = |s: Side| (0..db.len()).map(|c| (played.get(&(g.teams[s.index()].id.as_str(), c as u16)).copied().unwrap_or(0.0) / 3.0).min(1.0)).collect::<Vec<f32>>();
            for (k, meta) in [Vec::new(), priority].into_iter().enumerate() {
                let ctx = Side::BOTH.map(|s| TeamContext { comfort: comfort(s), meta: meta.clone(), ..Default::default() });
                let mut st = st;
                for mv in &g.draft {
                    let Some(id) = db.lookup(&mv.champion) else { break };
                    let h = &mut hits[g.patch.starts_with("16.") as usize][k][mv.ban as usize];
                    h.0 += Searcher::new(&db, &ctx[0], &ctx[1]).candidates(&st, 10).iter().any(|c| c.0 == id) as usize;
                    h.1 += 1;
                    st.apply_unchecked(id);
                }
            }
        }
        argus_grid::library::add_to_meta(&mut meta, g, roles);
        for p in &g.players {
            if let Some(id) = db.lookup(&p.champion) {
                *played.entry((g.teams[p.side.index()].id.as_str(), id as u16)).or_default() += 1.0;
                locks.entry(g.series_id.as_str()).or_insert(ChampSet::EMPTY).insert(id);
            }
        }
    }
    println!("\nWho wins? Area under the curve with only earlier games known; 0.50 is a coin:");
    println!("  composition score {:.3}, champion win rates {:.3}", auc(&mut comp), auc(&mut rates));
    println!("\nProfessional drafts: their champion is among our ten (team history known)");
    let share = |h: (usize, usize)| 100.0 * h.0 as f64 / h.1.max(1) as f64;
    for (y, season) in hits.iter().enumerate() {
        println!("  {}: picks {:.0} % by composition -> {:.0} % with priority; bans {:.0} % -> {:.0} %", 2025 + y, share(season[0][0]), share(season[1][0]), share(season[0][1]), share(season[1][1]));
    }
    book.check("draft: priority finds at least half of the 2026 picks and bans", share(hits[1][1][0]) > 50.0 && share(hits[1][1][1]) > 50.0, || format!("{:?}", hits[1]));
}

pub fn run(dir: &Path, riot: &Path) -> Result<bool, String> {
    let t0 = std::time::Instant::now();
    let files = feeds(dir)?;
    let (games, errors) = read_files(&files);
    let votes = Votes::count(&games);
    let timelines: Vec<MatchTimeline> = games.iter().map(|g| grid_to_timeline(&convert::to_doc(g, &votes.roles(g), [&g.teams[0].name, &g.teams[1].name], "")).map_err(|e| format!("{}: {e}", convert::match_id(g)))).collect::<Result<_, _>>()?;
    println!("{} series, {} games in {:.1}s", files.len(), games.len(), t0.elapsed().as_secs_f32());
    let (mut book, mut info) = (Book::default(), Book::default());
    book.check("feeds: every file is readable", errors.is_empty(), || errors.join("; "));
    for g in &games {
        book.check("feeds: winner known", g.winner.is_some(), || convert::match_id(g));
        info.check("feeds: complete draft of 20", g.draft.len() == 20, || format!("{} {} moves", convert::match_id(g), g.draft.len()));
    }
    against_feed(&games, &timelines, &mut book, &mut info);
    against_riot(&games, &timelines, riot, &mut book, &mut info);
    let corpus = argus_grid::library::read_corpus(dir)?;
    drafts(&corpus, &mut book);
    plans(&corpus, &mut book)?;
    traits(&games, &timelines, &mut book);
    book.print("GRID games");
    info.print("GRID games: how well the analyses see what the feed proves (informational)");
    println!("\n{:.1}s", t0.elapsed().as_secs_f32());
    Ok(book.failures() == 0)
}

/// Plans against a team have to be about that team: what half of its games suggests should show in the other half, too, and more often
/// than in the games of other teams. (That plans merely differ from team to team proves nothing: noise differs as well.)
fn plans(corpus: &argus_grid::library::Corpus, book: &mut Book) -> Result<(), String> {
    use argus_wasm::engine::Engine;
    use scenario_core::suggest::{MIN_CONFIDENCE, suggest_from};
    use scenario_core::{Comp, Opponent};
    type Leaning = Vec<(&'static str, f32)>;
    const OPPOSITE: [(&str, &str); 3] = [("match_aggression", "press_passive"), ("avoid_vision", "own_the_river"), ("break_split", "stretch_group")];
    let leaning = |team: &str, idx: &[usize]| -> Result<Leaning, String> {
        let mut e = Engine::new();
        for &i in idx {
            let g = &corpus.games[i];
            let doc = convert::to_doc(g, &corpus.roles[i], [corpus.team(g, Side::Blue), corpus.team(g, Side::Red)], "");
            e.load_match(&serde_json::to_string(&doc).map_err(|e| e.to_string())?)?;
        }
        e.set_teams("", team, true);
        let v: serde_json::Value = serde_json::from_str(&e.scenario_suggest_json()).map_err(|e| e.to_string())?;
        let opp: Opponent = serde_json::from_value(v["inputs"]["opponent"].clone()).map_err(|e| e.to_string())?;
        Ok(suggest_from(&opp, &Comp::neutral(), &Comp::neutral(), 0.5).into_iter().filter_map(|s| Some((s.template, s.confidence?))).collect())
    };
    println!("
Plans made for a team, seen again in the other half of its games (threshold chosen on 2025):");
    for (season, major) in [("2025", "15."), ("2026", "16.")] {
        let mut teams: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        for (i, g) in corpus.games.iter().enumerate().filter(|(_, g)| g.patch.starts_with(major)) {
            for s in Side::BOTH {
                teams.entry(corpus.team(g, s)).or_default().push(i);
            }
        }
        let mut halves: Vec<[Leaning; 2]> = Vec::new();
        for (team, idx) in teams.iter().filter(|(_, v)| v.len() >= MIN_TEAM_GAMES) {
            let half = |k: usize| idx.iter().rev().skip(k).step_by(2).take(20).copied().collect::<Vec<_>>();
            halves.push([leaning(team, &half(0))?, leaning(team, &half(1))?]);
        }
        let has = |l: &Leaning, t: &str| l.iter().any(|x| x.0 == t);
        let (mut n, mut again, mut opposite, mut others, mut others_again) = (0usize, 0usize, 0usize, 0usize, 0usize);
        for (i, h) in halves.iter().enumerate() {
            for k in 0..2 {
                for (t, _) in h[k].iter().filter(|x| x.1 >= MIN_CONFIDENCE) {
                    n += 1;
                    again += has(&h[1 - k], t) as usize;
                    opposite += OPPOSITE.iter().any(|(a, b)| (a == t && has(&h[1 - k], b)) || (b == t && has(&h[1 - k], a))) as usize;
                    for o in halves.iter().enumerate().filter(|o| o.0 != i) {
                        others += 1;
                        others_again += has(&o.1[1 - k], t) as usize;
                    }
                }
            }
        }
        let share = |a: usize, b: usize| a as f64 / b.max(1) as f64;
        let (same, chance, contra) = (share(again, n), share(others_again, others), share(opposite, n));
        println!("  {season}: {n} plans from {} teams; seen again {:.0} % (in other teams' games {:.0} %), opposite {:.0} %", halves.len(), 100.0 * same, 100.0 * chance, 100.0 * contra);
        book.check("plans: made for a team, seen again in its other games", n >= halves.len() && same >= 0.6 && same >= 1.8 * chance && contra <= 0.15, || format!("{season}: {n} {same:.2} {chance:.2} {contra:.2}"));
    }
    Ok(())
}
