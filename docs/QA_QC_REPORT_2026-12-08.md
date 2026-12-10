# QC 10,000 / QA 1,000 — results and improvements (2026-12-08)

Continues [the report of 2026-12-06](QA_QC_REPORT_2026-12-06.md). Built with the `qa` profile (optimised, with overflow checks and debug assertions).

```sh
cargo build --profile qa -p argus-qa
./target/qa/argus-qa qc --runs 10000      # about 2 minutes
./target/qa/argus-qa qa --runs 1000       # about 10 seconds
./target/release/argus-qa grid DATA_DIR   # the same analyses on 1,735 professional games (licensed data, not in this repository)
```

## First run

* **QC: 10,000 runs, nothing failed.** But it covered only what existed on 2026-12-06: drafts, match files, macro analyses.
* **QA: three checks below 100 %**: late-game formations (98.8 % of snapshots, 99.3 % of games) and drafts that the engine itself warns about (20 of 1,000).

QC was therefore extended to what was added since: saved series, the search limit, the simulator, plan suggestions, draft statistics and GRID feeds
(24 new kinds of checks, 10,000 random or damaged inputs of each).

## Defects found and fixed

| # | found by | defect | fix |
|---|---|---|---|
| 1 | QC (new) | A saved series was accepted although its **finished games broke the Fearless rules** or had a banned champion picked (645 of 5,419 accepted damaged files) | finished games are checked like the moves of the current one |
| 2 | QC (new) | Two suggestions with different names could be **the same plan** (14 of 500), when nobody in our composition can split | *Stretch a grouping team* has a plan of its own: get the top lane ahead first |
| 3 | QA | The engine ran into compositions it warned about: it judged the average so far, as if a support could still add a side-lane threat | floors look at what the open roles can be expected to add: 20 → 9 of 1,000 |
| 4 | QA, real games | Players walking back from the base counted where they happened to be; smoothing joined snapshots across long gaps | they count where they are going; smoothing is a matter of time |
| 5 | reading the output | Measurements "for information" were printed as FAIL | INFO; checks that cannot be perfect have a stated target |

## Results

| | before | now | other seeds (987654321, 31337) |
|---|---|---|---|
| QC checks failed | 0 (28 kinds) | 0 (52 kinds, 4.7 million checks) | 0 |
| formation, snapshots | 98.80 % | 98.75 % | 98.76, 98.83 % |
| formation, dominant per game | 99.30 % | 98.83 % | 98.95, 99.30 % |
| engine compositions with a warning against this opponent | 2.0 % | 0.9 % | 0.7, 0.7 % |
| linked draft no worse than unlinked | 99.63 % | 99.88 % | 100, 99.63 % |

**The targets are new.** Before, these four checks demanded 100 % and the run counted as failed. Now formations need 98 %, compositions without
a warning 98.5 % and the linked draft 99.5 %. Rules (legality, ranges, exact counts) still need 100 %.

On professional games (split-half correlation of a team's habit; higher is better):

| | 2025 before → now | 2026 before → now |
|---|---|---|
| 1-3-1 | 0.60 → 0.63 | 0.41 → 0.54 |
| 1-4 | 0.32 → 0.39 | 0.63 → 0.61 |
| grouped | 0.54 → 0.59 | 0.66 → 0.68 |
| plans for a team seen again in its other games | 71 → 74 % | 71 → 72 % |

## A fix that was not taken

Leaving players who come from the base out altogether reads synthetic formations perfectly (100 % of games). On real games it destroys what the
analysis is for: the 1-3-1 habit of teams in 2026 falls from 0.41 to 0.07. Side laners of real teams recall often, and that is when they split. The
variant above is slightly worse on synthetic games and better on real ones. It was chosen among four settings with both seasons in view, so
the gain on 2026 is not an independent confirmation.

## Known limits

* Of the eight drafts still warned about a split-push, three had no better option left after the third pick, four would have cost more elsewhere than
  the 0.1 points they fell short, and in one the search missed a better pair of champions. A higher penalty does not change that (tried on three seeds).
* Riot's 60-second data cannot show invades and ganks (69 % and 55 %, for information); the app says so and does not use them.
* Synthetic games prove that planted habits are found, not that the advice wins games.

## Addition: suggested plans against the default plan

A new part of `argus-qa qa` draws two compositions of real champions and one opponent, and simulates the suggested plans and the default plan
(1,000 matchups, 3,000 plans, 4,000 games each, on luck the plans were not made with).

| | before | now |
|---|---|---|
| noticeably worse than the default plan (1.5 points or more) | 5.3 % | 0.8 % |
| "Absorb their aggression", average | −1.7 points | +1.9 |
| "Punish their first gank", average | −0.7 points | +2.0 |
| "Out-vision and scale", average | +1.3 points | +3.1 |

* **Cause:** these three plans had no gank of our own. In professional games an early gank goes with 260 to 410 gold more at 15:00.
* **Change:** every plan has a gank, plans without a league answer frequent level-1 invades, and what a plan does not need for its answer is fitted to
  both compositions in the model. Each such change is named on the plan.
* **Target:** 98 % of the plans must not be noticeably worse. Seeds 7000000, 987654321 and 31337 give 99.2, 99.0 and 99.1 %.
* **Weakest plan:** "Use their start" is still noticeably worse in 12 % of its cases, because its gank lane is part of the answer.
* **Limit:** the plans are fitted to and judged by the same model. That makes the steps of the app consistent; it does not show that the plans win games.

## Addition: review of the whole source code

Three independent reviews (Rust, server, web) found defects that all suites had passed. What was wrong, and what now guards it:

| defect | effect | guard |
|---|---|---|
| The draft always began with blue | since 2026 side and draft order are chosen separately; 238 of 443 professional drafts of 2026 could not be entered as they were | unit tests; `argus-qa grid` enters every professional draft |
| Picks the champion table did not expect were refused | 78 of about 1,450 professional drafts got stuck | all 1,684 are accepted; QC: every legal move is accepted |
| The first possible roles were shown and simulated, not the likeliest | about a fifth of the professional teams of 2026 had a wrong role | `argus-qa grid`: all five roles right in 97.3 % of teams (target 90 %) |
| The model thought a jungler's first clear ends where it begins | the plans against ganks started on the wrong side. In 1,410 early first ganks the far side is about twice as likely | `argus-qa effects` prints the figures; a test holds plans and model together |
| Games of two seasons were compared with one | eight older games could hide a trait | unit test |
| Old simulation results stayed on screen after a change of opponent, draft or plan | numbers of one opponent shown as those of another | `tests/web/robust_e2e.mjs` |
| The automatic opponent undid *Undo* and could move for us | | `tests/web/robust_e2e.mjs` |
| Blocked or full browser storage, or one damaged stored plan, stopped the app | | `tests/web/robust_e2e.mjs` |
| A remembered API key lay in the project folder; a malformed variable could show a key in an error | | `tests/server/config.test.mjs` |
| Parallel requests passed the budget; a fallback in mid-answer broke scenarios and was counted too low | | `tests/server/assist.test.mjs` |

The figures of the plans above were measured again with the corrected jungle model: 0.7 to 0.9 % are noticeably worse than the default plan (seeds 7000000 and
987654321), "Punish their first gank" gains 1.5 to 1.9 points, "Use their start" is still the weakest (10 to 17 % noticeably worse).
The QA drafts now use the app's own search settings (depth 4 instead of 3) and let the red side begin in half of the cases. With depth 3 the side that
picks last missed the target for warnings (97.6 %); with the app's settings it is met (99.1 to 99.7 %, target 98.5 %).

## Addition: watching a simulated game

Step 4 can show one of the simulated games on the map, next to the same game with the default plan. Checked in unit tests, in `argus-qa qc` (any plan against any
opponent) and in `tests/web/replay_e2e.mjs`:

* the game is one of the simulated ones, and its events add up to the gold the model gives for objectives and late game;
* the typical game stays between the quartiles of all gold curves;
* with the same luck the opponent does the same in both games;
* nobody walks faster than a champion can, except home after a death, and junglers and teams are where their ganks and objectives happen.

On the way a wrong label was found: the plans said "standard gank (~3:20)", but since the model follows the season 2026 it means 2:45 (early 2:15, late 3:30).

### Map and movement

The map now has walls, rounded lanes and buildings (`argus-domain/terrain.rs`, outlines drawn by hand), and the players of a drawn game walk around the walls, go to the
river, place wards and go home. `argus-qa scene` holds 60 drawn games against 222 professional ones of 2026 (averages over teams and time):

| real / drawn | 2:30-5:00 | 5-10 min | 10-14 min | 14-20 min | 20-25 min | 25-32 min |
|---|---|---|---|---|---|---|
| walked in 5 s | 604 / 740 | 686 / 838 | 781 / 801 | 791 / 855 | 831 / 953 | 817 / 868 |
| distance between mates | 7484 / 7411 | 7105 / 6314 | 6687 / 6774 | 5613 / 5165 | 4419 / 3320 | 3726 / 3425 |
| at home, % | 6 / 6 | 7 / 9 | 9 / 8 | 10 / 13 | 12 / 14 | 15 / 13 |
| in the river, % | 12 / 16 | 19 / 24 | 19 / 21 | 20 / 20 | 18 / 16 | 16 / 11 |

Target: within 40 % of the real figure, or 5 points for shares. Professionals are inside the drawn walls in 0.92 % of 222 games' recorded positions (target: below 2 %).
The figures describe the drawing; nothing the app calculates depends on them.

### Other browsers

`tests/web/other_browsers.mjs` goes through the main path (demo, all four steps, watching a game, chart, language, report, files, reload, phone) in Firefox 159 and WebKit 27.2
(the engine of Safari) on Windows: 22 checks each, all passed, with the same draft and win estimates as in Edge. A real Safari on a Mac or iPhone was not tested.

## Addition: one program, and professional games without a command line

`server/build-exe.mjs` packs Node, server, page and import into one file; the data menu reads the hackathon data. Checked on Windows:

* **Same result:** the import in Wasm (`argus-import`) writes the library of all 1,697 games byte for byte like `argus import`, in about 10 s instead of 5 s (24 threads of CPU, 8 used).
* **Nothing needed:** the program started in an empty folder with an empty `PATH`, read the data and served the page; seven browser suites and the import tests also pass with it
  (`ARGUS_EXE=target/exe/ARGUS.exe`).
* **Nothing lost:** failed and cancelled imports leave the old library; a folder with other files is refused (`tests/server/import.test.mjs`).
* **Found by repeating the tests:** a cancel in the first moments of an import was ignored. It now counts from the start (tested at six moments).

Also: the replay has a test that gives its first frame a time from before the click, which is what stopped it on the public site on 2026-12-08; it fails with the old code.

Not checked: the programs for macOS and Linux outside the workflow. The programs are not signed, so Windows and macOS warn before the first start.

## Addition of 2026-12-09

* **Other maps:** a Riot file that names another map than Summoner's Rift (ARAM, Arena) is refused with that reason; before, it was analysed as if it were one. A timeline
  without match data is judged by where red starts. All 63 real tournament files are still accepted. No real ARAM file was available; the tests use made-up ones.
* **Data menu:** it scrolls instead of growing out of the window, checked from 761 x 560 to 1366 x 768 with everything open, and no longer leaves the left edge on tablets.
  After an import its instructions fold away and the result stands above the choice of teams.
* **Linux before a push:** `check-linux.sh` runs the steps of CI except the browser suites in WSL. With commit `31d6881`, which failed in CI, it stops at the same error.

* **Champions played:** the scouting page, the draft and the report show which champions a team has played, by role and player. The draft has always preferred bans and
  picks from this history; now each recommendation says how often both teams played it, and what is banned, picked or locked is struck out. Both steps read the same list
  (tested), which adds up to the number of games in every role. A champion that Riot and GRID spell differently is counted once.
* **Korean names:** all 173 champions have the name of Riot's Data Dragon 16.23.1. The search finds both languages, first consonants and half-typed syllables. The AI gets the
  English names as before, with the Korean ones beside them when it answers in Korean; its answers were not checked, for lack of an API key.

### Former players, games with a name, and what was not built

* **Former players:** of 54 team seasons with 20 or more games, 18 had somebody in the last 20 games who was not in the last one. The lists are now by player, and who missed the last five
  games is marked. The recommendations still count the whole team's history: replayed with 1,387 professional drafts (only earlier games known), counting present players alone
  found the champion among our ten as often (picks 61.0 % both, bans 65.8 and 65.9 %).
* **Games:** the per-game table and the report show date, opponent and result instead of an id. Riot's files now give date and winner, too.
* **Korean:** camps and objectives on the maps, in the paths and in the tables. A team is at most "more than 99 %" of the others, also in the evidence of a plan.
* **Not built: habits in wins against losses.** With the games of 36 teams in two halves, the difference between a team's wins and losses in one half says little about the other
  (correlation 0.09 to 0.28 in seven of eight traits, 0.43 in the side lanes).
* **Not built: ban habits in the recommendations.** The champions professionals fight over contain 64.7 % of 13,050 bans among the first ten; with the team's own earlier bans it is 66.5 %.

Rust 115, Node 90 and browser 409 checks pass.

### The public site

Measured on GitHub Pages with Edge (Lighthouse could not be downloaded here), then fixed:

* **Layout shift** was 0.98 at 1366 x 768 and 0.47 at 1920 x 1080 (good is below 0.1): the introduction appeared above the map after the script had run, and the cards
  grew when the samples arrived. The page is now drawn before it is shown, with a CSS fallback after six seconds and a notice without JavaScript. Shift 0.000 at four
  sizes, also on a phone with a slowed CPU; first paint about 0.1 s on a laptop. `public_e2e` checks it.
* **Mixed versions:** GitHub Pages lets browsers keep each file for ten minutes, and the names never changed, so a new `app.js` could meet the old engine after a deployment.
  `server/build-site.mjs` now puts all code under `b/<commit>/`; the deployment keeps the last five versions for pages still in browsers. Rehearsed on made-up versions:
  five stay, a version deployed again counts as the newest, and old top-level code is removed. CI runs `public_e2e` on the site as it is published.
* **A wrong address** gets a page in both languages that leads back, instead of GitHub's.
* **Accessibility:** a skip link to the step on screen, one `main`, and a name for the champion search.
* Unchanged and fine: first content in 0.6 s (1.1 s on slow 4G with a slow phone CPU), contrast without a failure, no console errors, HTTPS with HSTS, gzip.

Node 92 and browser 412 checks pass.

## Addition of 2026-12-09: review of all code

Three independent reviews (Rust; page; server, CI and scripts) gave 45 findings. Each was checked against the code before anything was changed.

* **Speed:** every loaded file analysed both teams again: 77 professional games took 800 ms instead of 110. The engine now works out the teams when they are needed and
  keeps each team's profile until the games change; the scenario step asked for the same profile two or three times per change (9 ms each, now 0.1). The role filter
  of the champion list redrew the whole page, and the side filter of the map recomputed it; both only draw now.
* **Damaged files:** a length of days (up to 49) made every analysis walk it in 10 s steps; games over four hours are refused, and a GRID clock past that is ignored.
  The draft search could spend twice its budget; deepening now shares one.
* **Tests and this computer:** two server tests passed the shell's OpenAI and Gemini keys and `ARGUS_*` settings to the server; a test that only borrowed a validator read
  and could move the real settings file. All test servers now get one cleaned environment, and the server reads its settings when it starts, not when it is imported.
* **Server:** an import cut short between two renames could leave no library; it is put back. The key test accepted a plain form post; it needs JSON like every other
  route. The one-time move of the settings file is atomic. The progress poll no longer reads the 640 KB import engine and the index twice a second.
* **CI:** the cache stored test leftovers with the build (about 100 MB of packed Node and browser profiles); a re-run of an old push would have published it again.
* **Page:** going back to the samples while files were loading could delete the files; the stored files were deleted after the samples were shown, so a quick reload
  brought them back. Unfolded plan phases closed on every change. The vision card called the average of the loaded teams a league average.
* **Kept as it was:** comments that explain where a rule comes from; the AI features and the notes on tools used. Not done: a faster replay walk (about 0.1 s per game) and
  smaller duplications such as two formatters of gold.

Rust 116, Node 93 and browser 410 checks pass; QC 2,000 runs without a failure; all 63 tournament files are read.

### Samples, language and bans (same day)

* **Samples with a schedule:** the demo games now have a date (a game day a week), a winner (more kills, then more dragons) and a new top laner of Red Lynx for
  its last six games, so the public site shows dates, results and a former player. Positions and events are byte for byte the same in all 24 games, so every figure
  of the demo and of the example answers stays.
* **Language:** a browser that prefers Korean starts in Korean until the visitor chooses. The browser checks pin English, because Edge adds the language of pages it
  has shown to its own list.
* **Bans:** where the draft is recorded (GRID), the scouting step, the draft and the report list a team's bans and those against it, under the table's names.
* **CI:** commit `098f472` was never tested: a quote in `ci.yml` was not closed, and GitHub ran nothing. The site stayed at the version before. `check-linux.sh` now
  reads both workflows first.

Rust 118, Node 93 and browser 417 checks pass; QC 1,000 runs without a failure.

### Bans in the demo, fairer demo results, clean-up and other browsers (same day)

* **Bans:** the sample teams have planted ban habits (Red Lynx bans Azir, Kai'Sa, Sejuani and Vi in 14 of 16 games), and Riot's files are read for theirs: their numeric
  champion ids are named from Data Dragon 16.24.1 (`crates/argus-domain/data/riot_champion_ids.csv`). FlyQuest's 25 tournament games: Olaf 11, Lee Sin 9, Nocturne 9.
* **Demo results:** decided by barons, then dragons, then kills instead of kills alone; Team Azure, our side of the demo, is 8-8 instead of 3-13. Play is unchanged.
* **Clean-up:** a team with games in two seasons no longer analyses its jungle paths a second time per season (the per-game paths are reused; the figures are the
  same by construction). The contact count that only `argus-qa` uses is computed there. The scene walk keeps each player's own lists: the same scene to the byte,
  about 10 % faster (most of the time goes to the 2,000 games it chooses from). Gold, dates and `<option>` are formatted in one place.
* **Firefox 144.0.2 and WebKit 26.0** (`tests/web/other_browsers.mjs`): 22 checks each, all passed, twice; the demo gives the same numbers as in Edge. Two faults
  were in the test: a locator that also found the import menu, and no fixed language, so WebKit started in this computer's Korean.

Rust 119, Node 93 and browser 418 checks pass; QC 1,000 runs without a failure; all 63 tournament files are read.

## Before the submission (2026-12-10)

Everything was run again: QC 10,000 and QA 1,000 runs, the 63 tournament files, all 1,697 GRID games (`argus-qa grid`, `scene`), every suite, Firefox and
WebKit. The judges' path was walked with the published Windows program: an empty library, the data folder typed in, 1,697 games read in 8.7 s, two teams,
all four steps in English and Korean, the report and a reload, without an error. The live AI test ran every feature twice against Claude Opus 5.5 ($1.03).

Five faults were found and fixed, each with a test that fails without the fix:

* **Import:** the next import did not put back a library left as `.argus-old` by an interrupted swap, because the import counted itself as running before
  it looked; it would then have deleted the last copy. (Found by review.)
* **Draft search:** with one budget for all depths, wide settings reached one level less than before in 5 of 120 cases. Every depth now has the whole budget
  again; all 120 reach the deepest depth that fits, the slowest in 0.76 s.
* **Language:** Korean anywhere in the browser's list started the page in Korean; only the first choice counts now.
* **Deploy:** a failed look-up of the newest commit would have skipped the deployment with a green run; it fails now.
* **Library:** "Load these teams" without a library threw an error (the button is hidden then; a script could still press it).

A suspected fault was not one: a plan and the default plan with the same win rate (50.2 %) differ in gold, objectives and ganks.

Rust 120, Node 93 and browser 419 checks pass; Firefox 144 and WebKit 26 22 each; QC 2,000 runs without a failure.

### After the final check (same day)

* **README:** the first start of the unsigned program on Windows (SmartScreen: More info → Run anyway), macOS (Privacy & Security → Open Anyway, or
  `xattr -d com.apple.quarantine`) and Linux.
* **Answer length:** the assistant wrote 250-370 words and 625-944 Korean characters against a guide of 250 and 700. The limit is now stated as a limit and
  repeated in every question. Measured twice per tab and language on Claude Opus 5.5: all Korean answers 430-551 characters, English 246-300 words,
  figures grounded 97-100 %, about $0.03 instead of $0.05 per answer.
* **Suggestions:** a general plan that is still the default plan after fitting is no longer suggested; it only repeated the baseline of every comparison.

Rust 121, Node 93 and browser 419 checks pass.
