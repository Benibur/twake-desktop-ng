@echo off
rem Twake Desktop NG test VM: runs at the end of the unattended Windows install (dockur/windows /oem).
rem Installs OpenSSH Server (key auth for the automation account), opens port 22, PowerShell as SSH shell.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0;" ^
  "Set-Service -Name sshd -StartupType Automatic; Start-Service sshd;" ^
  "New-NetFirewallRule -Name sshd -DisplayName 'OpenSSH Server' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -ErrorAction SilentlyContinue;" ^
  "Copy-Item C:\OEM\administrators_authorized_keys C:\ProgramData\ssh\administrators_authorized_keys -Force;" ^
  "icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F';" ^
  "New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -PropertyType String -Force;" ^
  "Set-Content -Path C:\OEM\tdesk-oem-done.txt -Value (Get-Date)"
