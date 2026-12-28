#!/usr/bin/env bash
# Twake Desktop NG — core (Rust) integration test against the test stack (alice, read-only).
# Builds core/ in release mode in the tdesk-rust:22.04 container, then runs tests/core/in-container.sh
# in the graphical test image tdesk-e2e:22.04 (FUSE + NET_ADMIN for the offline test).
# Then (unless READ_ONLY=1) tests/core/write-in-container.sh against claire: create, modify, conflict,
# offline queue, in a temporary top-level folder destroyed at the end; then tests/core/tree-in-container.sh
# against claire: mkdir, rename/move, rename-over (atomic save), unlink/rmdir to the trash, offline replay.
# Usage: tests/core/run.sh [outdir]        (default outdir: /tmp/tdesk-core-test)
# Env:   TOKEN_FILE=<json>         reuse an alice token (output of `bin/stack token alice`)
#        TOKEN_FILE_CLAIRE=<json>  same for claire
#        READ_ONLY=1               skip the write tests
#        SKIP_READ=1               skip the read tests (alice)
#        SKIP_WRITE=1              skip write-in-container.sh (still runs the tree tests unless READ_ONLY=1)
#        SKIP_TREE=1 / SKIP_LOT5=1 skip the tree tests / the lot 5 tests (conflicts, cache + API)
#        ONLY=<name>               run only tests/core/<name>-in-container.sh (against claire)
#        ONLY=keyring              account in the Secret Service + token refresh (instance ui, bin/stack account);
#                                  two accounts side by side (ui + perso, ADR 034) when perso exists
#        ONLY=drives|inval|names|recovery|bigfile|nm  (2026-12-15 gaps; claire, or bob/alice of the
#                                  "sharing" dataset); ONLY=revoke is destructive (bin/stack reset sharing after)
#        ONLY=editlock             office editor <-> service (item.info, edit.begin/end, cache.keep_fresh), claire
#        ONLY=edge                 sync edge cases (tests/core/edge.py, scenarios EDGE-*, docs/tests/catalogue.md),
#                                  dedicated empty instance "edge" (bin/stack reset edge); EDGE_ONLY=<id prefixes>,
#                                  EDGE_KEEP=1 keeps the run folder on the server; EDGE-SD-*: shared drives owned
#                                  by instance "edge2", created and removed by tests/core/edge_drives.py;
#                                  EDGE_INSTANCE=robust runs it against robust / robust2 (another stream's instances)
#        ONLY=fuzz                 model-based random tests (tests/core/fuzz.py, catalogue § 2 bis), dedicated empty
#                                  instance "robust" (bin/stack reset robust; FUZZ_INSTANCE to change); FUZZ_PROFILE=
#                                  short|long, FUZZ_SEED, FUZZ_BUDGET, FUZZ_REPLAY=<host path of a case.json> ...
#        SIZE_MB=<n>              size of the bigfile test (default 2048; use a disk-backed outdir, not tmpfs)
#        TRIALS=<n>                trials of the inval measurement (default 10)
# Lot 5: conflicts-in-container.sh (planner rules, pending folder, rm -r, resolution via the API),
#        cache-in-container.sh (pinning, LRU eviction, xattr states, JSON-RPC API, pause, offline event).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
OUT="${1:-/tmp/tdesk-core-test}"
rm -rf "$OUT"; mkdir -p "$OUT"; chmod 700 "$OUT"   # holds the OAuth token: private

docker image inspect tdesk-rust:22.04 >/dev/null 2>&1 || docker build -t tdesk-rust:22.04 infra/rust
[ "${SKIP_BUILD:-0}" = 1 ] || docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo build --release

if [ -n "${TOKEN_FILE:-}" ]; then cp "$TOKEN_FILE" "$OUT/token.json"
else bin/stack token alice io.cozy.files > "$OUT/token.json"; fi

run() {
  docker run --rm --name "${CORE_TEST_NAME:-tdesk-core-test}" --init \
    --device /dev/fuse --cap-add SYS_ADMIN --cap-add NET_ADMIN --security-opt apparmor=unconfined \
    -e SIZE_MB -e TRIALS -e EDGE_ONLY -e EDGE_KEEP -e EDGE_INSTANCE -e EDGE_SOAK_S \
    -e FUZZ_PROFILE -e FUZZ_SEED -e FUZZ_BUDGET -e FUZZ_CASES -e FUZZ_ROUNDS -e FUZZ_ACTIONS -e FUZZ_CHAOS \
    -e FUZZ_REPLAY -e FUZZ_SHRINK -e FUZZ_SHRINK_BUDGET -e FUZZ_CONFIRM -e FUZZ_KEEP -e FUZZ_SETTLE -e FUZZ_VERBOSE \
    -v "$PWD/core/target/release/twake-sync:/usr/local/bin/twake-sync:ro" \
    -v "$PWD/tests/core:/tests:ro" -v "$OUT:/out" \
    --entrypoint bash tdesk-e2e:22.04 "$@"
}
rc=0
sharing_ready() { python3 -I tests/core/srvapi.py "$OUT/token.json" exists "/Drive Équipe" 2>/dev/null; }
if [ "${ONLY:-}" = keyring ]; then   # token handoff through the Secret Service (instance ui)
  bin/stack account ui > "$OUT/account-ui.json"
  # Second account in the same keyring (ADR 034), instance perso of `bin/stack reset multi`; skipped when missing.
  rm -f "$OUT/account-perso.json"
  ( umask 077; bin/stack account perso > "$OUT/account-perso.json" 2>/dev/null ) || rm -f "$OUT/account-perso.json"
  docker run --rm --name "${CORE_TEST_NAME:-tdesk-core-test}" --init --device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
    -v "$PWD/core/target/release/twake-sync:/usr/local/bin/twake-sync:ro" -v "$PWD/tests/core:/tests:ro" -v "$OUT:/out" \
    tdesk-e2e:22.04 /tests/keyring-in-container.sh   # default entrypoint: D-Bus session + unlocked keyring
  exit $?
fi
if [ "${ONLY:-}" = fuzz ]; then   # two service accounts (two computers) + the helper's client (server actor)
  FI="${FUZZ_INSTANCE:-robust}"
  bin/stack account "$FI" > "$OUT/token-fuzz-a.json" || { echo "instance $FI missing: run 'bin/stack reset $FI'" >&2; exit 2; }
  bin/stack account "$FI" > "$OUT/token-fuzz-b.json"
  bin/stack token "$FI" io.cozy.files > "$OUT/token-fuzz-api.json"
  if [ -n "${FUZZ_REPLAY:-}" ]; then cp "$FUZZ_REPLAY" "$OUT/replay.json"; export FUZZ_REPLAY=/out/replay.json; fi
  run -c 'exec python3 -I /tests/fuzz.py'; exit $?
fi
if [ "${ONLY:-}" = edge ]; then   # own instance: two accounts for the service (one gets revoked), one for the helper
  EI="${EDGE_INSTANCE:-edge}"; export EDGE_INSTANCE="$EI"
  bin/stack account "$EI" > "$OUT/token-edge.json" || { echo "instance $EI missing: run 'bin/stack reset $EI'" >&2; exit 2; }
  bin/stack account "$EI" > "$OUT/token-edge2.json"
  # Allowed to watch io.cozy.sharings in realtime (P6 b, EDGE-SD-09).
  bin/stack account "$EI" io.cozy.files io.cozy.settings:GET io.cozy.apps:GET io.cozy.sharings:GET > "$OUT/token-edge-full.json"
  bin/stack token "$EI" io.cozy.files > "$OUT/token-edge-api.json"
  # Shared drives owned by edge2, shared with edge (EDGE-SD-*): fresh for each run, removed after.
  if [ "${EDGE_NO_DRIVES:-0}" != 1 ] && bin/stack token "${EI}2" io.cozy.files > "$OUT/token-edge-owner.json" 2>/dev/null \
    && python3 -I tests/core/edge_drives.py setup "$OUT"; then :
  else echo "SKIP  EDGE-SD-* drives: instance ${EI}2 missing, setup failed or EDGE_NO_DRIVES=1 (bin/stack reset $EI)"; rm -f "$OUT/edge-drives.json"; fi
  rc=0; run /tests/edge-in-container.sh || rc=$?
  [ ! -f "$OUT/edge-drives.json" ] || python3 -I tests/core/edge_drives.py cleanup "$OUT" || true
  exit $rc
fi
if [ -n "${ONLY:-}" ]; then   # ONLY=conflicts -> tests/core/conflicts-in-container.sh (claire token)
  if [ -n "${TOKEN_FILE_CLAIRE:-}" ]; then cp "$TOKEN_FILE_CLAIRE" "$OUT/token-claire.json"
  else bin/stack token claire io.cozy.files > "$OUT/token-claire.json"; fi
  case "$ONLY" in sharing|drives|revoke) bin/stack token bob io.cozy.files > "$OUT/token-bob.json";; esac
  run "/tests/$ONLY-in-container.sh"; exit $?
fi
[ "${SKIP_READ:-0}" = 1 ] || run /tests/in-container.sh || rc=$?
if [ "${READ_ONLY:-0}" != 1 ]; then
  if [ -n "${TOKEN_FILE_CLAIRE:-}" ]; then cp "$TOKEN_FILE_CLAIRE" "$OUT/token-claire.json"
  else bin/stack token claire io.cozy.files > "$OUT/token-claire.json"; fi
  [ "${SKIP_WRITE:-0}" = 1 ] || run /tests/write-in-container.sh || rc=$((rc + $?))
  [ "${SKIP_TREE:-0}" = 1 ] || run /tests/tree-in-container.sh || rc=$((rc + $?))
  # Lot 5
  [ "${SKIP_LOT5:-0}" = 1 ] || run /tests/conflicts-in-container.sh || rc=$((rc + $?))
  [ "${SKIP_LOT5:-0}" = 1 ] || run /tests/cache-in-container.sh || rc=$((rc + $?))
  # Sharing (dataset "sharing": bin/stack reset sharing); skipped if the dataset is absent.
  if [ "${SKIP_LOT5:-0}" != 1 ] && sharing_ready; then
    bin/stack token bob io.cozy.files > "$OUT/token-bob.json"
    run /tests/sharing-in-container.sh || rc=$((rc + $?))
  elif [ "${SKIP_LOT5:-0}" != 1 ]; then echo "SKIP  sharing tests: run 'bin/stack reset sharing' first"; fi
fi
exit $rc
