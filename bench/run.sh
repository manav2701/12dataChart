#!/usr/bin/env bash
# Build and run the hot-path benchmark in all four languages, one at a
# time so they never share the processor, and emit one JSON object per
# line. Results are only comparable within a single run on one machine.
set -u
N=${1:-2000000}
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"

echo "# hot path, $N ticks, $(date -u +%Y-%m-%dT%H:%M:%SZ)" >&2
rustc -O hotpath.rs -o hotpath_rs.exe 2>/dev/null || rustc -O hotpath.rs -o hotpath_rs
go build -o hotpath_go.exe hotpath.go

for cmd in "./hotpath_rs.exe $N" "./hotpath_go.exe $N" "node hotpath.mjs $N" "python -I hotpath.py $N"; do
  echo "  running: $cmd" >&2
  $cmd || echo "{\"lang\":\"?\",\"error\":\"$cmd failed\"}"
done
