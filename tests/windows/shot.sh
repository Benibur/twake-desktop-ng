#!/usr/bin/env bash
# Screenshot of the Windows VM desktop (tdesk's interactive session), copied to the server.
# Runs tests/windows/shot.ps1 through a one-shot scheduled task in session 1 (an SSH session has no desktop).
# Usage: tests/windows/shot.sh <out.png> [folder to open in Explorer] [item to select] [menu]
#        ("menu": also opens the item's context menu)
# Requires tests/windows/deploy.sh (copies shot.ps1 into the VM).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"; open="${2:-}"; select="${3:-}"; menu="${4:-}"
KEY="$HOME/.config/tdesk/vm_ed25519"
"$here/../../bin/stream" vm check windows || exit $?   # reservations (docs/organisation.md § 3)
name="shot-$(date +%s%N).png"
# Arguments travel as base64 JSON: no quoting issues with spaces and accents.
args64="$(python3 -c 'import json,sys,base64; print(base64.b64encode(json.dumps({"open": sys.argv[1], "select": sys.argv[2], "menu": sys.argv[3] == "menu"}).encode()).decode())' "$open" "$select" "$menu")"
"$here/winps" >/dev/null <<EOF
\$out = "\$env:TEMP\\$name"
\$runner = "\$env:TEMP\shot-run.ps1"
[IO.File]::WriteAllBytes("\$env:TEMP\shot-args.json", [Convert]::FromBase64String("$args64"))
@'
\$a = Get-Content -Raw -Encoding UTF8 "\$env:TEMP\shot-args.json" | ConvertFrom-Json
& "\$env:LOCALAPPDATA\TwakeDesktop\bin\shot.ps1" -Out \$args[0] -Open \$a.open -Select \$a.select -ContextMenu:\$a.menu
'@ | Set-Content -Encoding UTF8 \$runner
\$action = New-ScheduledTaskAction -Execute "\$env:SystemRoot\System32\conhost.exe" -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File \`"\$runner\`" \`"\$out\`""
\$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName TwakeShot -Action \$action -Principal \$principal -Force | Out-Null
Start-ScheduledTask TwakeShot
\$deadline = (Get-Date).AddSeconds(40)
while (-not (Test-Path \$out) -and (Get-Date) -lt \$deadline) { Start-Sleep -Milliseconds 300 }
if (-not (Test-Path \$out)) { Write-Error "no screenshot" }
EOF
scp -q -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "tdesk@127.0.0.1:AppData/Local/Temp/$name" "$out"
"$here/winps" "Remove-Item \"\$env:TEMP\\$name\"" >/dev/null
echo "$out"
