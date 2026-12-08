#!/usr/bin/env sh
# Builds the single Wasm binary of the page and its JS glue into web/pkg, the import of professional games for the local server into
# server/pkg (not part of the page), and the samples if they are missing.
set -e
cd "$(dirname "$0")"
cargo build --target wasm32-unknown-unknown --profile release-wasm -p argus-wasm
wasm-bindgen --target web --no-typescript --out-dir web/pkg target/wasm32-unknown-unknown/release-wasm/argus_wasm.wasm
cargo build --target wasm32-unknown-unknown --release -p argus-import
wasm-bindgen --target no-modules --no-typescript --out-dir server/pkg target/wasm32-unknown-unknown/release/argus_import.wasm
[ -f web/samples/manifest.json ] || cargo run --release -p argus-cli -- gen web/samples
ls -l web/pkg server/pkg
