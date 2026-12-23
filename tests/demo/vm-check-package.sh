#!/usr/bin/env bash
# Ubuntu VM: checks that ONLY the packaged Twake Desktop NG <version> is installed and working (after
# tests/demo/vm-install-package.sh, or an update), then drives the tray menu over D-Bus (dbusmenu, as GNOME's
# AppIndicator extension does) and takes screenshots: main window, Activity, Preferences, Nautilus with emblems,
# main window raised again over Nautilus. The windows opened stay on screen.
# Usage: tests/demo/vm-check-package.sh <version> [outdir]   (default out: /tmp/tdesk-vm-package)
set -euo pipefail
cd "$(dirname "$0")/../.."
V="${1:?version}"; OUT="${2:-/tmp/tdesk-vm-package}"; mkdir -p "$OUT"; chmod 700 "$OUT"
vm() { bin/vm ssh ubuntu "$@"; }
SESSION_ENV='export XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus'
pass=0; fail=0
check() { if eval "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 ${3:-}"; fail=$((fail+1)); fi; }
shot() { sleep "${2:-2}"; bin/vm screenshot ubuntu "$OUT/$1.png" >/dev/null && echo "  shot $OUT/$1.png"; }
vm 'cat > /tmp/dbusmenu.py' < app/tests/e2e/dbusmenu.py
menu() { vm "$SESSION_ENV; python3 /tmp/dbusmenu.py $*"; }
click() { vm "$SESSION_ENV; python3 /tmp/dbusmenu.py click \"$1\"" >/dev/null; }

echo "== package and leftovers"
check "paquet twake-desktop-ng $V installé" "[ \"\$(vm \"dpkg-query -W -f '\\\${Version}' twake-desktop-ng\")\" = '$V' ]"
left=$(vm 'for p in ~/.local/share/twake-desktop-ng ~/.local/bin/twake-desktop-ng ~/.local/bin/twake-sync ~/.local/bin/twake-oo \
  ~/.local/share/applications/twake-desktop-ng.desktop ~/.local/share/applications/twake-oo.desktop ~/.local/share/twake-oo \
  ~/.local/share/nautilus-python/extensions/twake_desktop_ng.py ~/.config/systemd/user/twake-sync.service ~/Applications/twake-desktop-ng.AppImage; do
  [ -e "$p" ] && echo "$p"; done; systemctl --user list-units --all --no-legend 2>/dev/null | grep -E "twake-desktop-ng-ui|tdesk-(app|appimage|pkg-sync|x11-test)[.]" ; mount | grep -c "/tmp/.mount_twake" | grep -v "^0$"; true' 2>/dev/null || true)
check "aucun reste de l'installation de développement ni des prototypes" "[ -z \"\$left\" ]" "$left"

echo "== service"
unit=$(vm "$SESSION_ENV"'; systemctl --user show -p FragmentPath --value twake-sync.service; systemctl --user is-active twake-sync.service; systemctl --user is-enabled twake-sync.service' | tr '\n' ' ')
check "twake-sync : unité du paquet, active, activée" "[ '$unit' = '/usr/lib/systemd/user/twake-sync.service active enabled ' ]" "$unit"
check "réglage du service écrit par l'application" "vm 'grep -q \"^TWAKE_MOUNT=\" ~/.config/twake-desktop-ng/twake-sync.env'"
acc=$(vm '/usr/bin/twake-sync account show' 2>/dev/null || true)
check "compte ui dans le trousseau (Secret Service), rafraîchissable" "grep -q '\"store\":\"secret-service\"' <<<'$acc' && grep -q '\"can_refresh\":true' <<<'$acc' && grep -q 'ui.cozy' <<<'$acc'" "$(cut -c1-160 <<<"$acc")"
for _ in $(seq 1 30); do st=$(vm '/usr/bin/twake-sync rpc status' 2>/dev/null || true); grep -q '"state":"up_to_date"' <<<"$st" && break; sleep 2; done
check "service « à jour »" "grep -q '\"state\":\"up_to_date\"' <<<'$st'" "$(cut -c1-160 <<<"$st")"
check "fichiers dans ~/Twake Drive" "vm 'ls \"\$HOME/Twake Drive\"' | grep -q Projets"
pin=$(vm 'getfattr -n user.twake.state --only-values "$HOME/Twake Drive/Projets/Lancement 2027/Plan de lancement.docx"' 2>/dev/null || true)
check "dossier épinglé conservé (xattr pinned)" "[ '$pin' = pinned ]" "$pin"

echo "== application"
proc=$(vm 'pgrep -fa "^/opt/Twake Desktop NG/twake-desktop-ng" | grep -v -- "--type=" | head -1' || true)
check "application empaquetée lancée dans la session" "[ -n \"\$proc\" ]" "$proc"
check "fenêtres par XWayland (session Wayland)" "vm 'pgrep -fa \"/opt/Twake Desktop NG/twake-desktop-ng --type=gpu-process\" | grep -q ozone-platform=x11'"
ver=$(vm 'grep "\"event\":\"start\"" "$HOME/.config/Twake Desktop NG/logs/app.jsonl" | tail -1' | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
check "version démarrée = $V" "[ '$ver' = '$V' ]" "$ver"
auto=$(vm 'grep ^Exec= ~/.config/autostart/twake-desktop-ng.desktop' || true)
check "démarrage avec la session (entrée autostart valide)" "[ '$auto' = 'Exec=\"/opt/Twake Desktop NG/twake-desktop-ng\" --hidden' ]" "$auto"
check "docx ouverts par l'application" "[ \"\$(vm \"$SESSION_ENV; xdg-mime query default application/vnd.openxmlformats-officedocument.wordprocessingml.document\")\" = twake-desktop-ng.desktop ]"
check "extension Nautilus et emblèmes du paquet" "vm 'test -f /usr/share/nautilus-python/extensions/twake_desktop_ng.py && test -f /usr/share/icons/hicolor/scalable/emblems/twake-pinned.svg'"
check "éditeur Office hors ligne (x2t) dans le paquet" "vm 'test -f \"/opt/Twake Desktop NG/resources/x2t/x2t.wasm\"'"

echo "== tray menu (D-Bus)"
layout=$(menu layout)
echo "$layout" > "$OUT/tray-menu.json"
labels=$(python3 -I -c 'import json,sys; print(" | ".join(n["label"] or "---" for n in json.loads(sys.argv[1])))' "$layout")
echo "  menu: $labels"
check "menu : priorités en haut, Twake web en bas" "python3 -I -c 'import json,sys; l=[n[\"label\"] for n in json.load(open(sys.argv[1]))]; i=l.index(\"Synchronisation et activité\") if \"Synchronisation et activité\" in l else l.index(\"Ouvrir Twake Desktop\"); assert [x for x in l[i+1:i+4] if x!=\"Rechercher…\"][:2]==[\"Préférences\",\"Répertoires synchronisés\"]; assert l.index(\"Ouvrir Twake web\")>l.index(\"Activité récente\")' \"$OUT/tray-menu.json\""
check "menu : ligne d'état « à jour »" "grep -q '✓ Votre Drive est à jour' <<<'$labels'"

echo "== windows (each one must come to the front)"
click "Synchronisation et activité" || click "Ouvrir Twake Desktop"; shot 01-fenetre-principale 3
click "Afficher toute l'activité…"; shot 02-activite
click "Préférences"; shot 03-preferences
click "Répertoires synchronisés"; shot 04-fichiers-twake-drive 4
# A folder with every emblem kind, opened like the app does (gtk-launch under X11: raised, ADR 019).
vm "$SESSION_ENV"'; while IFS= read -r kv; do case "$kv" in DISPLAY=*|XAUTHORITY=*) export "$kv";; esac; done < <(systemctl --user show-environment)
  GDK_BACKEND=x11 gtk-launch org.gnome.Nautilus "file://$HOME/Twake%20Drive/Projets/Lancement%202027"' >/dev/null 2>&1 || true
shot 05-fichiers-emblemes 4
click "Synchronisation et activité" || click "Ouvrir Twake Desktop"; shot 06-fenetre-principale-au-premier-plan
click "Ouvrir Twake web"; shot 07-twake-web 8
echo "pass=$pass fail=$fail (screenshots in $OUT)"
[ "$fail" = 0 ]
