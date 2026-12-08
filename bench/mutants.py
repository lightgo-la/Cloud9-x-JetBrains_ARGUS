"""Fault injection: break one thing at a time and check that the tests notice.

usage: python bench/mutants.py            (run from the repo root)

Each mutant must match exactly once. The original bytes are written back with
a fresh mtime (never copy2: restoring the old mtime makes cargo reuse the
mutant build) and verified byte-for-byte before the next mutant runs.
"""
import hashlib, pathlib, subprocess, sys, time

ROOT = pathlib.Path(__file__).resolve().parent.parent
LOG = ROOT / "target" / "mutants.log"

MUTANTS = [
    ("macro-core", "crates/macro-core/src/jungle.rs", ".filter(|&pos| g.side.enemy_depth(pos) > INVADE_DEPTH)", ".filter(|&pos| g.side.enemy_depth(pos) < -INVADE_DEPTH)", "invade checks own half"),
    ("macro-core", "crates/macro-core/src/jungle.rs", "if n == CAMP_MIN_SAMPLES && !seq.contains(&c)", "if n == 1 && !seq.contains(&c)", "walking past a camp counts as a clear"),
    ("macro-core", "crates/macro-core/src/heatmap.rs", ".take_while(|e| e.t < spawn)", ".take_while(|e| e.t <= spawn + 1000)", "ward window runs past spawn"),
    ("macro-core", "crates/argus-domain/src/rules.rs", "let next = ks[i].0.saturating_add(respawn(&ks[..=i]));", "let next = spawn.saturating_add(respawn(&ks[..=i]));", "respawn ignores kill time"),
    ("macro-core", "crates/macro-core/src/lanes.rs", "if early.top > LANE_SWAP_SHARE", "if early.mid > LANE_SWAP_SHARE", "lane swap reads wrong lane"),
    ("macro-core", "crates/macro-core/src/jungle.rs", ".filter(|e| e.role != Role::Jungle)", ".filter(|e| e.role == Role::Jungle)", "a gank is meeting the enemy jungler"),
    ("argus-domain", "crates/argus-domain/src/rules.rs", "(15, 9..) => &LATE_2025,", "(15, 19..) => &LATE_2025,", "grub timer changes at the wrong patch"),
    ("argus-grid", "crates/argus-grid/src/feed.rs", "self.spawns.retain(|e| e.0 <= t);", "self.spawns.retain(|_| true);", "a rewound clock keeps old spawns"),
    ("argus-grid", "crates/argus-grid/src/library.rs", "valid.get(&g.id).copied().unwrap_or(false) && g.winner.is_some()", "g.winner.is_some()", "invalid games get into the library"),
    ("scenario-core", "crates/scenario-core/src/sim.rs", "if blue == topside { size } else { -size }", "if blue == topside { -size } else { size }", "side bonus on the wrong side"),
    ("scenario-core", "crates/scenario-core/src/sim.rs", "Level3::High => -25.0,", "Level3::High => 250.0,", "high vision is free again"),
    ("scenario-core", "crates/scenario-core/src/suggest.rs", "plans.sort_by(|a, b| b.0.total_cmp(&a.0));", "plans.sort_by(|a, b| a.0.total_cmp(&b.0));", "the least distinctive trait comes first"),
    ("scenario-core", "crates/scenario-core/src/suggest.rs", "p.0 >= min_confidence && opp.enough_games", "p.0 >= 0.5", "plans for a team without evidence"),
    ("scenario-core", "crates/scenario-core/src/suggest.rs", "open.contains(&c.field) && ", "", "fitting may give up a plan's answer to the opponent"),
    ("scenario-core", "crates/scenario-core/src/suggest.rs", "out[i].evidence.push(Evidence { change: Some(change), ..ev(\"tuned\", w - now) });", "", "a fitted change is not named"),
    ("draft-core", "crates/draft-core/src/series.rs", "rec.us_picks.iter().find(|&&c| us.contains(c))", "rec.us_picks.iter().find(|&&c| them.contains(c) && false)", "a save may break Fearless"),
    ("macro-core", "crates/macro-core/src/split.rs", "filter(|&&x| x == Some(s)).count()", "filter(|&&x| x == Some(s)).count().min(1)", "smoothing ignores the majority"),
    ("draft-core", "crates/draft-core/src/search.rs", "self.aborted |= self.nodes > self.limit;", "self.aborted |= false;", "the search has no limit"),
    ("macro-core", "crates/macro-core/src/split.rs", "if top.len() == 1 && bot.len() == 1 &&", "if top.len() + bot.len() == 2 &&", "two splitters in one lane count as 1-3-1"),
    ("draft-core", "crates/draft-core/src/search.rs", "if self.prune && alpha >= beta", "if self.prune && alpha + 3.0 >= beta", "over-eager pruning"),
    ("draft-core", "crates/draft-core/src/series.rs", "let all = self.used(true) | self.used(false);", "let all = self.used(true);", "hard fearless forgets opponent picks"),
    ("draft-core", "crates/draft-core/src/draft.rs", "Ban if self.locked[0].contains(id) && self.locked[1].contains(id)", "Ban if self.locked[0].contains(id) || self.locked[1].contains(id)", "soft-lock blocks bans"),
    ("draft-core", "crates/draft-core/src/eval.rs", "        s -= ROLE_PENALTY;", "", "no role-conflict penalty"),
    ("draft-core", "crates/draft-core/src/draft.rs", "(if self.first == Blue { side } else { side.other() }, action)", "(side, action)", "blue always drafts first"),
    ("draft-core", "crates/draft-core/src/draft.rs", "if sum > best.0 {", "if best.0 == f32::NEG_INFINITY {", "the first possible roles instead of the likeliest"),
    ("scenario-core", "crates/scenario-core/src/sim.rs", "(JungleStart::Topside, GankLane::Bot) | (JungleStart::Botside, GankLane::Top) => 1.0", "(JungleStart::Topside, GankLane::Top) | (JungleStart::Botside, GankLane::Bot) => 1.0", "a clear ends where it began"),
    ("macro-core", "crates/macro-core/src/baseline.rs", "mean(&|norm, v| (v - norm.mean) / norm.sd.max(1e-6))", "mean(&|norm, _| (value - norm.mean) / norm.sd.max(1e-6))", "seasons are mixed before they are compared"),
    ("draft-core", "crates/draft-core/src/eval.rs", "early: 1.0 + 1.2 * t.early_aggression,", "early: 1.0,", "aggression does not move early weight"),
    ("draft-core", "crates/draft-core/src/champset.rs", "ChampSet([self.0[0] & !o.0[0], self.0[1] & !o.0[1], self.0[2] & !o.0[2]])", "ChampSet([self.0[0] & !o.0[0], self.0[1] & !o.0[1], self.0[2]])", "set difference ignores word 2"),
    ("argus-domain", "crates/argus-domain/src/adapter.rs", "(p.team_id == 200) == (side == Side::Red)", "(p.team_id == 100) == (side == Side::Red)", "riot team ids swapped"),
    ("argus-domain", "crates/argus-domain/src/adapter.rs", 'Some("UNDEFINED") => {}', 'Some("NEVER") => {}', "traps and shrines count as wards"),
    ("argus-domain", "crates/argus-domain/src/rules.rs", "taken.iter().any(|&n| n >= DRAGONS_FOR_SOUL)", "taken.iter().sum::<usize>() >= DRAGONS_FOR_SOUL", "elder timer after four dragons of both teams"),
    ("argus-domain", "crates/argus-domain/src/adapter.rs", "if ch == '_' || ch == '-' || ch == ' ' || ch == '.' {", "if ch == '-' || ch == ' ' || ch == '.' {", "underscore names not normalised"),
    ("argus-wasm", "crates/argus-wasm/src/engine.rs", "comfort[id as usize] = (comfort[id as usize] + c.games as f32 / 3.0).min(1.0);", "comfort[id as usize] = 0.0;", "match history never feeds comfort"),
]


def run(crate):
    r = subprocess.run(["cargo", "test", "-q", "-p", crate], cwd=ROOT, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


def main():
    LOG.parent.mkdir(exist_ok=True)
    log = open(LOG, "w", encoding="utf-8")
    results = []
    for crate, rel, old, new, what in MUTANTS:
        path = ROOT / rel
        original = path.read_bytes()
        text = original.decode("utf-8")
        if text.count(old) != 1:
            print(f"SKIP (pattern x{text.count(old)}): {what}")
            results.append((what, "pattern"))
            continue
        try:
            path.write_bytes(text.replace(old, new).encode("utf-8"))
            code, out = run(crate)
        finally:
            path.write_bytes(original)  # fresh mtime on purpose
            assert hashlib.sha256(path.read_bytes()).digest() == hashlib.sha256(original).digest()
        # A mutant counts as caught only if tests actually ran and failed (not a compile error).
        compiled = "test result:" in out or "panicked" in out
        verdict = "CAUGHT" if code != 0 and compiled else ("COMPILE-ERROR" if code != 0 else "SURVIVED")
        failing = [l.split("---- ")[1].split(" stdout")[0] for l in out.splitlines() if l.startswith("---- ")]
        print(f"{verdict:13} {what}  {failing[:3]}")
        log.write(f"=== {verdict} {what}\n{out}\n")
        results.append((what, verdict))
    caught = sum(v == "CAUGHT" for _, v in results)
    print(f"\n{caught}/{len(results)} mutants caught (log: {LOG})")
    sys.exit(0 if caught == len(results) else 1)


if __name__ == "__main__":
    main()
