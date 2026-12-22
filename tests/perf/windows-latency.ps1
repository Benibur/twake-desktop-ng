# Twake Desktop NG — scenario (d) and local deletion delay, on WINDOWS (run in the VM by tests/perf/windows.sh, same
# clock for the change and its observation). The measured service runs with -Data (token.json, status.json) on -Root.
# (d) like tests/core/latency.py: a file created through the API in -Folder, time until it is on disk (placeholder);
#     renamed through the API, time until the new name is on disk; trashed through the API, time until it is gone.
# (e) local deletion → Twake trash: a synced file deleted with Remove-Item (or sent to the Recycle Bin, as Explorer's
#     Delete does), time until the server shows it trashed; same for a folder of 3 files.
# Saves that must NOT become deletions: "delete original, rename temp into place" and Word's "rename original away,
# rename temp into place, delete the old one": same server id, not trashed, new content.
# Prints JSON. Polling: 10 ms on disk, 50 ms on the server.
# -Token: another token file (e.g. for the installed product, whose data dir holds no token.json); -Trials 0 skips (d);
# -Saves:$false skips the save checks.
param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Data, [string]$Folder = "/Archives",
      [int]$Trials = 20, [int]$Deletes = 10, [string]$Token = "", [bool]$Saves = $true)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName Microsoft.VisualBasic
if (-not $Token) { $Token = Join-Path $Data "token.json" }
$tok = Get-Content -Raw $Token | ConvertFrom-Json
$base = $tok.instance.TrimEnd('/')
$hdr = @{ Authorization = "Bearer " + $tok.access_token; Accept = "application/vnd.api+json" }
$stamp = "{0:x}" -f ([int]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() % 1000000))
$esc = [Uri]::EscapeDataString
function api($m, $p, $body = $null, $ct = $null) {
  $a = @{ Uri = $base + $p; Method = $m; Headers = $hdr; UseBasicParsing = $true }
  if ($null -ne $body) { $a.Body = $body }
  if ($ct) { $a.ContentType = $ct }
  $c = (Invoke-WebRequest @a).Content
  if ($c -is [byte[]]) { $c = [Text.Encoding]::UTF8.GetString($c) }
  if ($c) { $c | ConvertFrom-Json }
}
function md5b64($s) { [Convert]::ToBase64String([Security.Cryptography.MD5]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($s))) }
function waitDisk($p, $present, $sw, $timeout = 60000) {
  while ($sw.ElapsedMilliseconds -lt $timeout) {
    if ([IO.File]::Exists($p) -eq $present) { return [Math]::Round($sw.Elapsed.TotalMilliseconds) }
    Start-Sleep -Milliseconds 10
  }
  $null
}
function until($cond, $timeout = 60000, $every = 50) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $timeout) { if (& $cond) { return [Math]::Round($sw.Elapsed.TotalMilliseconds) }; Start-Sleep -Milliseconds $every }
  $null
}
function serverId($rel) { try { (api GET ("/files/metadata?Path=" + $esc.Invoke($rel))).data.id } catch { $null } }
function upToDate() {
  $s = Get-Content -Raw (Join-Path $Data "status.json") -ErrorAction SilentlyContinue | ConvertFrom-Json
  $s -and $s.state -eq "up_to_date" -and $s.pending_ops -eq 0
}
function synced($rel) {  # on the server, and the service idle again
  $script:sid = $null
  [void](until { $script:sid = serverId $rel; $script:sid } 60000 200)
  [void](until { upToDate } 30000 100)
  $script:sid
}
# Files carry `trashed`; a trashed folder is the one under the trash folder (path /.cozy_trash/…).
function trashed($id) {
  try { $a = (api GET "/files/$id").data.attributes; [bool]$a.trashed -or $a.dir_id -eq "io.cozy.files.trash-dir" -or "$($a.path)".StartsWith("/.cozy_trash") }
  catch { $_.Exception.Response.StatusCode.value__ -eq 404 }
}
function purge($id) { try { [void](api DELETE "/files/trash/$id") } catch {} }

$dir = Join-Path $Root ($Folder.Trim('/').Replace('/', '\'))
$folderId = serverId $Folder
$Folder = $Folder.TrimEnd('/')   # "$Folder/$name" below
$r = [ordered]@{ d = [ordered]@{ create_ms = @(); rename_ms = @(); server_trash_ms = @() }; e = [ordered]@{ remove_item_ms = @(); recycle_bin_ms = @() } }

# (d) server -> device
for ($i = 0; $i -lt $Trials; $i++) {
  $name = "latence-$stamp-$i.txt"; $new = "latence-$stamp-$i-renommé.txt"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $f = api POST "/files/$folderId`?Type=file&Name=$($esc.Invoke($name))" ([Text.Encoding]::UTF8.GetBytes("latence $i`n")) "text/plain"
  $r.d.create_ms += waitDisk (Join-Path $dir $name) $true $sw
  $body = @{ data = @{ type = "io.cozy.files"; id = $f.data.id; attributes = @{ name = $new } } } | ConvertTo-Json -Depth 4 -Compress
  $sw = [Diagnostics.Stopwatch]::StartNew()
  [void](api PATCH "/files/$($f.data.id)" ([Text.Encoding]::UTF8.GetBytes($body)) "application/vnd.api+json")
  $r.d.rename_ms += waitDisk (Join-Path $dir $new) $true $sw
  $sw = [Diagnostics.Stopwatch]::StartNew()
  [void](api DELETE "/files/$($f.data.id)")
  $r.d.server_trash_ms += waitDisk (Join-Path $dir $new) $false $sw
  purge $f.data.id
  Start-Sleep -Milliseconds 300
}

# (e) local deletion -> Twake trash (odd trials: Recycle Bin)
for ($i = 0; $i -lt $Deletes; $i++) {
  $name = "suppression-$stamp-$i.txt"; $p = Join-Path $dir $name
  [IO.File]::WriteAllText($p, "à supprimer $i`n")
  $id = synced "$Folder/$name"
  if (-not $id) { $r.e.error = "$name never reached the server"; break }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  if ($i % 2) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin'); $k = "recycle_bin_ms" }
  else { Remove-Item -LiteralPath $p; $k = "remove_item_ms" }
  $ms = until { trashed $id } 30000 50
  $r.e[$k] += $ms
  purge $id
}
$d = Join-Path $dir "dossier-suppression-$stamp"
[void][IO.Directory]::CreateDirectory($d)
1..3 | ForEach-Object { [IO.File]::WriteAllText((Join-Path $d "f$_.txt"), "f$_") }
[void](synced "$Folder/dossier-suppression-$stamp/f3.txt")
$id = serverId "$Folder/dossier-suppression-$stamp"
$sw = [Diagnostics.Stopwatch]::StartNew()
Remove-Item -LiteralPath $d -Recurse
$r.e.folder_ms = until { trashed $id } 30000 50
purge $id

# Saves that must stay new versions of the same file
function checkSave($label, $content, [scriptblock]$save) {
  $name = "sauvegarde-$label-$stamp.txt"; $p = Join-Path $dir $name
  [IO.File]::WriteAllText($p, "version 1`n")
  $id = synced "$Folder/$name"
  & $save $p $content
  # State, not a delay: the server has the new content, or the file was trashed (the wrong outcome). On a big tree a
  # cycle walks the whole sync root first (20 s on `large`), so status.json may still say "up to date" meanwhile.
  $want = md5b64 $content
  [void](until { $a = (api GET "/files/$id").data.attributes; $a.md5sum -eq $want -or $a.trashed } 120000 200)
  Start-Sleep -Seconds 4   # past the 3 s grace: a late wrong deletion would have happened by now
  $m = try { (api GET "/files/$id").data.attributes } catch { $null }
  $ok = $m -and (-not $m.trashed) -and $m.name -eq $name -and $m.md5sum -eq (md5b64 $content)
  $now = serverId "$Folder/$name"   # another item at that name: the save became "deleted + created"
  foreach ($x in @($id, $now) | Where-Object { $_ } | Select-Object -Unique) { try { [void](api DELETE "/files/$x") } catch {}; purge $x }
  [ordered]@{ ok = [bool]$ok; trashed = $m.trashed; name = $m.name; md5_ok = ($m.md5sum -eq (md5b64 $content)); same_id_at_name = ($now -eq $id) }
}
if ($Saves) { $r.saves = [ordered]@{
  delete_then_rename = checkSave "a" "version 2 (a)`n" {
    param($p, $c); [IO.File]::WriteAllText("$p.~sav.tmp", $c); [IO.File]::Delete($p); [IO.File]::Move("$p.~sav.tmp", $p) }
  word = checkSave "w" "version 2 (word)`n" {
    param($p, $c); $t = Split-Path $p; [IO.File]::WriteAllText("$t\~WRD0000.tmp", $c)
    [IO.File]::Move($p, "$t\~WRL0001.tmp"); [IO.File]::Move("$t\~WRD0000.tmp", $p); [IO.File]::Delete("$t\~WRL0001.tmp") }
} }
$r | ConvertTo-Json -Depth 5 -Compress
