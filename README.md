# Cloud9-x-JetBrains_ARGUS

![JetBrains IDE](https://img.shields.io/badge/IDE-JetBrains-000000?logo=jetbrains&logoColor=white)
![JetBrains Air](https://img.shields.io/badge/Agent-JetBrains%20Air-FF318C?logo=jetbrains&logoColor=white)
![RustRover](https://img.shields.io/badge/IDE-RustRover-F45D22?logo=jetbrains&logoColor=white)

<img width="2500" height="1200" alt="ARGUS_" src="https://github.com/user-attachments/assets/b7e32fa7-a2e1-4470-a027-8843a54b8857" />

https://lightgo-la.github.io/Cloud9-x-JetBrains_ARGUS/

▶️ Watch the Demo Video: https://youtu.be/nt_c81XckYk

## What it is

ARGUS is a League of Legends coaching tool: scout the opponent, draft against them, prepare game plans and compare them.

1. **Scout**: jungle paths, first ganks, vision before objectives, lane assignments and late-game formations of a team, compared with the other professional teams.
2. **Draft**: a Fearless series with recommendations that take the scouted opponent into account.
3. **Scenarios**: game plans that answer what sets this opponent apart, from the data or written by AI (Claude, OpenAI or Gemini).
4. **Simulate**: the plans side by side, with what is measured and what is assumed, and a simulated game to watch on the map.

One Rust core, compiled to one WebAssembly file; the page is plain JavaScript and Canvas. English and Korean, desktop to phone. Built in RustRover with JetBrains Air.

On the site above, *Show me* fills all four steps with one click. It shows **synthetic sample games**, and example answers instead of live AI. Professional games run on your own computer only, because of the data's licence (below).

## For judges: professional games in three steps

1. Download ARGUS for your computer from the [latest release](https://github.com/lightgo-la/Cloud9-x-JetBrains_ARGUS/releases/latest) and unpack it. It is one program and needs neither Rust nor Node. It is not signed by a publisher, so the first start takes one extra step:
   - **Windows** (`ARGUS-windows-x64.zip`): double-click `ARGUS.exe`. If "Windows protected your PC" appears, choose *More info* → *Run anyway*.
   - **macOS** (`ARGUS-macos-arm64.tar.gz`, Apple silicon): double-click `argus`. macOS blocks it the first time; open *System Settings* → *Privacy & Security* and choose *Open Anyway* next to "argus". Or, in Terminal, in the unpacked folder: `xattr -d com.apple.quarantine argus && ./argus`.
   - **Linux** (`ARGUS-linux-x64.tar.gz`): `./argus` in the unpacked folder.

   A small window (or the terminal) stays open while ARGUS runs, and the page opens in the browser; closing the window stops ARGUS.
2. Download and unpack the hackathon's [GRID data repository](https://github.com/cloud9esports/stl-hackathon-2026-grid-starter) (Code → Download ZIP).
3. Start ARGUS; it opens in the browser. In the data menu (top right), *Add professional matches* finds the unpacked data in the usual places or takes its folder, and reads all 1,697 games in about 15 seconds. Then choose two teams and *Load these teams*.

The data stays on that computer, in a folder of your user account. For the AI features, open *Settings* (⚙) and enter a Claude, OpenAI or Gemini API key; it is kept on that computer as well.

## Run it from the source

You need [Rust](https://rustup.rs) and [Node.js](https://nodejs.org) 22 or newer (on Windows, run the `.sh` file in Git Bash).

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
./build-web.sh
npm ci --prefix server
node server/server.mjs          # open http://127.0.0.1:8765
```

**AI features** (optional): open *Settings*, choose Claude, OpenAI or Gemini and enter its API key. Without one everything else works.

**As one program**: `node server/build-exe.mjs` makes `target/exe/ARGUS.exe` (or `argus` on macOS and Linux). It runs without Rust and Node, with a double click.

**Professional games**: as above, *Add professional matches* in the data menu. The data belongs to GRID, Riot Games and Cloud9 and may only be used under its own licence, for the hackathon and during it; none of it is in this repository.

## Test it

```sh
cargo test --workspace
node --test tests/server/*.test.mjs tests/web/*.test.mjs
node tests/web/public_e2e.mjs       # one of the twelve browser suites in tests/web (Edge or Chrome, headless)
./check-linux.sh                    # the steps of CI on Linux (WSL), before a push
```

Every push to `main` runs lint, the Rust, Node and browser tests and the packed program on Linux, and publishes the site when they pass. `tests/live/run.mjs` runs every AI feature against the real API of a provider, with a hard budget.

How the analyses work, what 1,697 professional games showed and where the limits are: [docs/GUIDE.md](docs/GUIDE.md).

## Licence

[MIT](LICENSE) for the code. ARGUS isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties.
