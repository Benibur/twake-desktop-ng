# shellcheck shell=bash
# Restarts Twake Desktop NG in the GNOME session of a Linux test VM (dashboard action "restart_app"), piped to
# `bin/vm ssh <vm> bash -s` (reservation-checked). The sync service is restarted if it was running.
uid="$(id -u)"; export XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus"
# Whole GNOME session environment (DISPLAY, XAUTHORITY, XDG_DATA_DIRS…), as in tests/demo/vm-install-package.sh.
while IFS= read -r kv; do case "$kv" in *=\$\'*|_=*|PWD=*|SHLVL=*) ;; *) export "${kv?}" ;; esac; done < <(systemctl --user show-environment)
[ -f /usr/share/applications/twake-desktop-ng.desktop ] || { echo "Twake Desktop NG is not installed (package)"; exit 1; }
if pkill -f '^/opt/Twake Desktop NG/twake-desktop-n[g]'; then
  for _ in $(seq 1 15); do pgrep -f '^/opt/Twake Desktop NG/twake-desktop-n[g]' >/dev/null || break; sleep 1; done
  pkill -9 -f '^/opt/Twake Desktop NG/twake-desktop-n[g]' && echo "app killed (did not quit in 15 s)"
  echo "app stopped"
fi
if systemctl --user is-active -q twake-sync.service; then systemctl --user restart twake-sync.service && echo "service restarted"; fi
setsid -f gio launch /usr/share/applications/twake-desktop-ng.desktop >/dev/null 2>&1 < /dev/null
for _ in $(seq 1 30); do pgrep -f '^/opt/Twake Desktop NG/twake-desktop-n[g]' >/dev/null && break; sleep 1; done
if pgrep -f '^/opt/Twake Desktop NG/twake-desktop-n[g]' >/dev/null; then echo "app started"; else echo "app did not start"; exit 1; fi
echo "service: $(systemctl --user is-active twake-sync.service)"
