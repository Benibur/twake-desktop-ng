# Twake Desktop NG — scenario (c), local half, on WINDOWS: the Linux tests/core/local_changes.py ported to PowerShell
# (run in the VM by tests/perf/windows.sh). N metadata changes in the sync root, below the top-level folders Projets,
# Clients, Comptabilité only (the server half, tests/core/server_changes.py, uses other folders).
# Mix for N=500 (as on Linux): 60 mkdir, 100 create, 60 modifications, 100 file renames, 60 file moves, 20 folder
# renames, 10 folder moves, rmdir of a few local folders (their files moved out), then deletions up to N.
# Two phases, because a Cloud Files placeholder must be hydrated before an overwrite and the changes are made OFFLINE:
#   -Phase prepare  (online)  picks the files to modify and hydrates them (list in %TEMP%\tdesk-perf-modify.txt);
#   -Phase apply    (offline) makes the N changes. Prints a JSON summary (changes, by_kind, seconds).
param([Parameter(Mandatory)][string]$Root, [int]$N = 500, [string]$Phase = "apply")
$ErrorActionPreference = "Stop"
$list = Join-Path $env:TEMP "tdesk-perf-modify.txt"
$rnd = New-Object System.Random 1
$tag = "{0:x}" -f ([int]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() % 1000000))
$scale = $N / 500
$roots = @("Projets", "Clients", "Comptabilité")

function shuffle($a) { for ($i = $a.Count - 1; $i -gt 0; $i--) { $j = $rnd.Next($i + 1); $t = $a[$i]; $a[$i] = $a[$j]; $a[$j] = $t } }
$dirs = New-Object System.Collections.Generic.List[string]
$files = New-Object System.Collections.Generic.List[string]
foreach ($r in $roots) {
  $top = Join-Path $Root $r
  $dirs.Add($top)
  foreach ($e in [IO.Directory]::EnumerateFileSystemEntries($top, "*", [IO.SearchOption]::AllDirectories)) {
    if ([IO.Directory]::Exists($e)) { $dirs.Add($e) } else { $files.Add($e) }
  }
}
$dirs.Sort([StringComparer]::Ordinal); $files.Sort([StringComparer]::Ordinal)
$files = $files.ToArray(); shuffle $files

if ($Phase -eq "prepare") {
  $mod = $files[0..([Math]::Round(60 * $scale) - 1)]
  foreach ($f in $mod) { [void][IO.File]::ReadAllBytes($f) }   # hydration (online)
  [IO.File]::WriteAllLines($list, [string[]]$mod)
  "{""prepared"": $($mod.Count)}"
  return
}

$mod = [IO.File]::ReadAllLines($list)
$modSet = New-Object 'System.Collections.Generic.HashSet[string]' (, [string[]]$mod)
$pool = New-Object System.Collections.Generic.Stack[string]
foreach ($f in $files) { if (-not $modSet.Contains($f)) { $pool.Push($f) } }
# Leaf folders at depth 4, reserved for the folder renames/moves (never used as destinations).
$parents = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($d in $dirs) { [void]$parents.Add([IO.Path]::GetDirectoryName($d)) }
$leaves = @($dirs | Where-Object { -not $parents.Contains($_) -and ($_.Substring($Root.Length).Trim('\').Split('\').Count -eq 4) })
shuffle $leaves
$deep = New-Object System.Collections.Generic.Stack[string]
$leaves[0..([Math]::Round(30 * $scale) - 1)] | ForEach-Object { $deep.Push($_) }
$deepSet = New-Object 'System.Collections.Generic.HashSet[string]' (, [string[]]$deep.ToArray())
$dirs = @($dirs | Where-Object { -not $deepSet.Contains($_) })
# Counters in a hashtable: the script runs inside `& { }`, where $script: is not this scope.
$counts = [ordered]@{}; $st = @{ done = 0 }
function count($k, $n = 1) { $counts[$k] = 1 * $counts[$k] + $n; $st.done += $n }
function take() { while ($pool.Count) { $f = $pool.Pop(); if ([IO.File]::Exists($f)) { return $f } }; throw "no file left" }
function pick($a) { $a[$rnd.Next($a.Count)] }
$sw = [Diagnostics.Stopwatch]::StartNew()
$newDirs = New-Object System.Collections.Generic.List[string]
for ($i = 0; $i -lt [Math]::Round(60 * $scale); $i++) {
  $p = Join-Path (pick $dirs) ("Nouveau dossier local {0:d3}-{1}" -f $i, $tag)
  [void][IO.Directory]::CreateDirectory($p); $newDirs.Add($p); count mkdir
}
for ($i = 0; $i -lt [Math]::Round(100 * $scale); $i++) {
  $parent = if ($i % 3 -eq 0) { pick $newDirs } else { pick $dirs }
  [IO.File]::WriteAllText((Join-Path $parent ("Créé localement {0:d3}-{1}.txt" -f $i, $tag)), "nouveau fichier local $i`n"); count create
}
$i = 0
foreach ($f in $mod) { [IO.File]::WriteAllText($f, "modifié localement $i`n"); $i++; count modify }
for ($i = 0; $i -lt [Math]::Round(100 * $scale); $i++) {
  $f = take; $ext = [IO.Path]::GetExtension($f); $stem = [IO.Path]::GetFileNameWithoutExtension($f)
  [IO.File]::Move($f, (Join-Path ([IO.Path]::GetDirectoryName($f)) ("{0} (renommé {1}-{2}){3}" -f $stem, $i, $tag, $ext))); count rename_file
}
for ($i = 0; $i -lt [Math]::Round(60 * $scale); $i++) {
  $f = take; $dest = pick $dirs
  if ($dest -eq [IO.Path]::GetDirectoryName($f)) { $dest = pick $newDirs }
  [IO.File]::Move($f, (Join-Path $dest ("déplacé {0}-{1} - {2}" -f $i, $tag, [IO.Path]::GetFileName($f)))); count move_file
}
for ($i = 0; $i -lt [Math]::Round(20 * $scale); $i++) {
  $d = $deep.Pop(); [IO.Directory]::Move($d, "$d (renommé $i-$tag)"); count rename_dir
}
for ($i = 0; $i -lt [Math]::Round(10 * $scale); $i++) {
  $d = $deep.Pop(); [IO.Directory]::Move($d, (Join-Path (pick $newDirs) ([IO.Path]::GetFileName($d)))); count move_dir
}
foreach ($d in $newDirs.GetRange(0, [Math]::Round(5 * $scale))) {
  foreach ($e in [IO.Directory]::GetFileSystemEntries($d)) {
    $to = Join-Path ([IO.Path]::GetDirectoryName($d)) ("sorti - " + [IO.Path]::GetFileName($e))
    if ([IO.Directory]::Exists($e)) { [IO.Directory]::Move($e, $to) } else { [IO.File]::Move($e, $to) }
    count move_file
  }
  [IO.Directory]::Delete($d); count rmdir
}
while ($st.done -lt $N) { [IO.File]::Delete((take)); count unlink }
Remove-Item $list -ErrorAction SilentlyContinue
[ordered]@{ changes = $st.done; by_kind = $counts; seconds = [Math]::Round($sw.Elapsed.TotalSeconds, 3) } | ConvertTo-Json -Compress
