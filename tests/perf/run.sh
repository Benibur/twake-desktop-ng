#!/usr/bin/env bash
# Twake Desktop NG — load and performance measurements on the `large` instance (100 000 items), Linux client
# (twake-sync + FUSE) in the tdesk-e2e:22.04 container. Method and results: docs/environnement/mesures-performances.md.
# Wraps tests/core/bench_large.py (scenarios a, a2, b, c, d of Ben's thresholds + e: local API latency on the biggest
# folders, Drive window offline listing on the real interception code, FUSE ls -R / find, memory), with 50 ms of
# added round-trip time on the internal Docker network, serialized with the other heavy e2e runs of the server.
# Writes <outdir>/results.json, <outdir>/report.md (French table) and copies results.json to
# tests/core/results-large.json. The (c) scenario makes 500 changes on the instance `large` (it stays usable), and
# tests/perf/big_folders.py adds « /Perf gros dossiers » to it once (about 111 000 items then).
# Usage: tests/perf/run.sh [outdir] [extra bench_large.py options, e.g. --trials 10 --skip-e]
# Prerequisites: the instance `large` (`bin/stack reset large` only if it is missing: 22 min of import),
# images tdesk-rust:22.04 and tdesk-e2e:22.04, `pnpm install` (the app's esbuild bundles the Drive harness).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
OUT="${1:-/tmp/tdesk-perf}"; [ $# -eq 0 ] || shift
TOK="$(mktemp)"; chmod 600 "$TOK"; trap 'rm -f "$TOK"' EXIT
bin/stack token large io.cozy.files > "$TOK" 2>/dev/null || { echo "instance large missing: bin/stack reset large" >&2; exit 1; }
# The generated tree has at most ~50 items per folder: two big folders are added once (10 000 files, 1 000
# sub-folders; about 4 min the first time, a listing afterwards).
python3 -I tests/perf/big_folders.py "$TOK"
flock /tmp/tdesk-e2e.lock python3 -I tests/core/bench_large.py "$OUT" --rtt-ms 50 --internal "$@"
python3 -I tests/perf/report.py "$OUT/results.json" | tee "$OUT/report.md"
