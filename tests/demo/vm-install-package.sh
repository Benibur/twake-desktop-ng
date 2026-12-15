#!/usr/bin/env bash
# Ubuntu VM: replaces every earlier Twake Desktop NG install (development install of install-ubuntu-app.sh,
# lot 2/3 prototypes of install-ubuntu.sh, bin/deploy-vms leftovers) by the PACKAGED app only, keeping the
# user's account (OS keyring), settings (~/.config/Twake Desktop NG), sync database and ~/Twake Drive.
# Then starts the app in the GNOME session as the app grid would. Idempotent.
# Usage: tests/demo/vm-install-package.sh <version> [--via-update]
#   deb from .tdesk-out/packages/<version>/ (bin/build linux). --via-update: <version> must be published on the
#   test channel (bin/publish linux <version>) and an older package installed; that older app is started, must
#   find and download <version> from the feed (its automatic update), and the package it downloaded is then
#   installed with apt (what a click on its notification does through pkexec, which needs the admin password).
# Checks afterwards: tests/demo/vm-check-package.sh <version>.
set -euo pipefail
cd "$(dirname "$0")/../.."
V="${1:?version}"; VIA_UPDATE=0; [ "${2:-}" = --via-update ] && VIA_UPDATE=1
DEB=".tdesk-out/packages/$V/twake-desktop-ng-$V-amd64.deb"
[ -f "$DEB" ] || { echo "missing $DEB (bin/build linux --version $V)" >&2; exit 1; }
vm() { bin/vm ssh ubuntu "$@"; }
# The whole GNOME session environment (DISPLAY, XAUTHORITY, XDG_DATA_DIRS with the snap applications: without it
# the default browser is unknown…), as the user manager knows it; shell-quoted values ($'…') are skipped.
SESSION_ENV='export XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus;
  while IFS= read -r kv; do case "$kv" in *=\$\'"'"'*|_=*|PWD=*|SHLVL=*) ;; *) export "$kv";; esac; done < <(systemctl --user show-environment)'

# Quit the running app as "Quitter" does (older versions crashed on SIGTERM under X11: crash report dialog).
vm 'cat > /tmp/dbusmenu.py' < app/tests/e2e/dbusmenu.py
# (label since 2026-12-15, then the label of older installed versions)
QUIT_APP='python3 /tmp/dbusmenu.py click "Quitter (la synchronisation continue)" >/dev/null 2>&1 ||
  python3 /tmp/dbusmenu.py click "Quitter Twake Desktop NG" >/dev/null 2>&1
  for _ in $(seq 1 15); do pgrep -f "twake-desktop-n[g]( |$)|electron/[e]lectron" >/dev/null || break; sleep 1; done'

echo "== stop every running Twake Desktop NG UI (development, AppImage, older package) and test units"
vm "$SESSION_ENV; $QUIT_APP"'
  for u in twake-desktop-ng-ui tdesk-x11-test tdesk-app tdesk-appimage tdesk-pkg-sync; do
    systemctl --user stop "$u" 2>/dev/null; systemctl --user reset-failed "$u" 2>/dev/null; done
  # ([x] in the patterns: they must not match this shell, whose command line contains them)
  pkill -f "/.local/share/twake-desktop-ng/electron/[e]lectron" ; pkill -f "Applications/twake-desktop-ng[.]AppImage"
  pkill -f "^/opt/Twake Desktop NG/twake-desktop-ng" ; pkill -f "/tmp/[.]mount_twake" ; sleep 2
  for m in /tmp/.mount_twak[e]-*; do fusermount3 -u -z "$m" 2>/dev/null; rmdir "$m" 2>/dev/null; done; true'

echo "== stop the sync service and remove the user unit written by the development install (the package ships its own)"
vm "$SESSION_ENV"'
  systemctl --user disable --now twake-sync.service 2>/dev/null; fusermount3 -u -z "$HOME/Twake Drive" 2>/dev/null
  rm -f ~/.config/systemd/user/twake-sync.service ~/.config/systemd/user/tdesk-pkg-sync.service
  systemctl --user daemon-reload; systemctl --user reset-failed twake-sync.service 2>/dev/null; true'

echo "== remove the development install and the prototypes (kept: account, settings, sync data, ~/Twake Drive)"
vm '
  rm -rf ~/.local/share/twake-desktop-ng ~/.local/share/twake-oo ~/Applications/twake-desktop-ng.AppImage ~/.cache/tdesk-smoke \
    ~/.config/twake ~/.local/share/twake ~/.cache/twake
  rm -f ~/.local/bin/twake-desktop-ng ~/.local/bin/twake-sync ~/.local/bin/twake-oo \
    ~/.local/share/applications/twake-desktop-ng.desktop ~/.local/share/applications/twake-oo.desktop \
    ~/.local/share/nautilus-python/extensions/twake_desktop_ng.py ~/.local/share/icons/hicolor/scalable/emblems/twake-*.svg
  rm -rf ~/.local/share/nautilus-python/extensions/__pycache__
  rmdir ~/Applications ~/.local/share/nautilus-python/extensions ~/.local/share/nautilus-python 2>/dev/null
  update-desktop-database ~/.local/share/applications 2>/dev/null; true'

if [ "$VIA_UPDATE" = 1 ]; then
  echo "== automatic update: the installed package finds $V on the test channel and downloads it"
  vm "$SESSION_ENV"'; echo "installed: $(dpkg-query -W -f "\${Version}" twake-desktop-ng)"
    rm -rf ~/.cache/twake-desktop-ng*-updater/pending
    setsid -f "/opt/Twake Desktop NG/twake-desktop-ng" --hidden >/dev/null 2>&1 < /dev/null
    for _ in $(seq 1 120); do grep -q "\"event\":\"update-downloaded\",\"version\":\"'"$V"'\"" "$HOME/.config/Twake Desktop NG/logs/app.jsonl" && break; sleep 2; done
    grep -E "\"event\":\"update-[a-z-]+\"" "$HOME/.config/Twake Desktop NG/logs/app.jsonl" | tail -4 | cut -c1-200'
  pending=$(vm "find ~/.cache/twake-desktop-ng*-updater -path '*/pending/*' -name '*$V*.deb' 2>/dev/null | head -1")
  [ -n "$pending" ] || { echo "the app did not download $V" >&2; exit 1; }
  echo "downloaded by the app: $pending"
  vm "$SESSION_ENV; $QUIT_APP"'; pkill -f "^/opt/Twake Desktop NG/twake-desktop-ng"; sleep 2'
  vm "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q python3-nautilus '$pending' >/tmp/tdesk-install.log 2>&1 || { tail -20 /tmp/tdesk-install.log; exit 1; }
    dpkg-query -W -f '\${Package} \${Version}\n' twake-desktop-ng"
else
  echo "== install the package $V (apt)"
  vm "cat > /tmp/twake-desktop-ng-$V-amd64.deb" < "$DEB"
  vm "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --allow-downgrades python3-nautilus /tmp/twake-desktop-ng-$V-amd64.deb >/tmp/tdesk-install.log 2>&1 || { tail -20 /tmp/tdesk-install.log; exit 1; }
    rm -f /tmp/twake-desktop-ng-$V-amd64.deb; dpkg-query -W -f '\${Package} \${Version}\n' twake-desktop-ng"
fi

echo "== Office documents open with the app (embedded editor), not the lot 3 prototype"
vm "$SESSION_ENV"'
  for t in application/vnd.openxmlformats-officedocument.wordprocessingml.document application/vnd.openxmlformats-officedocument.spreadsheetml.sheet application/vnd.openxmlformats-officedocument.presentationml.presentation; do
    xdg-mime default twake-desktop-ng.desktop "$t"; done
  nautilus -q 2>/dev/null; true'

echo "== start the app in the session (as from the app grid: it opens its main window)"
vm "$SESSION_ENV"'; setsid -f gio launch /usr/share/applications/twake-desktop-ng.desktop >/dev/null 2>&1 < /dev/null
  for _ in $(seq 1 60); do [ -S ~/.local/share/twake-desktop/twake-sync.sock ] && systemctl --user is-active -q twake-sync.service && break; sleep 1; done
  systemctl --user is-active twake-sync.service; pgrep -fa "^/opt/Twake Desktop NG/twake-desktop-ng" | head -1 | cut -c1-120'
