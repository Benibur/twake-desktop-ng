# Read-only probe of the Windows test VM, run over SSH by infra/vm-dashboard/runner.py.
# Prints key=value lines only (parsed against a whitelist by the runner); never prints secrets.
$e = (Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall | Get-ItemProperty | Where-Object DisplayName -like "Twake Desktop NG*" | Select-Object -First 1)
"version=$($e.DisplayVersion)"
"app=$([int](@(Get-Process twake-desktop-ng -ErrorAction SilentlyContinue).Count -gt 0))"
"service=$([int](@(Get-Process twake-vfs -ErrorAction SilentlyContinue).Count -gt 0))"
"offline=$([int][bool](Get-NetFirewallRule -Name TdeskOffline -ErrorAction SilentlyContinue))"
$l = (query session 2>$null | Select-String "\stdesk\s" | Select-Object -First 1)
if ($l) {
  $m = [regex]::Match($l.Line, "^.(\S*)\s+tdesk\s+(\d+)"); $id = [int]$m.Groups[2].Value
  $locked = [bool](Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq $id)
  if ($m.Groups[1].Value -ne "console") { "session=disconnected" } elseif ($locked) { "session=locked" } else { "session=active" }
} else { "session=none" }
"uptime=$([int]((Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime).TotalSeconds)"
