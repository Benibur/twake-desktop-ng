#!/usr/bin/env bash
# First run of Twake Desktop NG in the Ubuntu VM (after tests/demo/install-ubuntu-app.sh), from a clean
# state: the app is started in the GNOME session with a DevTools port, its wizard is driven from the
# host (app/tests/e2e/vm-wizard.mjs, real OAuth against instance ui), then the result is checked: account
# in the keyring, systemd --user service active, files in ~/Twake Drive, emblems in Nautilus.
# Screenshots in $OUT (default /tmp/tdesk-vm-flow). Usage: tests/demo/vm-flow.sh [outdir]
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT="${1:-/tmp/tdesk-vm-flow}"; mkdir -p "$OUT"; chmod 700 "$OUT"
CONF="$HOME/.config/tdesk"; KEY="$CONF/vm_ed25519"; CDP_PORT=8245
vm() { bin/vm ssh ubuntu "$@"; }
SESSION_ENV='export XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus'
pass=0; fail=0
check() { if eval "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 ${3:-}"; fail=$((fail+1)); fi; }

echo "== clean state"
vm "$SESSION_ENV"'
  systemctl --user stop twake-desktop-ng-ui 2>/dev/null; systemctl --user reset-failed twake-desktop-ng-ui 2>/dev/null
  systemctl --user disable --now twake-sync 2>/dev/null; fusermount3 -u -z "$HOME/Twake Drive" 2>/dev/null
  rm -f ~/.config/systemd/user/twake-sync.service; systemctl --user daemon-reload
  ~/.local/bin/twake-sync account delete >/dev/null 2>&1
  rm -rf "$HOME/.config/Twake Desktop NG" ~/.local/share/twake-desktop ~/.cache/twake-desktop' || true

echo "== login keyring (the VM logs in automatically: no login keyring yet)"
# Without a login keyring, the Secret Service has no default collection and storing the account
# would open gnome-keyring's "new keyring" prompt. Create it non-interactively with the session
# password, as pam_gnome_keyring does at a password login: restart the daemon with --login.
# (A running daemon ignores `gnome-keyring-daemon --unlock`: that only writes the file.)
bin/vm user-password | tr -d '\n' | vm "$SESSION_ENV"'; [ -e ~/.local/share/keyrings/login.keyring ] || {
  systemctl --user stop gnome-keyring-daemon.service gnome-keyring-daemon.socket 2>/dev/null; pkill -u "$USER" -x gnome-keyring-d; sleep 1
  gnome-keyring-daemon --daemonize --login --components=secrets >/dev/null 2>&1; sleep 1
  gnome-keyring-daemon --start --components=secrets >/dev/null 2>&1; }'
locked=$(vm "$SESSION_ENV"'; busctl --user get-property org.freedesktop.secrets /org/freedesktop/secrets/collection/login org.freedesktop.Secret.Collection Locked' 2>&1 || true)
check "trousseau « login » déverrouillé" "[ '$locked' = 'b false' ]" "($locked: unlock it in the session, or remove ~/.local/share/keyrings/login.keyring in the VM and rerun)"
check "trousseau « login » par défaut" "vm '$SESSION_ENV; busctl --user call org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.Secret.Service ReadAlias s default' | grep -q collection/login"

echo "== app started in the session"
vm "$SESSION_ENV"'; systemd-run --user --unit=twake-desktop-ng-ui --collect ~/.local/bin/twake-desktop-ng --remote-debugging-port=9222 >/dev/null'
ssh -q -i "$KEY" -p 8230 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ExitOnForwardFailure=yes \
  -N -L "127.0.0.1:$CDP_PORT:127.0.0.1:9222" tdesk@127.0.0.1 &
tunnel=$!
trap 'kill $tunnel 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do curl -fs "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1 && break; sleep 1; done
TDESK_UI_PASSWORD="$(sed -n 's/^PASSWORD_ui=//p' "$CONF/stack.env")"; export TDESK_UI_PASSWORD
( cd app && CDP_PORT=$CDP_PORT SHOT_HOOK=1500 node tests/e2e/vm-wizard.mjs ) > "$OUT/wizard.log" 2>&1 &
wiz=$!
for _ in $(seq 1 240); do grep -q 'SHOT step4' "$OUT/wizard.log" 2>/dev/null && break; kill -0 $wiz 2>/dev/null || break; sleep 0.5; done
bin/vm screenshot ubuntu "$OUT/vm-01-assistant-hors-ligne.png" >/dev/null || true
rc=0; wait $wiz || rc=$?
cat "$OUT/wizard.log"
check "assistant terminé (OAuth réel)" "[ $rc = 0 ]"
sleep 2
bin/vm screenshot ubuntu "$OUT/vm-02-assistant-termine.png" >/dev/null || true

echo "== result"
acc=$(vm '~/.local/bin/twake-sync account show' || true)
check "compte dans le coffre (Secret Service), rafraîchissable" "grep -q '\"store\":\"secret-service\"' <<<'$acc' && grep -q '\"can_refresh\":true' <<<'$acc'" "$acc"
check "service systemd --user actif et activé" "[ \"\$(vm 'systemctl --user is-active twake-sync; systemctl --user is-enabled twake-sync' | tr '\n' ' ')\" = 'active enabled ' ]"
check "unité sans --token-file" "! vm 'grep -q token-file ~/.config/systemd/user/twake-sync.service'"
check "fichiers dans ~/Twake Drive" "vm 'ls \"\$HOME/Twake Drive\"' | grep -q Projets"
for _ in $(seq 1 30); do st=$(vm 'getfattr -n user.twake.state --only-values "$HOME/Twake Drive/Projets/Lancement 2027/Plan de lancement.docx"' 2>/dev/null || true); [ "$st" = pinned ] && break; sleep 1; done
check "dossier épinglé à l'assistant : préchargé (xattr pinned)" "[ '$st' = pinned ]" "$st"
status=$(vm '~/.local/bin/twake-sync rpc status' || true)
check "service « à jour »" "grep -q '\"state\":\"up_to_date\"' <<<'$status'" "$(cut -c1-200 <<<"$status")"
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
