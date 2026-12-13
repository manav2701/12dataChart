#!/usr/bin/env bash
# Dev loop. Native cargo is blocked by Windows Application Control on this
# machine, so the server is built and run inside WSL Ubuntu.
set -e
ROOT=/mnt/c/Users/manav/Desktop/randopm/charts
export CARGO_TARGET_DIR=$HOME/horizon-target

pkill -f "horizon-target/debug/horizon" || true
cd "$ROOT/server" && cargo build
cd "$ROOT/web" && [ -d node_modules ] || npm install
cd "$ROOT/web" && npm run build

cd "$ROOT/server"
STATIC_DIR="$ROOT/web/out" PORT=8080 RUST_LOG=horizon=info SYNTH_HISTORY=120000 \
  "$CARGO_TARGET_DIR/debug/horizon"
