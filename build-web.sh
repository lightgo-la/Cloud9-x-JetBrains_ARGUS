#!/usr/bin/env sh
# Builds the single Wasm binary and its JS glue into web/pkg, then (re)generates samples.
set -e
cd "$(dirname "$0")"
cargo build --target wasm32-unknown-unknown --profile release-wasm -p argus-wasm
wasm-bindgen --target web --no-typescript --out-dir web/pkg target/wasm32-unknown-unknown/release-wasm/argus_wasm.wasm
[ -f web/samples/manifest.json ] || cargo run --release -p argus-cli -- gen web/samples
ls -l web/pkg
