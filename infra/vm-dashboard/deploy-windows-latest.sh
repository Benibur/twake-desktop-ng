#!/usr/bin/env bash
# Dashboard action "deploy" on the Windows VM: the Windows installer of the latest GREEN CI run on main is downloaded
# and published on the test channel (bin/publish windows --run), then installed over the current app, keeping the
# account (bin/deploy-windows --no-wizard --no-publish). Run from the repository root by infra/vm-dashboard/runner.py.
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="${TDESK_GH_REPO:-Benibur/twake-desktop-ng}"
bin/stream vm check windows || exit $?
run="$(gh run list -R "$REPO" -w CI -b main -s success -L 1 --json databaseId,headSha,createdAt -q '.[0] | "\(.databaseId) \(.headSha[0:9]) \(.createdAt)"')"
[ -n "$run" ] || { echo "no green CI run on main" >&2; exit 1; }
echo "== latest green CI run on main: $run"
out="$(bin/publish windows --run "${run%% *}" --force --notes "Version de test (tableau de bord des VM, CI ${run#* })")"
echo "$out"
v="$(sed -n 's/^downloaded: windows //p' <<<"$out" | head -1)"
[ -n "$v" ] || { echo "version not found in the output of bin/publish" >&2; exit 1; }
echo "== bin/deploy-windows --version $v --no-wizard --no-publish"
exec bin/deploy-windows --version "$v" --no-wizard --no-publish
