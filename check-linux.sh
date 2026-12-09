#!/usr/bin/env sh
# Checks the last commit on Linux before it is pushed: the steps of .github/workflows/ci.yml except the browser suites.
# On Windows run it in Git Bash; it needs WSL with rustup, git, curl and a C compiler. On Linux it runs directly.
# The compiler, Node and the build stay in ~/.cache/argus-linux (about 3 GB; delete it at any time). The first run takes some minutes.
set -e
cd "$(dirname "$0")"
git diff --quiet HEAD || echo "Note: only what is committed is checked; there are other changes in this folder."
mkdir -p target
git bundle create -q target/linux-check.bundle HEAD
if [ "$(uname -s)" = Linux ]; then linux="bash"; else linux="wsl -- bash -l"; fi
failed=0
$linux -s target/linux-check.bundle <<'LINUX' || failed=1
main() {
  set -eo pipefail
  step() { printf '\n== %s\n' "$*"; }
  local bundle home arch name want
  bundle=$(realpath "$1")
  home=${XDG_CACHE_HOME:-$HOME/.cache}/argus-linux
  mkdir -p "$home/src" "$home/tools"
  # Programs of Windows do not count, and neither does a toolchain somebody uses for something else.
  PATH=$home/node/bin:$home/tools/bin:$(tr : '\n' <<<"$PATH" | grep -v '^/mnt/' | paste -sd:)
  export PATH RUSTUP_HOME=$home/rustup RUSTUP_TOOLCHAIN=stable
  unset CARGO_TARGET_DIR

  step "Tools"
  command -v rustup >/dev/null || { echo "rustup is missing in this Linux: https://rustup.rs"; return 1; }
  rustup toolchain install stable --profile minimal -c clippy -t wasm32-unknown-unknown --no-self-update >/dev/null 2>&1 || echo "The newest Rust could not be fetched; using what is here."
  if [ ! -x "$home/node/bin/node" ]; then
    arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
    cd "$home"
    curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | grep "linux-$arch.tar.gz" >node.sum
    name=$(awk '{ print $2 }' node.sum)
    curl -fsSLO "https://nodejs.org/dist/latest-v24.x/$name"
    sha256sum -c --quiet node.sum
    mkdir -p node
    tar -xzf "$name" -C node --strip-components 1
    rm "$name" node.sum
  fi

  cd "$home/src"
  [ -d .git ] || git init -q
  git fetch -q "$bundle" HEAD
  git checkout -qf --detach FETCH_HEAD
  git clean -fdq
  want=$(grep -A1 'name = "wasm-bindgen"' Cargo.lock | sed -n 's/^version = "\(.*\)"/\1/p')
  [ "$(wasm-bindgen --version 2>/dev/null)" = "wasm-bindgen $want" ] || cargo install wasm-bindgen-cli --version "$want" --locked --force --root "$home/tools"
  echo "$(git log -1 --format='%h %s')"
  echo "$(rustc --version), Node $(node --version)"

  step "Workflows"
  # A workflow GitHub cannot read runs nothing at all, and says so only on GitHub.
  python3 -c 'import sys, yaml
for f in sys.argv[1:]:
    jobs = yaml.safe_load(open(f))["jobs"]
    assert all(j.get("steps") for j in jobs.values()), f
    print(f, "ok")' .github/workflows/*.yml
  step "Lint"
  cargo clippy --workspace --all-targets --locked -- -D warnings
  step "Rust tests"
  cargo test --quiet --workspace --locked
  step "Build the web app"
  ./build-web.sh
  step "Server and unit tests"
  npm ci --silent --prefix server
  node --test --test-reporter=dot tests/server/*.test.mjs tests/web/*.test.mjs tests/live/*.test.mjs
  step "The single program"
  node server/build-exe.mjs
  ARGUS_EXE=target/exe/argus node --test --test-reporter=dot tests/server/import.test.mjs
}
main "$@" </dev/null 2>&1
LINUX
rm -f target/linux-check.bundle
[ $failed = 0 ] && printf '\nLinux: all passed. The browser suites run in CI.\n' || printf '\nLinux: FAILED, see above.\n'
exit $failed
