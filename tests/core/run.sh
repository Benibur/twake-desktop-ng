#!/usr/bin/env bash
# Twake Desktop NG — core (Rust) integration test against the test stack (alice, read-only).
# Builds core/ in release mode in the tdesk-rust:22.04 container, then runs tests/core/in-container.sh
# in the graphical test image tdesk-e2e:22.04 (FUSE + NET_ADMIN for the offline test).
# Usage: tests/core/run.sh [outdir]        (default outdir: /tmp/tdesk-core-test)
# Env:   TOKEN_FILE=<json>  reuse a token (output of `bin/stack token alice`) instead of creating one.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
OUT="${1:-/tmp/tdesk-core-test}"
rm -rf "$OUT"; mkdir -p "$OUT"; chmod 700 "$OUT"   # holds the OAuth token: private

docker image inspect tdesk-rust:22.04 >/dev/null 2>&1 || docker build -t tdesk-rust:22.04 infra/rust
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo build --release

if [ -n "${TOKEN_FILE:-}" ]; then cp "$TOKEN_FILE" "$OUT/token.json"
else bin/stack token alice io.cozy.files > "$OUT/token.json"; fi

docker run --rm --name tdesk-core-test --init \
  --device /dev/fuse --cap-add SYS_ADMIN --cap-add NET_ADMIN --security-opt apparmor=unconfined \
  -v "$PWD/core/target/release/twake-sync:/usr/local/bin/twake-sync:ro" \
  -v "$PWD/tests/core:/tests:ro" -v "$OUT:/out" \
  --entrypoint bash tdesk-e2e:22.04 /tests/in-container.sh
