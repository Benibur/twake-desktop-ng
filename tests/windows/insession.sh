#!/usr/bin/env bash
# Runs a local PowerShell script inside tdesk's interactive session of the Windows VM (session 1,
# where Explorer and GUI applications live; an SSH session cannot drive them), through a one-shot
# scheduled task, and prints what the script wrote. Usage: tests/windows/insession.sh script.ps1 [timeout_s]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$1"; timeout="${2:-120}"
KEY="$HOME/.config/tdesk/vm_ed25519"
"$here/../../bin/stream" vm check windows || exit $?   # reservations (docs/organisation.md § 3)
id="sess-$(date +%s%N)"
scp -q -i "$KEY" -P 8236 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$script" "tdesk@127.0.0.1:AppData/Local/Temp/$id.ps1"
"$here/winps" <<EOF
\$s = "\$env:TEMP\\$id.ps1"; \$o = "\$env:TEMP\\$id.out"; \$done = "\$env:TEMP\\$id.done"
\$cmd = "& { & '\$s' *> '\$o'; Set-Content '\$done' ok }"
\$action = New-ScheduledTaskAction -Execute "\$env:SystemRoot\System32\conhost.exe" -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \`"\$cmd\`""
\$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName TwakeSession -Action \$action -Principal \$principal -Force | Out-Null
Start-ScheduledTask TwakeSession
\$deadline = (Get-Date).AddSeconds($timeout)
while (-not (Test-Path \$done) -and (Get-Date) -lt \$deadline) { Start-Sleep -Milliseconds 300 }
if (Test-Path \$o) { Get-Content -Encoding Unicode \$o }
if (-not (Test-Path \$done)) { Write-Output "TIMEOUT" }
Remove-Item -ErrorAction SilentlyContinue \$s, \$o, \$done
EOF
