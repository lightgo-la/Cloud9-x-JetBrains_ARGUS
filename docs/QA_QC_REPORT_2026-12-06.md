# QC 10,000 / QA 1,000 — results and improvements (2026-12-06)

Harness: `crates/argus-qa` (built with the `qa` profile: optimised **with overflow checks and debug
assertions**). Reproduce:

```sh
cargo build --profile qa -p argus-qa
./target/qa/argus-qa qc --runs 10000      # seed 20261206
./target/qa/argus-qa qa --runs 1000       # seed 7000000
./target/qa/argus-qa trace --run 87 --side blue   # per-snapshot formation trace for one QA game
```

## What the two campaigns test

**QC (10,000 runs) — does it behave as specified?** Each run does three things:

1. A random Fearless series (Hard/Soft/Off, Bo1/3/5, random sides, random team contexts), checked step by
   step against an **independent oracle** (its own lock lists and brute-force role permutations):
   availability bitmasks, illegal-move rejection, role rule, undo/redo, recommendation legality and
   playable principal variations, alpha-beta == plain minimax, end-of-game and end-of-series invariants.
2. A structurally damaged GRID-style or Riot file (random node removal/replacement/duplication, truncation,
   and — after round 1 — **targeted boundary values on interpreted keys**: ids, timestamps, coordinates,
   roles, sides) through the adapters: no panic, accepted files satisfy timeline invariants and analyse cleanly.
3. A malformed timeline (empty/reversed/duplicate tracks, off-map coordinates, events after the end) through
   every MacroCore analysis: no panic, all rates in [0, 1], shares sum to 1, heat grids consistent.

**QA (1,000 runs) — does it give the right answer?** Each run simulates one game between two teams with
**randomised** tendencies (start side, invade rate, gank lanes/timing, lane swap, ADC mid shift, formations,
vision), then:

* compares MacroCore with the recorded truth per side (2,000 side-samples);
* re-reads the same game through the Riot Match-V5 adapter (60 s frames, no ward coordinates);
* drafts a full game engine-vs-engine with random opponent tendencies/comfort and compares it with a random
  legal draft and with the same draft *without* the macro link.

## Results

### QC

| round | runs | checks | failed | notes |
|---|---|---|---|---|
| 1 | 10,000 | ~4.9 M | 0 | only 743 / 10,000 fuzzed files accepted → weak adapter coverage |
| 2 (targeted fuzzing) | 10,000 | ~4.9 M | 2 | "no legal move" at a last pick — **harness** sampled only 60 candidates; exhaustive scan found one |
| 3 (after QA fixes) | 10,000 | ~4.5 M | 1,637 | **regressions caught**: illegal recommendation candidates; overflow panic in respawn chain |
| **final** | **10,000** | **4,510,448** | **0** | 28 check kinds, 1,629 accepted fuzzed files |

### QA (accuracy vs truth)

| check | round 1 | final |
|---|---|---|
| jungle start side | 100 % | 100 % |
| first three camps | 99.75 % (5 misses) | **100 %** |
| level-1 invade | 100 % | 100 % |
| first gank lane (or none) | 100 % | 100 % |
| first gank time within 20 s | 100 % (median −2.0 s) | 100 % |
| lane swap / ADC mid after 14:00 | 100 % / 100 % | 100 % / 100 % |
| pre-objective ward counts (exact, 8,000) | 100 % | 100 % |
| dominant formation per game | 98.2 % (segment-count truth) | **99.66 %** settled snapshots (6 near-ties); 98.7 % of 90,555 settled snapshots |
| Riot: ward counts exact | 99.925 % | **100 %** |
| Riot: start side / invade / lane swap / ADC mid | 99.5 / 100 / 100 / 100 % | same (informational) |
| Riot: first gank lane | 47.9 % | 47.9 % — **now excluded from the draft** (informational) |

### QA (draft quality, 1,000 drafts)

| metric | round 1 | final |
|---|---|---|
| engine comps cover 5 roles | 100 % | 100 % |
| engine beats random legal draft | 100 % (104.6 vs 88.4) | 100 % (103.9 vs 74.3) |
| warnings per engine comp | 0.34 | **0.01** |
| damage-mix / frontline / CC warnings | 0 | 0 (briefly 5 during the fixes — caught and fixed) |
| counter-warnings vs that opponent, linked vs unlinked | not measured | **0.010 vs 0.656** |
| linked draft no worse than unlinked (counter-warnings) | — | 99.75 % (2 / 806) |
| recommend latency, depth 3, native | p50 0.21 ms | p50 0.12 ms, p95 0.20 ms |

## Defects found and fixed

| # | found by | defect | fix |
|---|---|---|---|
| 1 | QA | Third camp missed after a Lv1 invade + early gank (taken after 4:00) | camp detection window 1:20–5:30 (`CLEAR_END_MS`), drawing window stays 0–4:00 |
| 2 | QA | Formation over-read as 1-4 / grouped when a player was dead | 4-player snapshots that are ambiguous are skipped; 5-snapshot majority smoothing for rotations |
| 3 | QA | Riot `gameDuration` (whole seconds; ms before 11.20) truncated the game → a spawn window lost | duration = max(normalised `gameDuration`, final frame); export writes Riot's final frame |
| 4 | QA | 60 s frames give 48 % first-gank accuracy, yet fed the draft weights | `Tendency.ganks_reliable`; unreliable gank data excluded from `early_aggression` and `gank_top`; UI note |
| 5 | QA | Engine recommended comps it then warned about (vs_split 26 %) | counter floors in the score with the **same thresholds** as the warnings, stepped + ramped by pick count |
| 6 | QA (regression) | Floors pushed AD-heavy comps (warning step was only ~3 pts at 75 % AD) | composition warnings enforced as score steps (`WARN_STEP`) |
| 7 | QC investigation | A trimmed champion table could make every pick role-infeasible → draft deadlock | role rule yields when no available champion fits (`apply_checked` and search) |
| 8 | QC (regression) | Search filtered role conflicts by "gain < −20", broken by #5/#6 → illegal candidates | explicit `assign_roles` check in candidate generation |
| 9 | QC targeted fuzzing | Riot kill time near `u32::MAX`: overflow panic; in release **wraps into an endless loop** | saturating, strictly increasing respawn chain; corrupt event times no longer set the duration |

Harness/measurement corrections (not product defects, reported for transparency): QC role search sampled
only 60 candidates (now exhaustive on miss); QA formation truth counted raw segments, over-weighting
truncated last segments and segments with dead players (now the planted shape at each classifiable
snapshot, excluding the first 30 s of a segment, which players spend walking — traced on QA-0065/0087).
The per-attribute closed-loop checks ("linked has ≥ early / side strength") were demoted to informational:
several weights rise together and trade off; the hard check is now counter-warnings, and averages still
improve (side-lane +0.74, early +0.14).

## Known remaining limits

* **Formation, 6 / 1,749 games** — near ties (e.g. 21 vs 18 settled snapshots); not tuned further to avoid
  fitting the simulator.
* **Closed loop, 2 / 806 drafts** — search horizon: the last bot-lane pick had no side-lane option, leaving the
  average 0.1 under the floor; the unlinked draft avoided it by a different path.
* **Riot 60 s data cannot see ganks** (48 %); start side 99.5 %. The UI flags low resolution and the draft ignores
  gank data from such sources.
* Everything above is measured on synthetic games. It proves the analysis recovers what was planted and that
  the engine meets its own requirements — not that the thresholds are calibrated for real pro games.
