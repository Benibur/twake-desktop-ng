#!/usr/bin/env bash
# A TEST twake-vfs service in the Windows VM, next to the installed product (which keeps its own service, account
# and "Twake Drive" folder): its own data folder, sync root and account (instance winedge, stream windows).
#   data  C:\Users\tdesk\AppData\Local\TwakeTest\      (ACL tdesk + SYSTEM): token.json, twake.db, vfs.db, log
#   root  C:\Users\tdesk\Twake Test\
#   task  "TwakeVfsTest": `twake-vfs --data-dir … --root … run` in tdesk's interactive session (no window)
# Usage: tests/windows/svc.sh deploy [--no-build] [--account FILE]   build, copy, (re)create the task (not started)
#        tests/windows/svc.sh start | stop | status | log [N]
#        tests/windows/svc.sh rpc <method> [json]                     JSON-RPC of the test service
#        tests/windows/svc.sh wipe                                    stop, unregister its sync root, delete data + root
# Account file (default /tmp/tdesk-test-$USER/winedge/account-winedge.json): `bin/stack account winedge io.cozy.files
# io.cozy.settings:GET io.cozy.apps:GET io.cozy.sharings:GET`.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; repo="$(cd "$here/../.." && pwd)"
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
KEY="$HOME/.config/tdesk/vm_ed25519"
SCP=(scp -q -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null)
PRE='$d = "$env:LOCALAPPDATA\TwakeTest"; $root = "$env:USERPROFILE\Twake Test"; $exe = "$d\bin\twake-vfs.exe"
function V { & $exe --data-dir $d --root $root --token-file "$d\token.json" @args }'
ps() { printf '%s\n%s\n' "$PRE" "$1" | "$here/winps"; }

cmd="${1:-help}"; shift || true
case "$cmd" in
  deploy)
    build=1; account="/tmp/tdesk-test-$(id -un)/winedge/account-winedge.json"
    while [ $# -gt 0 ]; do
      case "$1" in --no-build) build=0 ;; --account) account="$2"; shift ;; *) echo "unknown arg $1" >&2; exit 2 ;; esac
      shift
    done
    exe="$repo/core/target/x86_64-pc-windows-gnu/release/twake-vfs.exe"
    if [ "$build" = 1 ]; then
      docker run --rm -v "$repo:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core tdesk-rust-windows:1 \
        cargo build --release --target x86_64-pc-windows-gnu -p twake-vfs-windows
    fi
    ps '
Stop-ScheduledTask -TaskName TwakeVfsTest -ErrorAction SilentlyContinue
Get-Process twake-vfs -ErrorAction SilentlyContinue | ? { $_.Path -eq $exe } | Stop-Process -Force
Start-Sleep -Milliseconds 500
New-Item -ItemType Directory -Force "$d\bin" | Out-Null
icacls $d /inheritance:r /grant:r "tdesk:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null'
    "${SCP[@]}" "$exe" tdesk@127.0.0.1:"AppData/Local/TwakeTest/bin/"
    if [ -f "$account" ]; then
      ps 'if (Test-Path "$d\token.json") { "account kept (token.json present)" } else { "NEW" }' | grep -q NEW \
        && "${SCP[@]}" "$account" tdesk@127.0.0.1:"AppData/Local/TwakeTest/token.json" && echo "account copied"
    fi
    ps '
$args = "--headless `"$exe`" --data-dir `"$d`" --root `"$root`" --token-file `"$d\token.json`" --log-file `"$d\twake-vfs.log`" run"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument $args -WorkingDirectory $d
$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName TwakeVfsTest -Action $action -Principal $principal -Settings $settings -Force | Out-Null
& $exe --version'
    ;;
  start) ps 'Start-ScheduledTask TwakeVfsTest; Start-Sleep 2; (Get-ScheduledTask TwakeVfsTest).State' ;;
  stop)
    ps 'Stop-ScheduledTask -TaskName TwakeVfsTest -ErrorAction SilentlyContinue
Get-Process twake-vfs -ErrorAction SilentlyContinue | ? { $_.Path -eq $exe } | Stop-Process -Force; "stopped"' ;;
  status) ps 'V status' ;;
  log) ps "Get-Content -Tail ${1:-40} \"\$d\\twake-vfs.log\"" ;;
  rpc)
    m="${1:?method}"; p="${2:-{\}}"
    p64="$(printf '%s' "$p" | base64 -w0)"
    ps "\$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$p64')); \$p | & \$exe --data-dir \$d --root \$root --token-file \"\$d\\token.json\" rpc $m -" ;;
  wipe)
    ps '
Stop-ScheduledTask -TaskName TwakeVfsTest -ErrorAction SilentlyContinue
Get-Process twake-vfs -ErrorAction SilentlyContinue | ? { $_.Path -eq $exe } | Stop-Process -Force
Start-Sleep 1
if (Test-Path $exe) { V unregister 2>&1 | Out-String }
if (Test-Path $root) { cmd /c "attrib -R /S /D `"$root\*`"" | Out-Null; Remove-Item -Recurse -Force $root }
Get-ChildItem $d -Exclude bin,token.json -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
"wiped (account and exe kept)"' ;;
  *) sed -n '2,/^set -e/p' "$0" | grep '^#' ;;
esac
