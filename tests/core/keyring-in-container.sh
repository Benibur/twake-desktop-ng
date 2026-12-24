#!/usr/bin/env bash
# Token handoff (lot 6 integration): the account lives in the Secret Service (gnome-keyring of the
# tdesk-e2e session), written by `twake-sync account save` (what the app does after its OAuth
# wizard), read by `twake-sync mount` without --token-file; an expired access token is refreshed
# with the refresh token and written back to the keyring.
# Input: /out/account-ui.json = a real OAuth account of instance ui with a refresh token
# (tests/core/oauth_account.py). Runs inside tdesk-e2e (session.sh: D-Bus + unlocked keyring).
set -uo pipefail
ACC=/out/account-ui.json
D=(--data-dir /tmp/kr-data --cache-dir /tmp/kr-cache)
MNT=/tmp/kr-mnt
LOG=/out/keyring-mount.log
pass=0; fail=0
ok() { echo "  ok   $1"; pass=$((pass+1)); }
ko() { echo "  FAIL $1${2:+ — $2}"; fail=$((fail+1)); }
check() { if eval "$2"; then ok "$1"; else ko "$1" "${3:-}"; fi; }
unset TWAKE_TOKEN_FILE
mkdir -p "$MNT"

echo "# Compte dans le coffre (Secret Service)"
out=$(twake-sync account show 2>&1); rc=$?
check "coffre vide au départ (code 3)" "[ $rc = 3 ]" "$out"
out=$(twake-sync account save < "$ACC" 2>&1)
check "account save → secret-service" "grep -q '\"store\":\"secret-service\"' <<<'$out'" "$out"
out=$(twake-sync account show 2>&1)
check "account show : sans secret" "! grep -q access_token <<<'$out' && grep -q '\"can_refresh\":true' <<<'$out'" "$out"
# Independent reader of the Secret Service item (attributes of the documented schema).
py=$(python3 - <<'PY'
import dbus, json
bus = dbus.SessionBus()
svc = dbus.Interface(bus.get_object('org.freedesktop.secrets', '/org/freedesktop/secrets'), 'org.freedesktop.Secret.Service')
unlocked, locked = svc.SearchItems({'application': 'twake-desktop-ng', 'kind': 'oauth-account'})
_, session = svc.OpenSession('plain', dbus.String('', variant_level=1))
item = bus.get_object('org.freedesktop.secrets', unlocked[0])
props = dbus.Interface(item, 'org.freedesktop.DBus.Properties')
attrs = props.Get('org.freedesktop.Secret.Item', 'Attributes')
secret = dbus.Interface(item, 'org.freedesktop.Secret.Item').GetSecret(session)
acc = json.loads(bytes(secret[2]).decode())
print(json.dumps({'n': len(unlocked) + len(locked), 'schema': str(attrs.get('xdg:schema')), 'instance': str(attrs.get('instance')),
                  'label': str(props.Get('org.freedesktop.Secret.Item', 'Label')), 'keys': sorted(acc)}))
PY
)
check "item Secret Service lisible par un tiers (D-Bus), attributs du schéma" "grep -q '\"n\": 1' <<<'$py' && grep -q 'org.twake.DesktopNG.Account' <<<'$py' && grep -q refresh_token <<<'$py'" "$py"

echo "# Montage sans --token-file (jetons lus dans le coffre)"
twake-sync "${D[@]}" mount "$MNT" --poll 5 > "$LOG" 2>&1 &
pid=$!
for _ in $(seq 1 60); do [ -S /tmp/kr-data/twake-sync.sock ] && break; sleep 0.5; done
check "service démarré (socket)" "[ -S /tmp/kr-data/twake-sync.sock ]" "$(tail -3 $LOG)"
check "journal : compte lu dans secret-service" "grep -q 'store=secret-service' $LOG" "$(grep account $LOG)"
check "fichiers visibles dans le montage" "ls '$MNT/Projets' >/dev/null 2>&1" "$(ls $MNT 2>&1 | head -3)"

echo "# Jeton d'accès expiré → rafraîchi et réécrit dans le coffre"
# Corrupt the stored access token (keeps client + refresh token), then restart the mount.
kill -TERM $pid; wait $pid 2>/dev/null
python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); a["access_token"]="expired.invalid.token"; print(json.dumps(a))' "$ACC" | twake-sync account save >/dev/null
rm -rf /tmp/kr-data/twake.db* # force a first pull right away
twake-sync "${D[@]}" mount "$MNT" --poll 5 > "$LOG" 2>&1 &
pid=$!
for _ in $(seq 1 60); do [ -S /tmp/kr-data/twake-sync.sock ] && break; sleep 0.5; done
check "service démarré malgré le jeton expiré" "[ -S /tmp/kr-data/twake-sync.sock ]" "$(tail -3 $LOG)"
check "journal : access token refreshed" "grep -q 'access token refreshed' $LOG" "$(grep -i auth $LOG | head -3)"
new=$(twake-sync account show --secrets | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')
check "nouveau jeton réécrit dans le coffre" "[ -n '$new' ] && [ '$new' != expired.invalid.token ]"
check "fichiers visibles après rafraîchissement" "ls '$MNT/Projets' >/dev/null 2>&1"
out=$(twake-sync account refresh 2>&1)
check "account refresh (forcé)" "grep -q '\"can_refresh\":true' <<<'$out'" "$out"
kill -TERM $pid; wait $pid 2>/dev/null
check "démontage propre" "! mountpoint -q $MNT"

if [ -f /out/account-perso.json ]; then
  echo "# Deux comptes dans le même coffre (ADR 034)"
  UI=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["instance"])' "$ACC")
  PE=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["instance"])' /out/account-perso.json)
  ui_tok=$(twake-sync account show --secrets | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')
  out=$(twake-sync account save < /out/account-perso.json 2>&1)
  check "save du second compte" "grep -q '\"saved\":true' <<<'$out'" "$out"
  n=$(python3 - <<'PY'
import dbus
bus = dbus.SessionBus()
svc = dbus.Interface(bus.get_object('org.freedesktop.secrets', '/org/freedesktop/secrets'), 'org.freedesktop.Secret.Service')
u, l = svc.SearchItems({'application': 'twake-desktop-ng', 'kind': 'oauth-account'})
print(len(u) + len(l))
PY
)
  check "le premier compte n'a pas été effacé (2 éléments)" "[ '$n' = 2 ]" "$n"
  out=$(twake-sync account show 2>&1); rc=$?
  check "sans --instance : refus de choisir" "[ $rc != 0 ] && grep -q 'several accounts' <<<'$out'" "$out"
  out=$(twake-sync --instance "$UI" account show 2>&1)
  check "--instance ui → compte ui" "grep -q '\"instance\":\"$UI\"' <<<'$out'" "$out"
  out=$(TWAKE_INSTANCE="$PE/" twake-sync account show 2>&1)
  check "TWAKE_INSTANCE perso (barre finale) → compte perso" "grep -q '\"instance\":\"$PE\"' <<<'$out'" "$out"
  out=$(twake-sync --instance "$UI" account save < /out/account-perso.json 2>&1); rc=$?
  check "compte perso refusé par le coffre de ui" "[ $rc != 0 ]" "$out"
  # Both services at once, each with its own data, cache and mount point.
  P=(--data-dir /tmp/kr2-data --cache-dir /tmp/kr2-cache)
  mkdir -p /tmp/kr2-mnt
  python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); a["access_token"]="expired.invalid.token"; print(json.dumps(a))' /out/account-perso.json | twake-sync --instance "$PE" account save >/dev/null
  twake-sync "${D[@]}" --instance "$UI" mount "$MNT" --poll 5 > /out/keyring-mount-ui.log 2>&1 &
  p1=$!
  twake-sync "${P[@]}" --instance "$PE" mount /tmp/kr2-mnt --poll 5 > /out/keyring-mount-perso.log 2>&1 &
  p2=$!
  for _ in $(seq 1 60); do [ -S /tmp/kr-data/twake-sync.sock ] && [ -S /tmp/kr2-data/twake-sync.sock ] && break; sleep 0.5; done
  check "deux services démarrés" "[ -S /tmp/kr-data/twake-sync.sock ] && [ -S /tmp/kr2-data/twake-sync.sock ]" "$(tail -2 /out/keyring-mount-perso.log)"
  check "les deux montages montrent leurs fichiers" "ls '$MNT/Projets' >/dev/null 2>&1 && ls /tmp/kr2-mnt/Projets >/dev/null 2>&1"
  s1=$(twake-sync "${D[@]}" rpc status 2>&1); s2=$(twake-sync "${P[@]}" rpc status 2>&1)
  check "status donne l'espace de chaque service" "grep -q '$UI' <<<'$s1' && grep -q '$PE' <<<'$s2'" "$s1 / $s2"
  check "jeton expiré de perso rafraîchi" "grep -q 'access token refreshed' /out/keyring-mount-perso.log"
  new=$(twake-sync --instance "$PE" account show --secrets | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')
  check "nouveau jeton écrit dans l'élément de perso" "[ -n '$new' ] && [ '$new' != expired.invalid.token ]"
  now=$(twake-sync --instance "$UI" account show --secrets | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')
  check "élément de ui inchangé" "[ '$now' = '$ui_tok' ]"
  kill -TERM $p1 $p2; wait $p1 $p2 2>/dev/null
  out=$(twake-sync --instance "$PE" account delete)
  check "delete --instance perso" "grep -q '\"deleted\":true' <<<'$out'" "$out"
  out=$(twake-sync account show 2>&1)
  check "ui reste seul, lisible sans --instance" "grep -q '\"instance\":\"$UI\"' <<<'$out'" "$out"
fi

echo "# Effacement"
out=$(twake-sync account delete)
check "account delete" "grep -q '\"deleted\":true' <<<'$out'" "$out"
out=$(twake-sync "${D[@]}" mount "$MNT" --wait-account 0 2>&1); rc=$?
check "sans compte : le montage refuse de démarrer, message clair" "[ $rc != 0 ] && grep -q 'no account in the secret store' <<<'$out'" "$out"
echo "keyring: $pass ok, $fail failed"
[ "$fail" = 0 ]
