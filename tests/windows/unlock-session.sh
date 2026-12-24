#!/usr/bin/env bash
# Windows VM: makes sure tdesk's interactive session is attached to the VM console and unlocked, as the UI tests
# need (Explorer, scheduled tasks "Interactive", screenshots). An RDP connection that was closed leaves the session
# disconnected, and locked once re-attached: the tests then fail ("accès refusé"). Fix without a password: a
# one-shot SYSTEM scheduled task runs `tscon <id> /dest:console` (docs/acces-et-outils.md).
# Usage: tests/windows/unlock-session.sh [--status]
#   prints one line: "active <id>" | "disconnected <id>" | "locked <id>" | "none"; without --status, re-attaches the
#   session when it is not active, then prints the new state. Exit 0 when the session ends up active.
# Called by bin/deploy-windows, tests/windows/deploy-dev.sh, tests/windows/run_tests.py before UI steps, and by
# `bin/vm-windows unlock` (dashboard button).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
STATE='
$l = (query session 2>$null | Select-String "\stdesk\s" | Select-Object -First 1)
if (-not $l) { "none"; exit 0 }
$m = [regex]::Match($l.Line, "^.(\S*)\s+tdesk\s+(\d+)")
$name = $m.Groups[1].Value; $id = [int]$m.Groups[2].Value
$locked = [bool](Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq $id)
if ($name -ne "console") { "disconnected $id" } elseif ($locked) { "locked $id" } else { "active $id" }
'
state() { "$here/winps" "$STATE" | tr -d '\r' | tail -1; }

s="$(state)"
if [ "${1:-}" = --status ] || [[ "$s" == active* ]] || [ "$s" = none ]; then
  echo "$s"; [[ "$s" == active* ]]; exit
fi
id="${s#* }"
echo "session $s: re-attaching it to the console (tscon $id, SYSTEM task)" >&2
"$here/winps" "schtasks /create /tn TdeskTscon /ru SYSTEM /sc once /st 23:59 /tr 'tscon $id /dest:console' /f | Out-Null; schtasks /run /tn TdeskTscon | Out-Null; Start-Sleep 5; schtasks /delete /tn TdeskTscon /f | Out-Null" >/dev/null
s="$(state)"; echo "$s"
[[ "$s" == active* ]]
