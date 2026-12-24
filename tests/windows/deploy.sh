#!/usr/bin/env bash
# Builds twake-vfs.exe (cross-compiled, GNU target) and installs it in the Windows VM for user tdesk:
#   C:\Users\tdesk\AppData\Local\TwakeDesktop\        data dir (ACL: tdesk + SYSTEM only): token.json, twake.db, vfs.db…
#   C:\Users\tdesk\AppData\Local\TwakeDesktop\bin\    twake-vfs.exe + test scripts
#   scheduled task "TwakeVfs": `twake-vfs run` in tdesk's interactive session (unelevated, no console window)
# Usage: tests/windows/deploy.sh [--no-build] [--token <token.json>]   (default token: ~/.config/tdesk/win-token.json,
#        created with `bin/stack token win`)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; repo="$(cd "$here/../.." && pwd)"
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
build=1; token="$HOME/.config/tdesk/win-token.json"
while [ $# -gt 0 ]; do
  case "$1" in --no-build) build=0 ;; --token) token="$2"; shift ;; *) echo "unknown arg $1" >&2; exit 2 ;; esac
  shift
done
"$repo/bin/stream" vm check windows || exit $?   # reservations (docs/organisation.md § 3)
KEY="$HOME/.config/tdesk/vm_ed25519"
SCP=(scp -q -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null)
exe="$repo/core/target/x86_64-pc-windows-gnu/release/twake-vfs.exe"
if [ "$build" = 1 ]; then
  docker image inspect tdesk-rust-windows:1 >/dev/null 2>&1 || docker build -q -t tdesk-rust-windows:1 "$repo/infra/rust-windows"
  docker run --rm -v "$repo:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core tdesk-rust-windows:1 \
    cargo build --release --target x86_64-pc-windows-gnu -p twake-vfs-windows
fi
# Stop a running provider (the exe is locked while it runs), prepare the data dir with a restricted ACL.
"$here/winps" <<'EOF'
$d = "$env:LOCALAPPDATA\TwakeDesktop"
Stop-ScheduledTask -TaskName TwakeVfs -ErrorAction SilentlyContinue
Get-Process twake-vfs -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500
New-Item -ItemType Directory -Force "$d\bin" | Out-Null
icacls $d /inheritance:r /grant:r "tdesk:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null
EOF
"${SCP[@]}" "$exe" "$here"/*.ps1 tdesk@127.0.0.1:"AppData/Local/TwakeDesktop/bin/"
"${SCP[@]}" "$token" tdesk@127.0.0.1:"AppData/Local/TwakeDesktop/token.json"
"$here/winps" <<'EOF'
$d = "$env:LOCALAPPDATA\TwakeDesktop"
$exe = "$d\bin\twake-vfs.exe"
# conhost --headless: console program without a window in the interactive session.
$args = "--headless `"$exe`" --log-file `"$d\twake-vfs.log`" run"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument $args -WorkingDirectory $d
$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName TwakeVfs -Action $action -Principal $principal -Settings $settings -Force | Out-Null
& $exe --version
EOF
echo "installed; start with: tests/windows/winps 'Start-ScheduledTask TwakeVfs'"
