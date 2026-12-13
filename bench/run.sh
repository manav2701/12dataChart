#!/usr/bin/env bash
# Build and run the hot-path benchmark in all four languages, one at a
# time so they never share the processor, and emit one JSON object per
# line. Results are only comparable within a single run on one machine.
set -u
N=${1:-2000000}
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"

echo "# hot path, $N ticks, $(date -u +%Y-%m-%dT%H:%M:%SZ)" >&2
# Windows holds a lock on a freshly written binary for a moment -- the
# virus scanner reads it before anything else may -- and exec fails with
# "permission denied". Wait for it rather than lose the row.
rustc -O hotpath.rs -o hotpath_rs.exe 2>/dev/null || rustc -O hotpath.rs -o hotpath_rs
for _ in 1 2 3 4 5 6 7 8 9 10; do
  ./hotpath_rs.exe 0 >/dev/null 2>&1 && break
  sleep 1
done
# `go build` then exec fails under Git Bash on this machine -- the binary
# is written and marked executable and still refuses to run. `go run`
# compiles the same code with the same flags and does run, and the compile
# happens before the timing loop starts, so it does not enter the numbers.
go build -o hotpath_go.exe hotpath.go 2>/dev/null
if ./hotpath_go.exe 0 >/dev/null 2>&1; then GO="./hotpath_go.exe"; else GO="go run hotpath.go"; fi

for cmd in "./hotpath_rs.exe $N" "$GO $N" "node hotpath.mjs $N" "python -I hotpath.py $N"; do
  echo "  running: $cmd" >&2
  $cmd || echo "{\"lang\":\"?\",\"error\":\"$cmd failed\"}"
done
