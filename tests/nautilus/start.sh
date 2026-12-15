#!/usr/bin/env bash
# Inside tdesk-nautilus: X session + twake-sync mount (account file /out/account-ui.json) + the extension.
# Then waits (the driver, tests/nautilus/run.sh, opens Nautilus and takes screenshots with docker exec).
set -euo pipefail
export DISPLAY=:99 HOME=/root
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 1 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"; echo "export DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS DISPLAY=:99" > /tmp/session.env
mkdir -p ~/.local/share/nautilus-python/extensions ~/.local/share/icons/hicolor/scalable/emblems "$HOME/Twake Drive"
cp /ext/nautilus/twake_desktop_ng.py ~/.local/share/nautilus-python/extensions/
cp /ext/icons/emblems/*.svg ~/.local/share/icons/hicolor/scalable/emblems/
twake-sync --token-file /out/account-ui.json mount "$HOME/Twake Drive" > /out/nautilus-mount.log 2>&1 &
for _ in $(seq 1 60); do [ -S ~/.local/share/twake-desktop/twake-sync.sock ] && break; sleep 0.5; done
echo READY
exec sleep infinity
