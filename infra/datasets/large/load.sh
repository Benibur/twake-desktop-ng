#!/usr/bin/env bash
# Dataset "large": 100 000 elements (5 000 folders, 95 000 small files) on the dedicated instance
# large.<TDESK_STACK_DOMAIN> only (alice, bob and claire are never touched).
# Called by `bin/stack reset large` after the instance is recreated. Arg 1: repo root.
# The tree is generated on the host if missing (generate.py, deterministic), then imported with
# `cozy-stack files import` from /datasets/large/tree (read-only mount of infra/datasets),
# one import per top-level folder, run in parallel (the importer itself is sequential).
set -euo pipefail
cd "$1"
S="${TDESK_STACK_DOMAIN:-cozy.tdesk.dev.sonadresse.com}"   # exported by bin/stack
D="large.$S"
TREE=infra/datasets/large/tree
PARALLEL="${LARGE_IMPORT_PARALLEL:-6}"
cli() { docker compose -f infra/stack/compose.yml --env-file "$HOME/.config/tdesk/stack.env" exec -T stack cozy-stack "$@"; }
[ -d "$TREE" ] || python3 -I infra/datasets/large/generate.py "$TREE"
export -f cli; export D
t0=$(date +%s)
find "$TREE" -mindepth 1 -maxdepth 1 -type d -printf '%f\0' | sort -z |
  xargs -0 -P "$PARALLEL" -I{} bash -c '
    cli files import --domain "$D" --from "/datasets/large/tree/$1" --to "/$1" > /dev/null &&
      echo "  imported /$1"' _ {}
echo "dataset large loaded on $D in $(( $(date +%s) - t0 )) s"
