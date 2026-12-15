#!/usr/bin/env bash
# Names across operating systems (ADR 019, twake-core `names`): Unicode normalization, case,
# Windows-only restrictions, names Linux cannot hold. Inside tdesk-e2e:22.04, against claire,
# in a temporary folder destroyed at the end. Run by `ONLY=names tests/core/run.sh`.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
API="python3 -I /tests/srvapi.py /out/token-claire.json"
D="--data-dir /out/nm-data --cache-dir /out/nm-cache"
MNT=/mnt/twake-names
DIR="tdesk-names-$(date +%s)"
LOG=/out/nm-mount.log
settle() {
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/nm-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
py() { python3 -c "$@"; }

DID=$($API mkdir "$DIR")
# Server side, as other clients would create them (a Mac sends NFD; Windows allows 255
# UTF-16 units, i.e. names longer than Linux's 255 bytes).
NFD=$(py 'print("Café du matin.txt")')
$API create "$DID" "$NFD" "nfd" > /dev/null
$API create "$DID" "Rapport.txt" "majuscule" > /dev/null
$API create "$DID" "rapport.txt" "minuscule" > /dev/null
$API create "$DID" "a:b?.txt" "windows" > /dev/null
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 30 > $LOG 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted" || { fail "mount"; cat $LOG; exit 1; }
M="$MNT/$DIR"

step "listing"
ls "$M" > /out/nm-ls.txt 2>&1 && pass "ls ok: $(wc -l < /out/nm-ls.txt) entries" || fail "ls: $(cat /out/nm-ls.txt)"

step "Unicode normalization (NFD from a Mac peer)"
py 'import os,sys; n=[x for x in os.listdir(sys.argv[1]) if x.startswith("Caf")][0]; sys.exit(0 if n==sys.argv[2] else 1)' "$M" "$NFD" \
  && pass "shown as on the server (NFD bytes)" || fail "listing changed the name"
[ "$(cat "$M/Café du matin.txt" 2>/dev/null)" = nfd ] && pass "opened under its NFC spelling (canonical lookup)" || fail "NFC lookup"
py 'import sys; open(sys.argv[1] + "/Résumé.txt", "w").write("créé en NFD")' "$M" && pass "local create with an NFD name" || fail "NFD create"
settle 20 || fail "settle"
$API ls "/$DIR" | grep -qx "Résumé.txt" && pass "sent to the server in NFC" || fail "server name: $($API ls "/$DIR" | tr '\n' '|')"
[ "$(cat "$M/Résumé.txt")" = "créé en NFD" ] && [ "$(py 'import sys; print(open(sys.argv[1] + "/Résumé.txt").read())' "$M")" = "créé en NFD" ] \
  && pass "reachable under both spellings" || fail "both spellings"
echo x 2>/out/nm-err.txt > "$M/Cafe$(py 'print("́")') du matin.txt" && [ "$($API ls "/$DIR" | grep -c "matin")" = 1 ] \
  && pass "writing under the other spelling updates the same file (no duplicate)" || fail "duplicate: $($API ls "/$DIR" | tr '\n' '|')"

step "case (Linux and the server are case-sensitive)"
[ "$(cat "$M/Rapport.txt")" = majuscule ] && [ "$(cat "$M/rapport.txt")" = minuscule ] && pass "Rapport.txt and rapport.txt: two files" || fail "case pair"
echo "local" > "$M/RAPPORT.txt" && pass "creating RAPPORT.txt allowed on Linux" || fail "RAPPORT.txt"
settle 20
twake-sync $D rpc activity '{"limit": 20}' | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; w=[a["data"] for a in r if a["kind"]=="name_warning" and a["data"]["name"]=="RAPPORT.txt"]; print("  ", w[:1]); sys.exit(0 if w and "case" in w[0]["reasons"] else 1)' \
  && pass "activity name_warning (case): Windows/macOS will show a suffix" || fail "no case warning"
mv "$M/RAPPORT.txt" "$M/Rapport-3.txt" && settle 20 && $API ls "/$DIR" | grep -qx "Rapport-3.txt" && pass "rename works" || fail "rename"
mv "$M/Rapport-3.txt" "$M/rapport-3.TXT" && settle 20 && $API ls "/$DIR" | grep -qx "rapport-3.TXT" && pass "case-only rename sent" || fail "case-only rename"

step "Windows-only restrictions are fine on Linux"
[ "$(cat "$M/a:b?.txt")" = windows ] && pass "server file a:b?.txt readable" || fail "a:b?.txt"
echo "x" > "$M/CON.txt" && echo "y" > "$M/fin." && settle 20
$API ls "/$DIR" | grep -qx "CON.txt" && $API ls "/$DIR" | grep -qx "fin." && pass "CON.txt and 'fin.' created on the server" || fail "windows names"
twake-sync $D rpc activity '{"limit": 30}' | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; w=[a["data"]["name"] for a in r if a["kind"]=="name_warning" and "windows" in a["data"]["reasons"]]; sys.exit(0 if "CON.txt" in w and "fin." in w else 1)' \
  && pass "activity name_warning (windows)" || fail "no windows warning"

# Names over 255 bytes (possible from Windows/macOS peers on object storage) cannot be created on
# this test stack (local file system storage: the server answers 500), nor can names with '/':
# the substitutes of `names::local_name` are covered by the unit tests.

step "cleanup"
kill -TERM $MPID; wait $MPID
$API destroy "$DID" > /dev/null
grep -E "ERROR" $LOG | cut -c1-200 | sed 's/^/  log: /' | head
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
