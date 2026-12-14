# Runs in tdesk's interactive session (tests/windows/insession.sh): lists the Explorer context-menu
# verbs of a placeholder and invokes "Toujours conserver sur cet appareil" / "Libérer de l'espace"
# exactly like a user would from the context menu (Shell.Application = Explorer's own verbs).
param([string]$Dir = "C:\Users\tdesk\Twake Drive\Projets\Lancement 2027", [string]$Pin = "Logo-v3.png",
      [string]$Free = "Budget 2027.xlsx")
$shell = New-Object -ComObject Shell.Application
$folder = $shell.Namespace($Dir)
function Attr($n) { "0x{0:x8}" -f [int][IO.File]::GetAttributes((Join-Path $Dir $n)) }
foreach ($pair in @(@($Pin, "Toujours conserver"), @($Free, "Lib"))) {
  $item = $folder.ParseName($pair[0])
  $verbs = @($item.Verbs() | ForEach-Object { $_.Name -replace "&", "" })
  "verbs of $($pair[0]): " + ($verbs -join " | ")
  $verb = $item.Verbs() | Where-Object { ($_.Name -replace "&", "") -like "$($pair[1])*" } | Select-Object -First 1
  if ($verb) {
    "before: $(Attr $pair[0]) ; invoking '$($verb.Name -replace '&', '')'"
    $verb.DoIt()
    Start-Sleep -Seconds 4
    "after:  $(Attr $pair[0])"
  } else { "verb '$($pair[1])' not found" }
}
