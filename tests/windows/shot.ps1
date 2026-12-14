# Screenshot of tdesk's interactive desktop (run by the scheduled task "TwakeShot", in session 1:
# an SSH session cannot see the desktop). Optionally opens an Explorer window on -Open first
# (other Explorer windows are closed so that the capture is predictable), and can select an item.
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$Open = "",
  [string]$Select = "",
  [int]$Wait = 3
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$shell = New-Object -ComObject Shell.Application
if ($Open -ne "") {
  foreach ($w in @($shell.Windows())) { try { $w.Quit() } catch {} }
  Start-Sleep -Milliseconds 800
  Start-Process explorer.exe -ArgumentList "`"$Open`""
  $deadline = (Get-Date).AddSeconds(15)
  $win = $null
  while (-not $win -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    $win = @($shell.Windows()) | Where-Object { $_.Document -and $_.Document.Folder.Self.Path -eq $Open } | Select-Object -First 1
  }
  if ($win) {
    $win.Left = 40; $win.Top = 30; $win.Width = 1180; $win.Height = 700
    try { $win.Document.CurrentViewMode = 4 } catch {}   # 4 = details
    if ($Select -ne "") {
      $item = $win.Document.Folder.ParseName($Select)
      if ($item) { $win.Document.SelectItem($item, 1 + 4 + 8 + 16) }  # select, deselect others, ensure visible, focus
    }
  }
}
Start-Sleep -Seconds $Wait
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$bmp.Save("$Out.tmp", [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Move-Item -Force "$Out.tmp" $Out
