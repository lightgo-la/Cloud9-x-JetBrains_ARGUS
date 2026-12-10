# ARGUS guide: how it works, what was measured, how it is tested

Coaching tools on one pipeline, **① Scout → ② Draft → ③ Scenarios → ④ Simulate** (numbered steps in the
header; the matchup bar below it — *Us* vs *Opponent* — is shared by every step, and *Next →* moves on): one Rust core, compiled to one Wasm binary,
driving a plain-JS + Canvas front end (no npm dependencies).

```
[web/: vanilla JS + <canvas>]
        │  JSON for small structured results, Float32Array views over Wasm memory for grids/tracks
┌───────▼──────────────── argus-wasm (wasm-bindgen, cdylib) ─────────────────┐
│  macro-core                          │  draft-core                          │
│  - jungle pathing 0–4:00, Lv1 invade │  - 192-bit ChampSet draft state      │
│  - first gank lane/time              │  - pro 20-step order, Fearless locks │
│  - pre-objective ward density 64×64  │  - composition scoring + warnings    │
│  - lane swap / ADC mid after 14:00   │  - beam alpha-beta minimax search    │
│  - 1-3-1 / 1-4 / grouped formations  │  - weights from opponent tendencies  │
│  - team tendency vector  ────────────┼──▶ (the closed loop)                 │
└──────────────────────────────────────┴──────────────────────────────────────┘
        │
argus-domain: Coord, Side, Role, Millis, map zones/camps, MatchTimeline,
              adapters (GRID-style stream, Riot Match-V5), objective timers
```

| crate | role |
|---|---|
| `argus-domain` | common model, map geometry, **adapters** that normalise provider JSON (`WARD_PLACED` / `ward-placed`, `UTILITY` / `support`, `100` / `blue`) |
| `macro-core` | spatial/temporal analyses and the team profile |
| `draft-core` | Fearless draft state, evaluation and search |
| `argus-wasm` | `Engine` (testable natively) + thin `#[wasm_bindgen]` wrapper |
| `scenario-core` | strategy plans, data-driven plan suggestions, Monte-Carlo plan simulation |
| `argus-sim` | deterministic synthetic matches with planted, recorded tendencies |
| `argus-grid` | reads real **GRID series feeds**, infers roles, builds the local match library |
| `argus-import` | the same import as a second Wasm file for the local server; not part of the page |
| `argus-cli` | `argus gen` / `argus analyze` / `argus bench` / `argus import` |
| `argus-qa` | QC (oracle + fuzzing), QA (accuracy vs truth, draft quality), checks on real Riot and GRID games |

## Run

### As one program

```sh
node server/build-exe.mjs              # after the steps below -> target/exe/ARGUS.exe (Windows) or target/exe/argus, about 100 MB
```

A double click starts ARGUS and opens the browser; whoever runs it needs neither Rust nor Node. Node itself, the server, the page and the import are inside,
no settings, keys or match data. It stops when its window is closed. If port 8765 is taken by another program it uses the next free one; if ARGUS runs already, it only opens
the browser. The program is **not signed**: Windows (SmartScreen) and macOS ask before the first start. `.github/workflows/program.yml` builds it for Windows, macOS and Linux.

### From source

Requires Rust (stable), the `wasm32-unknown-unknown` target and `wasm-bindgen-cli` **0.2.130**
(must match the crate version):

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
./build-web.sh                         # builds web/pkg and server/pkg, and generates web/samples if missing
cd server && npm install && cd ..      # once: installs the Anthropic SDK for AI Assist
node server/server.mjs                 # serves web/ + the AI endpoint on http://127.0.0.1:8765
# open http://127.0.0.1:8765          (#draft opens the draft board, #draft&auto=12 auto-plays 12 steps)
# Without AI, any static server works: python -m http.server 8765 -d web
```

```sh
cargo test --workspace                 # 120 tests
./check-linux.sh                       # the last commit on Linux (WSL), before a push; about a minute
python bench/mutants.py                # fault injection: 29/29 mutants must be caught
cargo build --profile qa -p argus-qa   # optimised + overflow checks
./target/qa/argus-qa qc --runs 10000   # oracle/fuzz QC  — see QA_QC_REPORT_2026-12-08.md
./target/qa/argus-qa qa --runs 1000    # accuracy & draft-quality QA
cargo run --release -p argus-cli -- bench
node bench/wasm_bench.mjs              # times the real Wasm binary in V8
```

## Your work stays, and can be shared

* **Saved in this browser**: loaded match files (IndexedDB), the draft series with its finished games and locks,
  the scenario library and the matchup survive a reload. *Reload samples* (data menu) removes the files again
  after asking; so do *New series* and *Reset game*, and the last discarded draft can be brought back. Nothing is uploaded; another browser or a private window starts empty. AI conversations and
  simulation results are not kept.
* **Report** (header) puts scouting, draft, game plans and simulation of the current matchup on one page in the UI
  language: print it or save it as PDF, download it as a single HTML file (images included, no scripts), or
  share it from a phone.
* **Introduction and demo**: the first visit explains the app; *Show me* drafts a whole game, makes plans and compares them. It asks before it
  replaces a draft. *About ARGUS* at the bottom brings the introduction back.
* **Without the ARGUS server** (the public site) the AI panel shows example answers written in advance for the demo matchup and says so;
  `tests/web/public_e2e.mjs` compares their numbers with the demo.
* **First visit**: the app is usable after the 8 sample games of the first matchup, the other 16 follow. On a 1.6 Mbit/s line and a slow
  device that takes 7 s instead of 12 s.
* **Browsers**: the tests run in Edge and Chrome. `tests/web/other_browsers.mjs` goes through the main path in Firefox and WebKit (the engine of Safari): 22 checks
  each, passed in Firefox 144 and WebKit 26 on Windows. It needs Playwright and is run by hand; a real Safari on a Mac or iPhone was not tested.
* **Phones and tablets**: every step works from 360 px width with finger-sized controls. Because the server listens
  on 127.0.0.1 only, opening ARGUS on a phone needs a static host for `web/` (without the AI features).

```sh
node tests/web/public_e2e.mjs             # the public site without a server: introduction, demo, examples, map: 51 checks
node tests/web/robust_e2e.mjs             # changed inputs, quick clicks, blocked or damaged storage, Back button, focus: 37 checks
node tests/web/replay_e2e.mjs             # watching a simulated game: which one, controls, comparison, phone: 45 checks
node tests/web/import_e2e.mjs             # adding professional matches from the data menu (made-up data): 13 checks
# ARGUS_EXE=target/exe/ARGUS.exe before a suite tests the packed program instead of server.mjs
node tests/web/session_e2e.mjs            # saving, restoring, confirmations, first visit, keyboard, report: 49 checks
node tests/web/library_e2e.mjs            # library, league comparison, pro priority (made-up library): 23 checks
node tests/web/mobile_e2e.mjs             # 5 screen sizes, 2 languages: 28 checks
```

## Scenarios and simulation (steps 3–4)

* **③ Scenarios** turns scouting + draft into executable game plans (jungle start, level 1, first gank lane
  and timing, jungle focus, vision, objective priority, lane swap, late formation, tempo) with phases, win
  conditions, risks and evidence. *✦ Generate with AI* asks Claude for them via structured outputs (JSON
  schema, validated server-side); *Suggest from data* builds three without AI. Plans can be edited inline,
  duplicated and ticked *Compare* (up to 3).
* **④ Simulate** runs the plans through a Monte-Carlo model in Wasm (`scenario-core`): opponent behaviour is
  sampled from the scouted tendencies each game, compositions come from the draft, and every plan sees the
  same random draws (same seed → same result). Output: win estimate with 95 % interval vs a default-plan
  baseline, gold difference over time (medians; 10–90 % band of the baseline, the others on hover), gold by phase, and single changes that would
  improve each plan (one click adds the tuned variant). It is a model for *comparing* plans, not a match
  prediction; differences below 1.5 points are shown as no difference.
* **Watch a game** shows one of the simulated games on the map: the most typical one, a typical win or loss, or one that only this plan (or only the default
  plan) wins. Next to it runs the same game with the default plan: the same opponent and the same luck, so what differs comes from the plan. What happens,
  when, and who comes out ahead is the model's; it knows no positions, so the walking in between is drawn (`scenario-core/scene.rs`): the opponent's
  jungler on a scouted path, waves pushed by gold, trips to the river, wards (as many as plan and opponent have), recalls, the teams at the objectives and in
  their late formation, all around the walls. `argus-qa scene` compares it with professional games: how far players walk, how far apart a team is, how much they
  are at home and in the river. The modelled times of the objectives are fixed, and towers only mark their places.
* **Suggestions depend on the opponent.** Against a professional team, *Suggest from data* starts from what that team does more or less than
  the other teams of its season (jungler in the enemy half, early kills, vision, side lanes, formations, start side). A trait gets a plan
  only if it is real with a probability of at least 90 % and 8 games were seen; otherwise the plans are general and the page says so.
* **Plans are fitted to the draft.** Every plan has a gank of its own, and what it does not need for its answer (late formation, vision, gank lane)
  is changed if the model finds that at least 1.5 points better; the card names the change. Level 1, tempo and objective side are left alone,
  because the model only assumes their effects. `argus-qa qa` compares the plans with the default plan on other luck: about 1 % are noticeably worse
  (5 % before fitting). This says that the plans fit the model, not that they win real games.
* **How far to trust them.** The threshold was chosen on 2025. Of the plans made from one half of a team's 2026 games, 72 % show in the other half
  (in other teams' games 30 %), and 9 % point the opposite way. Nobody has tested whether following a plan wins games.
* **What the model's effects rest on** (`argus-qa effects`, 3,092 professional team games; strength before the game and side held fixed):

  | choice | in real games | in the model |
  |---|---|---|
  | start side | −103 ±139 gold at 15:00; the first gank comes on the far side about twice as often | where junglers meet |
  | time of the first gank, per minute | −2 ±57 gold | next to nothing |
  | an early gank at all | +260 to +410 gold at 15:00 | yes; the baseline plan has one |
  | a control ward more before a dragon | +2.4 ±0.8 points to take it | yes |
  | lane swap (2025) | −190 ±200 gold | small cost |
  | 10 % more 1-3-1 / grouped late | −7.3 ±2.2 / +4.9 ±1.2 points to win at equal gold | splitting needs champions for it |
  | level-1 invade, tempo, objective focus | no usable sample | assumptions, neutral without a fitting composition |

  These are associations: a team that is ahead also wards and groups more.

## Settings (⚙, top right) — connecting Claude, OpenAI or Gemini

Open **Settings** (the dot on the button is green when a key works, amber when none is set), choose the service, paste its
API key, pick a model and press **Save & test**:

* **Services**: Claude (Messages API), OpenAI (Responses API: GPT-6.2 Sol, GPT-6.2 Astra, GPT-6.1 Terra, GPT-6 Luna) and Gemini (Interactions API:
  Gemini 4 Hydrogen, Neon, Carbon, 3.5 Flash-Lite). Each has its own key and can be switched at any time; a running conversation goes on with the other
  service, which then gets the texts but not the reasoning of the one before. Keys also come from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and
  `GEMINI_API_KEY`. Nothing is stored at OpenAI or Google (`store: false`).
* **Gemini's free tier** uses what is sent to improve Google's products, which the licence of the GRID data does not allow: use a paid project for
  professional matches.
* `server/providers.mjs` translates OpenAI and Gemini into the events of Claude's API, so answers, scenarios, cost, stop and budget share one path.
  So far it was only tested against local stand-ins written from the documentation (2026-12-08), not against the real OpenAI and Gemini services.
* Claude models: Claude Opus 5.5 (default, best analysis), Sonnet 5.5 (faster), Haiku 5.5 (fastest, cheapest; no
  server-side refusal fallback, so it is sent without one).
* *Test connection* calls the Models API for the chosen model — it checks the key and access without
  generating anything. *Full test* sends one tiny real request with the features ARGUS relies on
  (adaptive thinking, effort, structured outputs; well under a cent), so an account without structured
  outputs is told up front that AI scenario generation will not work.
* **Usage & budget**: every answer shows its estimated cost and the session total (list prices; the
  Console's billing is authoritative). An optional *session budget* makes the server refuse further AI
  requests (HTTP 402, with a Settings shortcut in the panel) once the estimated spend reaches it; *Reset
  counter* starts again. The budget is saved with *Remember on this computer*. A stopped or interrupted
  answer counts too: its input as reported, its output estimated from the text that had arrived (only a
  summary of the reasoning is streamed, so a stop during long thinking is underestimated). Answers being written reserve their expected cost, so
  several at once cannot pass the budget together; if Claude's fallback model takes over, both attempts are counted.
* The key is posted once to the local server (127.0.0.1) and kept in that process; the browser only ever
  sees a masked hint (`sk-ant-…abcd`). Tick **Remember on this computer** to save it in
  a folder of your user account (Windows: `%LOCALAPPDATA%\argus\settings.json`, Linux: `~/.config/argus/`, macOS: `~/Library/Application Support/argus/`;
  deleted again by *Remove key* or unticking). It is plain text, but outside the project, which may be synchronised or handed on. A key entered here
  takes priority over `ANTHROPIC_API_KEY`.

## AI Assist (Claude)

Each analysis tab has an **AI Assist** button that opens a panel on the right. It answers strategy and
tactics questions about *what is on screen*: every question is sent together with the current analysis
(the team profile on Macro Scouting; the series, picks/bans, Fearless locks, composition reports and the
engine's ranked recommendations on the Draft Board). Five quick questions per tab — e.g. *Their game plan*,
*Early-game counter*, *Objective setups* / *Explain #1 recommendation*, *Plan this phase*, *Fearless pool risk* —
plus free-form follow-ups; one conversation per tab; answers stream in the UI language (EN/KO).

```sh
node server/server.mjs                 # then ⚙ Settings → paste the key; or set ANTHROPIC_API_KEY / `ant auth login`
```

* Model `claude-opus-5-5` by default (Settings or `ARGUS_MODEL`), adaptive thinking, effort from the
  panel's *Depth* menu (Fast ~30 s / Balanced ~40 s / Deep ~60 s on Opus 5.5, measured), streaming, and
  server-side refusal fallbacks (`fallbacks: "default"`); a declined or stopped answer is not kept in the
  conversation.
* **Append-only conversations**: the system prompt is fixed; the on-screen context and the reply language
  travel in the user turn, and the context is sent again only when the screen changed. Both sides of every
  turn are replayed exactly as sent and received. The API ties the model's thinking blocks to everything
  before them and, for accounts created since 2026-08-31, rejects a follow-up whose history was edited.
* **Caching**: explicit breakpoints after the static prompt and after a newly sent context, with the
  question and the language line after them, so every first question about the same screen — in either
  language — reuses the cached prefix; the top-level automatic breakpoint covers the conversation tail for
  follow-ups.
* **Waiting**: the model often thinks for 10-20 s before writing. The panel shows the elapsed time and
  the latest line of its summarized reasoning (`thinking.display: "summarized"`), suggests a faster
  depth after 60 s, and keeps the reasoning summary in a collapsed section under the answer.
* **Length**: answers aim at 120-250 words (Korean ~400-700 characters) unless a full plan is asked for;
  "N lines" questions get exactly N lines without nested bullets.
* **AI scenarios stream one by one**: the server cuts each scenario object out of the structured-output
  stream as soon as it closes (`server/pricing.mjs` › `ScenarioStream`), validates it and sends it, so the
  first card appears long before the whole answer is done.
* The server listens on 127.0.0.1 only and accepts only same-origin `application/json` requests (blocks
  other websites and DNS rebinding from spending the key); bodies are size-limited and validated.
* The page has a content security policy (own code only, no outside connections); files are served compressed.
* The panel's *What is sent* section shows the exact JSON of the last request. Answers are rendered with a
  small escaping Markdown renderer (`web/md.js`), so model output cannot inject HTML.
* If `ANTHROPIC_BASE_URL` or `ANTHROPIC_CUSTOM_HEADERS` is set in the shell, the SDK uses them; the server
  prints a note at start-up so a proxy is never a surprise.

```sh
node --test tests/web/md.test.mjs         # Markdown renderer incl. injection cases
node --test tests/server/assist.test.mjs  # server (assist, scenarios, settings) against a local mock API (no spend)
node --test tests/server/config.test.mjs  # where settings and keys come from, damaged files
node --test tests/server/providers.test.mjs  # OpenAI and Gemini against local stand-ins (no spend)
node tests/web/providers_e2e.mjs          # choosing a service, keys, switching in a conversation: 21 checks
node tests/web/assist_e2e.mjs             # headless Edge + mock API: 31 UI checks
node tests/web/flow_e2e.mjs               # 4-step workflow, Settings, budget, streaming, cost: 54 checks
node tests/web/load_e2e.mjs               # loading match files, readable and not: 10 checks
node --test tests/live/quality.test.mjs   # the live test's quality metrics (grounding, compliance, ...)
node tests/live/run.mjs --mock            # dry run of the live test against the mock (free)
```

## Live test against a real API (costs money)

```sh
ANTHROPIC_API_KEY=... node tests/live/run.mjs --runs 3 --budget 3      # or --key-file <path>
OPENAI_API_KEY=... node tests/live/run.mjs --model gpt-6.2-sol --runs 1 --budget 1
GEMINI_API_KEY=... node tests/live/run.mjs --model gemini-4-hydrogen --runs 1 --budget 1
#   --model claude-sonnet-5-5   --no-ui (skip the panel runs)   --judge (grade answers with Haiku 5.5)
```

Every AI feature (assist on all four tabs, AI scenarios, both Settings tests) runs through the real server
in three situations — mid-draft scouting the opponent, before the draft, complete draft scouting
ourselves — alternating English/Korean, depth and follow-ups; then one question per tab and one scenario
generation through the actual UI, and every AI-generated plan through the Wasm simulator. The budget is
enforced by the server's session budget (in-flight requests can overshoot it slightly). The key is passed
only to the local server and scrubbed from `target/live/<timestamp>/` (`summary.md`, `results.json`).

Automatic checks per answer (`tests/live/quality.mjs`, unit-tested): share of numeric claims found in the
context (percentages, m:ss times, decimals, ratios, complements of shares; whole-minute times and draft
step numbers are references, not claims), length against the guide, "N lines" compliance, answer
language, draft value read as a win probability, synthetic-data caveat, unsafe HTML after rendering.
Unverified figures are not necessarily wrong — in the first run (100 answers, Opus 5.5) 94 % were found
in the context and the rest were coaching timings ("be top by 3:15") or arithmetic on context figures;
no invented statistics were found on review.

## Continuous integration

`.github/workflows/ci.yml` runs clippy, all Rust, Node and browser tests on every push and pull request, and publishes `main` to GitHub Pages
(`gh-pages`) when they pass. It needs no secrets and never sees the GRID data. `./check-linux.sh` runs the same steps without the browser suites in WSL, with the
same compiler and Node version, so that what only fails on Linux is found before the push.

The published site is `node server/build-site.mjs` of `web/`: the code goes to `b/<commit>/`, and the deployment keeps the last five versions, because
GitHub Pages lets browsers keep every file for ten minutes and a page must not combine two versions.

## Background designs

**Background** (top right) opens a picker with **20 built-in designs** (CSS only, no image assets — `web/bg.js`)
and a **custom image** slot. A custom image is applied only if it meets *every* requirement; otherwise each
failed requirement is listed and the background stays as it was:

| requirement | value |
|---|---|
| format | PNG, JPEG or WebP |
| file size | ≤ 8 MB |
| width | 1920 – 7680 px |
| height | 1080 – 4320 px |
| aspect ratio | 1.5 : 1 – 2.4 : 1 (16:10 to 21:9; 16:9 recommended) |
| readable | the file must decode as an image |

The choice is kept in `localStorage`; the custom image in IndexedDB (too large for `localStorage`), with an
adjustable darkening overlay so panels stay readable. Start-up never waits for IndexedDB.

```sh
node --test tests/web/bg.test.mjs                  # requirement logic (6 tests)
python tests/web/make_bg_assets.py target/bg-assets  # valid + invalid test images
node tests/web/bg_e2e.mjs                          # drives real headless Edge over DevTools: 26 checks
```

## Data

### Professional matches: the hackathon's GRID data

**In the app**: download the data from its repository (*Code → Download ZIP*), unpack it, and open *Add professional matches* in the data menu. ARGUS looks for it on the
desktop, in the downloads, documents and home folder and beside itself; any other folder can be entered. The server does the work with the same Rust code as
the command (`argus-import`, up to eight threads): 1,697 games in about ten seconds, and every file is the same, byte for byte. An import can be cancelled; the old library stays until the new
one is complete, and a folder with anything else in it is never replaced.

**On the command line**:

```sh
git clone https://github.com/cloud9esports/stl-hackathon-2026-grid-starter   # next to this folder, not inside it
cargo run --release -p argus-cli -- import --data ../stl-hackathon-2026-grid-starter
node server/server.mjs                                                       # data menu -> Professional matches (GRID)
```

`argus import` reads 745 series (1,697 valid games, LCK, LEC, LTA and LCS 2025-2026) in about five seconds and writes a local library to
`~/.argus-lol/library` (`--out` or `ARGUS_LIBRARY` to change it; the server looks in the same place). In the app, pick two teams, a
season and the number of games. Every game has the positions of all ten players every 2-3 seconds, the draft in order and the winner.

**Licence.** The data belongs to GRID, Riot Games and Cloud9 and may only be used by participants, for the hackathon project, during the
hackathon (read its `LICENSE.md`). ARGUS is built around that: nothing from the data is in this repository except aggregates (league averages, role
additions, fitted constants); `import` refuses to write into a project repository; the library ignores itself in git; the server gives it to this
computer only; `web/` on a static host has no access to it. If you use the AI features on it, choose an account that does not train on your inputs.

What GRID does not say, ARGUS works out or admits:

* **Roles** are inferred from where players spend the laning phase, by vote over all their games.
* **Wards**: a control ward that leaves the inventory was placed there; trinket wards are not in the data. Counts say "control wards".
* **Timers** follow the patch: 15.1-15.8, 15.9-15.24 and 16.x differ in camps, grubs, Herald and Baron (`argus-domain/src/rules.rs`).

### What the real games changed

`cargo run --release -p argus-qa -- grid [DATA_DIR [RIOT_DIR]]` checks all of this again (10 s) and prints aggregates only.

| question | finding | consequence |
|---|---|---|
| Is the feed read correctly? | 19 LEC games that Riot's own files describe, too, and that were not used for tuning: 190/190 roles, kills equal in 19/19, positions 122 units apart in the median (map: 15,000) | the analyses stand on solid ground |
| Are ganks found? | the rule made on synthetic games had the jungler's first lane kill in 32 % of cases; "comes within 1,200 units of an enemy laner in a lane" has it in 92 % | new gank detection |
| Late-game formations | 58 % of snapshots were "other", because somebody always wards or resets | one straggler is allowed: 17-20 % "other" |
| Which tendencies are habits of a team? | vision before objectives, side-lane presence and the jungler in the enemy half are stable between odd and even games; **the lane of the first gank is not** (correlation about 0) | teams are compared with all professional teams of their season, corrected for the number of games; the gank lane no longer moves the draft |
| Does the composition score predict winners? | no (AUC 0.48 on 1,397 games with only earlier ones known, a coin has 0.50; champion win rates 0.54) | it stays a tool for *fit*; no synergy or matchup scores were added, because they would look precise and mean nothing |
| Do we recommend what professionals play? | their pick was among our ten in 25 % of 2026 drafts, their ban in 21 %; with professional presence (tuned on 2025) 53 % and 60 % | *Pro priority* in the draft, switchable |
| Is the plan simulator realistic? | even matches were far too close: ±1,060 gold at 15:00 instead of ±2,660 | gold swings, snowball, objective odds, side advantage and comebacks are fitted to 1,697 games |

Agreement with professionals is not proof of a good draft: it makes recommendations and expected replies realistic.

### Synthetic samples

Without the data, `web/samples/` holds **synthetic matches** (`argus gen`). Three fictional teams have planted tendencies (e.g. *Red Lynx*:
botside start 75 %, first gank top 70 % at ~2:55, heavy dragon vision, 1-3-1 late) — stronger than any real team's, so that every feature shows something. Each
game also records what actually happened (`truth.json`), and `macro-core/tests/truth.rs` checks the analysis **game by game** against it:
start side, first three camps, Lv1 invade, first gank lane and time, lane swap, ADC mid shift,
exact pre-objective ward counts, dominant formation.

### Your own files

**Load match JSON** takes single files. The first readable file replaces the samples; a file that
cannot be read is reported and leaves the loaded data as it was:

* **ARGUS game file** (`grid-like/v1`) — one compact file per game, as `argus import` writes it: `positions-snapshot`, `ward-placed`,
  `monster-killed`, `champion-kill`, `level-up`. A raw GRID series feed (`.jsonl`, `.zst`) has to go through `argus import`.
* Only games on Summoner's Rift: files of other maps (ARAM, Arena) are refused.
* **Riot Match-V5** — a timeline DTO, or `{ "match": …, "timeline": …, "teamNames": {"100": …, "200": …} }`, with or
  without Riot's `metadata` / `info` wrappers (tournament exports have none). Without `teamNames` the tag in
  front of the player names is used. Its limits are surfaced, not hidden: positions exist only once per frame
  (60 s), so paths are interpolated and only the start camp is read; **level-1 invades, the order of the first clear and
  first ganks cannot be seen** and are shown as such; `WARD_PLACED` has no coordinates, so the placer's
  position is used and counted as estimated. Ward *counts* stay exact.

### Checked against Riot's figures

```sh
node tests/real/fetch.mjs --team Cloud9 --games 20    # Leaguepedia's public API -> target/real (CC BY-SA, not in this repository)
cargo run --release -p argus-qa -- real target/real   # compares with the figures in Riot's own match DTO
```

Run it when a season starts: it fails when a timer moved or a champion is missing. On 2026-12-07, 20 Cloud9
and 15 T1 tournament games (patches 26.16–26.20):

| | before | now |
|---|---|---|
| files accepted (Cloud9) | 0 / 20 | 20 / 20, T1 15 / 15 |
| start side of the jungler vs the camp at 1:00 (Cloud9) | 16 / 37 | read from that frame: recognised 38 / 40, T1 29 / 30 |
| wards vs Riot's `wardsPlaced` | +13 % (traps counted) | 5,029 vs 5,028; T1 3,999 vs 3,994 |
| void grub timer | 6:00 (2 min early) | 8:00, first kill 4 s later |
| objective kills per team | – | 280 / 280 |
| champions missing | Locke, Zaahen | none |

The Cloud9 games were used to find the faults; the T1 games were only used to check the result.

## Measured performance

Release build, this machine (Windows, x86-64). Native = `argus bench`; Wasm = `node bench/wasm_bench.mjs` (V8).

| operation | native | Wasm |
|---|---|---|
| parse 24 games / 6.8 MB JSON → timelines | 31 ms | 54–87 ms |
| full team profile (16 games) | 0.6 ms | 1.0–1.6 ms |
| dragon ward heatmap 64×64 | 12 µs | 24–41 µs |
| grid → JS: zero-copy view vs JSON round-trip | — | 0.14 µs vs 173 µs |
| draft recommend, depth 2 / beam 6 | 31 µs | 0.31 ms |
| draft recommend, depth 4 / beam 6 | 0.73 ms | 2.0 ms |
| draft recommend, depth 6 / beam 4 | 2.5 ms | 8.5 ms |

Shallow search is in the tens of microseconds natively; the default UI depth (4) costs ~2 ms in the browser.

## How the draft engine decides

* **Order**: since 2026 teams choose map side and draft order separately ("First Selection"), so *First pick* is a setting of its own, per game.
  Of 443 professional drafts of 2026, 238 were opened by the red side.
* **State**: bans, picks and Fearless locks are `[u64; 3]` sets; availability is `all − taken − locked[side]`.
  *Hard* Fearless locks every champion picked in earlier games for both teams; *Soft* locks only a team's own picks.
* **Pro priority** (with the GRID library): up to 60 points per pick for how often professionals recently picked or banned the champion, newer
  games and the current patch counting most; champions also gain the roles they are really played in.
* **Score** (per team, 0–~100): damage-type balance (phased in from 2 picks), saturating frontline / hard-CC /
  waveclear / damage targets, average side-lane and early-game strength, comfort from the team's match
  history, −40 if the champion table does not know five distinct roles for the picks.
* **Limit**: a search stops after 250,000 nodes (about a second in the browser) and keeps the deepest complete result; the page says how
  deep it went.
* **Search**: alpha-beta minimax over the remaining steps; each node expands only the `beam` best moves by
  one-ply gain; a ban is valued by what it denies the opponent. Pruning is verified to return the same values
  as plain minimax.
* **Counter floors**: when the opponent crosses a warning threshold (1-3-1 ≥ 40 %, aggression ≥ 0.5,
  top-gank share ≥ 0.5) the same threshold becomes a floor in our score, so the engine does not recommend
  compositions it then warns about; composition warnings (AD/AP-heavy, no frontline, low CC) are score steps too.
* **Roles** never forbid a pick: an unusual one is accepted and named, and the recommendations are made around it. Shown and simulated are the likeliest
  roles, from the table and, with the library, from what professionals play: right for all five players in 97 % of professional teams. All 1,684
  complete drafts in the GRID data can be entered.
* **Closed loop**: the opponent's tendency vector re-weights *our* score — e.g. early aggression 0.75 →
  early-game weight ×1.9; 1-3-1 in 55 % of late snapshots → side-lane ×1.9 and waveclear ×1.6; top-gank
  share 0.69 → extra early/tank weight on our top laner — and adds counter-warnings to our composition.

The champion attribute table (`draft-core/data/champions.csv`, 173 champions, 0–5) is a **heuristic seed**
meant to be tuned by the coaching staff, not an authoritative rating.

## Known limits

* Formations have no ground truth: their radii are chosen so that teams are stable from game to game and planted formations are recognised. First
  camps are right in about 86 % of real games (start side: 97 %).
* The league comparison knows LCK, LEC, LTA and LCS teams of 2025-2026 only.
* *Locke* and *Zaahen* (new in the champion table) are rated from one to two games and Riot's class tags; check them first.
* The draft score does not predict who wins (see above); no model here does without knowing how strong the teams are.
* Champion names come from the game; no game art is used (the minimap is a schematic).
