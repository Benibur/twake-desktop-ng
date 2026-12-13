#!/usr/bin/env bash
# Run the offline OnlyOffice spike in the graphical test container (image tdesk-e2e:22.04, see bin/e2e).
# Usage: scripts/e2e.sh [docx|xlsx|pptx ...]     (results in ${OUT:-/tmp/otl-e2e})
#        scripts/e2e.sh shell
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
OUT="${OUT:-/tmp/otl-e2e}"; mkdir -p "$OUT"
DATA="$(cd ../../infra/datasets/small/tree/Projets/'Lancement 2027' && pwd)"
[ -x node_modules/electron/dist/electron ] || { pnpm install --frozen-lockfile; node node_modules/electron/install.js; }
[ -d vendor/ds/web-apps ] && [ -f vendor/dl/x2t/x2t.wasm ] || { echo "missing vendor assets: run scripts/fetch-assets.sh"; exit 1; }
ARGS=(--rm --init --shm-size 1g --network none --name "otl-e2e-$$" -v "$PWD:/repo" -v "$DATA:/data:ro" -v "$OUT:/out" -e OUT=/out -e DATA=/data -e OTL_DS="${OTL_DS:-}")
if [ "${1:-}" = shell ]; then exec docker run -it "${ARGS[@]}" tdesk-e2e:22.04 bash; fi
trap 'docker rm -f "otl-e2e-$$" >/dev/null 2>&1 || true' EXIT
docker run "${ARGS[@]}" tdesk-e2e:22.04 node scripts/run-e2e.mjs "$@"
