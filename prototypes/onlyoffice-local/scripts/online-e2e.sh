#!/usr/bin/env bash
# Online <-> local switch e2e against the REAL online OnlyOffice of the test stack (instance claire only).
# Runs the Electron app (app/switch.cjs) + Playwright in tdesk-e2e:22.04 with NET_ADMIN (the test cuts the container's
# network with `ip link set eth0 down`), and the platform-side helper on the host (scripts/online-helper.mjs).
# Usage: scripts/online-e2e.sh [nodiv div court xlsx pptx observe]   (default: all but observe)
#        env OUT (default /tmp/otl-online, mode 700), OFFLINE_S (75), GRACE_MS (8000)
# Token: OAuth client of claire (bin/stack token claire io.cozy.files), kept in ~/.config/tdesk/otl (mode 700).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
umask 077
OUT="${OUT:-/tmp/otl-online}"; rm -rf "$OUT"; mkdir -p "$OUT/rpc"; chmod 700 "$OUT"
DATA="$(cd ../../infra/datasets/small/tree/Projets/'Lancement 2027' && pwd)"
TOKDIR="$HOME/.config/tdesk/otl"; mkdir -p "$TOKDIR"; chmod 700 "$TOKDIR"
tok() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$TOKDIR/token.json" "$1"; }
if [ ! -s "$TOKDIR/token.json" ] || [ "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(tok access_token)" "$(tok instance)/files/io.cozy.files.root-dir")" != 200 ]; then
  ../../bin/stack token claire io.cozy.files > "$TOKDIR/token.json.tmp" && mv "$TOKDIR/token.json.tmp" "$TOKDIR/token.json"
fi
[ -x node_modules/electron/dist/electron ] || { pnpm install --frozen-lockfile; node node_modules/electron/install.js; }
[ -d vendor/ds/web-apps ] && [ -f vendor/dl/x2t/x2t.wasm ] || { echo "missing vendor assets: run scripts/fetch-assets.sh"; exit 1; }
NAME="otl-online-$$"
node scripts/online-helper.mjs "$OUT" "$TOKDIR/token.json" > "$OUT/helper.log" 2>&1 &
HELPER=$!
trap 'touch "$OUT/rpc/stop"; docker rm -f "$NAME" >/dev/null 2>&1 || true; wait $HELPER 2>/dev/null || true' EXIT
docker run --rm --init --shm-size 1g --cap-add NET_ADMIN --name "$NAME" \
  -v "$PWD:/repo" -v "$DATA:/data:ro" -v "$OUT:/out" -v "$TOKDIR:/secrets:ro" \
  -e OUT=/out -e DATA=/data -e HOST_DATA="$DATA" -e HOST_OUT="$OUT" \
  -e OFFLINE_S="${OFFLINE_S:-75}" -e GRACE_MS="${GRACE_MS:-8000}" -e OTL_DS="${OTL_DS:-}" \
  tdesk-e2e:22.04 node scripts/run-online-e2e.mjs "$@"
