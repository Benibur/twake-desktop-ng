#!/usr/bin/env bash
# Start a headless desktop session (Xvfb, openbox, D-Bus, SNI watcher, keyring), then run "$@".
set -euo pipefail
export DISPLAY=:99
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 1 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS
openbox >/tmp/openbox.log 2>&1 &
sni-watcher.py >/tmp/sni.log 2>&1 &
echo -n "tdesk" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1 || true
sleep 0.5
exec "$@"
