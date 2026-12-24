#!/usr/bin/env bash
# Twake Desktop NG — deploys the CURRENT WORKING TREE over the app installed in the Windows VM, without an installer
# (no wine for NSIS on the server, and the CI only builds pushed branches; docs/environnement/paquets-windows.md).
# What it replaces in the installed app (%LOCALAPPDATA%\Programs\twake-desktop-ng, from bin/deploy-windows):
#   resources\app.asar           the installed asar with dist/ rebuilt from app/ (its package.json, hence the
#                                version the updater compares, is kept)
#   resources\x2t\               x2t-wasm (offline Office editing; app/vendor/x2t, `pnpm fetch-x2t`)
#   resources\bin\twake-vfs.exe  cross-compiled from core/ (infra/rust-windows, GNU target)
# The Electron binary, the installer's registry entries, the account and the data are kept. The app and the service
# are stopped, the files replaced, then the app is started again in tdesk's interactive session (it restarts the
# service: same path). Usage: tests/windows/deploy-dev.sh [--no-build] [--no-start]
# A later real update (bin/publish windows) replaces all of it.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
BUILD=1 START=1
for a in "$@"; do
  case "$a" in
    --no-build) BUILD=0 ;;
    --no-start) START=0 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done
bin/stream vm check windows || exit $?   # reservations (docs/organisation.md § 3)
KEY="$HOME/.config/tdesk/vm_ed25519"
PS=tests/windows/winps
X2T_VERSION="$(sed -n "s/.*version: '\([^']*\)'.*/\1/p" app/src/office/x2t.ts | head -1)"
X2T="app/vendor/x2t/$X2T_VERSION"
VFS_EXE=core/target/x86_64-pc-windows-gnu/release/twake-vfs.exe
ASAR="$(find node_modules/.pnpm -path '*@electron/asar/bin/asar.js' | head -1)"
WORK="$(mktemp -d /tmp/tdesk-deploy-dev.XXXXXX)"; trap 'rm -rf "$WORK"' EXIT
scp_from() { scp -q -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "tdesk@127.0.0.1:$1" "$2"; }
scp_to() { scp -q -r -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$1" "tdesk@127.0.0.1:$2"; }

bin/vm-windows ssh 'echo ok' >/dev/null 2>&1 || { echo "Windows VM unreachable: bin/vm-windows up" >&2; exit 1; }
REL="$($PS '$e = (Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall | Get-ItemProperty | Where-Object DisplayName -like "Twake Desktop NG*" | Select -First 1); if ($e) { (Split-Path (($e.UninstallString -split [char]34)[1])).Replace($env:USERPROFILE + "\", "").Replace("\", "/") }' | tr -d '\r' | tail -1)"
[ -n "$REL" ] || { echo "Twake Desktop NG is not installed in the VM: bin/deploy-windows first" >&2; exit 1; }
echo "== installed app: ~/$REL"

if [ "$BUILD" = 1 ]; then
  echo "== build: app (dist), twake-vfs.exe (x86_64-pc-windows-gnu)"
  [ -f "$X2T/x2t.wasm" ] || pnpm --filter twake-desktop-ng-app fetch-x2t
  (cd app && pnpm build >/dev/null 2>&1)
  docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core tdesk-rust-windows:1 \
    cargo build --release --target x86_64-pc-windows-gnu -p twake-vfs-windows 2>&1 | tail -1
fi

echo "== app.asar: installed one, dist/ replaced"
scp_from "$REL/resources/app.asar" "$WORK/installed.asar"
node "$ASAR" extract "$WORK/installed.asar" "$WORK/app"
rm -rf "$WORK/app/dist"
mkdir -p "$WORK/app/dist"
# Same selection as electron-builder.config.cjs (`files`).
(cd app/dist && find . -type f ! -name '*.map' ! -path './icons/*' ! -path './main/mock-service.cjs' ! -path './main/service-client.cjs' -print0 \
  | xargs -0 -I{} install -D -m 644 {} "$WORK/app/dist/{}")
node "$ASAR" pack "$WORK/app" "$WORK/app.asar"
echo "   version kept: $(node -p "require('$WORK/app/package.json').version")"

echo "== stop app and service, copy, start"
$PS 'Get-Process twake-desktop-ng, twake-vfs -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2; New-Item -ItemType Directory -Force "$env:TEMP\tdesk-dev" | Out-Null' >/dev/null
scp_to "$WORK/app.asar" "AppData/Local/Temp/tdesk-dev/app.asar"
scp_to "$VFS_EXE" "AppData/Local/Temp/tdesk-dev/twake-vfs.exe"
scp_to "$X2T" "AppData/Local/Temp/tdesk-dev/x2t"
$PS <<EOF
\$r = Join-Path \$env:USERPROFILE "$REL\\resources"
Copy-Item -Force "\$env:TEMP\\tdesk-dev\\app.asar" "\$r\\app.asar"
Copy-Item -Force "\$env:TEMP\\tdesk-dev\\twake-vfs.exe" "\$r\\bin\\twake-vfs.exe"
if (Test-Path "\$r\\x2t") { Remove-Item -Recurse -Force "\$r\\x2t" }
Copy-Item -Recurse -Force "\$env:TEMP\\tdesk-dev\\x2t" "\$r\\x2t"
Remove-Item -Recurse -Force "\$env:TEMP\\tdesk-dev"
Get-ChildItem "\$r", "\$r\\bin", "\$r\\x2t" | Select FullName, Length, LastWriteTime | Format-Table -AutoSize | Out-String -Width 200
EOF
if [ "$START" = 1 ]; then
  tests/windows/unlock-session.sh || echo "warning: the Windows session is not active" >&2
  # Like bin/deploy-windows start_app: the scheduled task's action IS the app (an SSH session has no desktop).
  $PS >/dev/null <<EOF
\$action = New-ScheduledTaskAction -Execute (Join-Path \$env:USERPROFILE "$REL\\twake-desktop-ng.exe") -Argument '--remote-debugging-port=9222'
\$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
\$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -MultipleInstances Parallel
Register-ScheduledTask -TaskName TwakeDesktopNG-UI -Action \$action -Principal \$principal -Settings \$settings -Force | Out-Null
Start-ScheduledTask TwakeDesktopNG-UI
EOF
  echo "== app started (DevTools port 9222 in the VM)"
fi
