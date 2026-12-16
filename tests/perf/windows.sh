#!/usr/bin/env bash
# Twake Desktop NG — the core load measurements of tests/perf/run.sh, on WINDOWS (twake-vfs, Cloud Files), in the
# Windows 11 VM against the instance `large` (≈ 115 000 items). Method and results: docs/environnement/mesures-performances.md.
# The installed product (app + service of the account winui) is stopped during the run, then started again: one
# twake-vfs per session (named mutex). The measured service is the INSTALLED twake-vfs.exe, run like the lot 4
# prototype: its own data dir (%LOCALAPPDATA%\TwakeDesktop-perf, token.json of `large`, user-only ACL), its own sync
# root (C:\Users\tdesk\Twake Large, registered for `large`), started in the interactive session (scheduled task,
# conhost --headless, as the Run key does). Everything is removed at the end (sync root unregistered, folders deleted).
# Measures: (a) first sync until "up to date" (tree + every placeholder created on disk), memory, DB size;
# (b) restart without change; local API latency (tree.list of the root, of a 10 000-file folder, of a 1 000-folder
# folder; item.info) over ONE pipe connection (like the app); Explorer-like walk (Get-ChildItem -Recurse, cold
# and warm) and listing of the 10 000-file folder.
# Usage: tests/perf/windows.sh [outdir]       (default /tmp/tdesk-perf-windows; results.json there)
# Prerequisites: VM up (bin/vm-windows up), app installed (bin/deploy-windows), `tests/perf/run.sh` run once (it
# adds « /Perf gros dossiers » to `large`). No network latency is added (the VM reaches the stack through its NAT).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
OUT="${1:-/tmp/tdesk-perf-windows}"; mkdir -p "$OUT"; chmod 700 "$OUT"
PS=tests/windows/winps
KEY="$HOME/.config/tdesk/vm_ed25519"
TOK="$OUT/token.json"; (umask 077; bin/stack token large > "$TOK")
log() { echo "$(date +%H:%M:%S) $*"; }
scp_to() { scp -q -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$1" "tdesk@127.0.0.1:$2"; }

PRE='$exe = Join-Path $env:LOCALAPPDATA "Programs\twake-desktop-ng\resources\bin\twake-vfs.exe"
$data = Join-Path $env:LOCALAPPDATA "TwakeDesktop-perf"; $root = Join-Path $env:USERPROFILE "Twake Large"
$st = Join-Path $data "status.json"'
# Status of the measured service: state and timings, from status.json (written at each cycle).
status() { $PS "$PRE"'; if (Test-Path $st) { Get-Content -Raw $st } else { "{}" }' | tr -d '\r'; }
state() { status | python3 -I -c 'import json,sys; d=json.loads(sys.stdin.read() or "{}"); print(d.get("state",""), d.get("pending_ops",""))' 2>/dev/null || true; }
start_perf() {
  $PS "$PRE"'
$a = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument ("--headless `"$exe`" --root `"$root`" --data-dir `"$data`" --token-file `"$data\token.json`" --log-file `"$data\twake-vfs.log`" run")
$p = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName TwakeVfsPerf -Action $a -Principal $p -Settings $s -Force | Out-Null
Start-ScheduledTask TwakeVfsPerf' >/dev/null
}
stop_perf() { $PS 'Get-Process twake-vfs -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2' >/dev/null; }
wait_up() { # seconds until "up_to_date" with an empty queue (max $1 s)
  local t0; t0=$(date +%s.%N)
  for _ in $(seq 1 "$1"); do
    [ "$(state)" = "up_to_date 0" ] && { python3 -I -c "import time; print(round(time.time() - $t0, 1))"; return 0; }
    sleep 1
  done
  echo timeout; return 1
}
mem() { $PS 'Get-Process twake-vfs | Select -First 1 | ForEach-Object { "{0} {1}" -f [int]($_.WorkingSet64/1MB), [int]($_.PeakWorkingSet64/1MB) }' | tr -d '\r' | tail -1; }

log "stop the installed product (app + service of winui)"
$PS 'Get-Process twake-desktop-ng, twake-vfs -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2' >/dev/null
trap 'log "cleanup + product restarted"; stop_perf; $PS "$PRE"'"'"'; foreach ($r in (& $exe roots | ConvertFrom-Json)) { if ($r.path -eq $root) { & $exe unregister --id $r.id | Out-Null } }; Unregister-ScheduledTask TwakeVfsPerf -Confirm:$false -ErrorAction SilentlyContinue; cmd /c rd /s /q "`"$root`"" 2>$null; cmd /c rd /s /q "`"$data`"" 2>$null'"'"' >/dev/null 2>&1; $PS "Start-ScheduledTask TwakeDesktopNG-UI" >/dev/null 2>&1 || true' EXIT

log "fresh data dir (token of large, user-only ACL) and sync root folder"
$PS "$PRE"'
foreach ($p in @($data, $root)) { if (Test-Path $p) { cmd /c rd /s /q "`"$p`"" } }
New-Item -ItemType Directory -Force $data | Out-Null
icacls $data /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null' >/dev/null
scp_to "$TOK" "AppData/Local/TwakeDesktop-perf/token.json"
rm -f "$TOK"

log "(a) first sync of large (tree + placeholders)"
t0=$(date +%s)
start_perf
A="$(wait_up 3600)"
log "    up to date after $A s"
MEM_A="$(mem)"
DB_A="$($PS "$PRE"'; [int]((Get-Item "$data\twake.db").Length/1MB)' | tr -d '\r' | tail -1)"
ITEMS="$($PS "$PRE"'; (Get-ChildItem -Recurse -Force $root | Measure-Object).Count' | tr -d '\r' | tail -1)"
LOGA="$($PS "$PRE"'; Select-String -Path "$data\twake-vfs.log" -Pattern "initial sync done|sync root connected|placeholders" | Select -First 6 | % Line' | tr -d '\r')"

log "API latency over one pipe connection (cold = first call after the sync)"
cat > "$OUT/lat.ps1" <<'EOF'
$data = Join-Path $env:LOCALAPPDATA "TwakeDesktop-perf"
$name = (Get-Content -Raw "$data\twake-sync.pipe").Trim() -replace '^\\\\\.\\pipe\\', ''
$c = New-Object IO.Pipes.NamedPipeClientStream(".", $name, [IO.Pipes.PipeDirection]::InOut); $c.Connect(5000)
$w = New-Object IO.StreamWriter($c, (New-Object Text.UTF8Encoding $false)); $w.AutoFlush = $true
$r = New-Object IO.StreamReader($c, [Text.Encoding]::UTF8)
function call($m, $p) { $w.WriteLine('{"jsonrpc":"2.0","id":1,"method":"' + $m + '","params":' + $p + '}'); $r.ReadLine() }
function bench($label, $m, $p, $n) {
  $sw = [Diagnostics.Stopwatch]::StartNew(); $first = call $m $p; $cold = $sw.Elapsed.TotalMilliseconds
  $t = @(); for ($i = 0; $i -lt $n; $i++) { $sw.Restart(); [void](call $m $p); $t += $sw.Elapsed.TotalMilliseconds }
  $t = $t | Sort-Object
  $count = if ($first -match '"result":\[') { ([regex]::Matches($first, '"id":"')).Count } else { 1 }
  $inv = [Globalization.CultureInfo]::InvariantCulture
  [string]::Format($inv, '{0}|{1:F1}|{2:F1}|{3:F1}|{4}|{5}', $label, $cold, $t[[Math]::Floor($n/2)], $t[[Math]::Min($n-1, [Math]::Floor($n*0.95))], $count, $first.Length)
}
bench "tree.list racine (dossiers)" "tree.list" '{"path":"/"}' 20
bench "tree.list racine (avec fichiers)" "tree.list" '{"path":"/","files":true}' 20
bench "tree.list 10 000 fichiers" "tree.list" '{"path":"/Perf gros dossiers/10000 fichiers","files":true}' 10
bench "tree.list 10 000 fichiers (dossiers seulement)" "tree.list" '{"path":"/Perf gros dossiers/10000 fichiers"}' 20
bench "tree.list 1 000 dossiers" "tree.list" '{"path":"/Perf gros dossiers/1000 dossiers","files":true}' 20
bench "item.info" "item.info" '{"path":"/Perf gros dossiers/10000 fichiers/Scan 05000.txt"}' 50
bench "status" "status" '{}' 50
$c.Dispose()
EOF
LAT="$($PS < "$OUT/lat.ps1" | tr -d '\r' | grep '|' || true)"

log "Explorer-like walk of the sync root (placeholders only, nothing downloaded)"
WALK="$($PS "$PRE"'
$a = Measure-Command { $n = (Get-ChildItem -Recurse -Force $root | Measure-Object).Count }
$b = Measure-Command { [void](Get-ChildItem -Recurse -Force $root | Measure-Object) }
$c = Measure-Command { [void](Get-ChildItem -Force (Join-Path $root "Perf gros dossiers\10000 fichiers")) }
$d = Measure-Command { [void]([IO.Directory]::EnumerateFileSystemEntries($root, "*", [IO.SearchOption]::AllDirectories) | Measure-Object) }
[string]::Format([Globalization.CultureInfo]::InvariantCulture, "{0}|{1:F1}|{2:F1}|{3:F2}|{4:F1}", $n, $a.TotalSeconds, $b.TotalSeconds, $c.TotalSeconds, $d.TotalSeconds)' | tr -d '\r' | tail -1)"
MEM_W="$(mem)"

log "(b) restart without change"
stop_perf
start_perf
B="$(wait_up 600)"
MEM_B="$(mem)"
log "    up to date after $B s"

python3 -I - "$OUT/results.json" "$A" "$B" "$MEM_A" "$MEM_W" "$MEM_B" "$DB_A" "$ITEMS" "$WALK" "$LAT" "$LOGA" <<'EOF'
import json, sys, time
out, a, b, mem_a, mem_w, mem_b, db, items, walk, lat, loga = sys.argv[1:]
m = lambda s: dict(zip(["working_set_mb", "peak_working_set_mb"], map(int, s.split()))) if s.strip() else {}
w = walk.split("|")
r = {"date": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "instance": "large", "client": "twake-vfs (installed app), Windows 11 VM (4 vCPU, KVM), no added latency",
     "a_first_sync_s": a, "b_restart_s": b, "memory_after_a": m(mem_a), "memory_after_walks": m(mem_w), "memory_after_b": m(mem_b),
     "db_mb": db, "entries_on_disk": items,
     "walk": {"entries": w[0], "get_childitem_recurse_cold_s": w[1], "get_childitem_recurse_warm_s": w[2], "list_10000_files_s": w[3], "enumerate_dotnet_s": w[4]} if len(w) == 5 else walk,
     "api_ms": [dict(zip(["call", "cold_ms", "p50_ms", "p95_ms", "entries", "bytes"], l.split("|"))) for l in lat.splitlines() if "|" in l],
     "service_log": loga.splitlines()}
json.dump(r, open(out, "w"), indent=1, ensure_ascii=False)
print(json.dumps(r, indent=1, ensure_ascii=False))
EOF
