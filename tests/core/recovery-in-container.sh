#!/usr/bin/env bash
# Nothing lost after a crash (ADR 021, twake-core `recovery`): the pending folder is reconciled
# with the ops when the mount starts. Inside tdesk-e2e:22.04, against claire.
# Run by `ONLY=recovery tests/core/run.sh`.
#  1. files open for writing when the service is killed (-9): a new file keeps its content in
#     place (uploaded under its name); an existing file modified but never closed is recovered
#     into « Récupérés » (its server version is not replaced by a possibly partial write); a
#     file opened for writing but unchanged: leftover removed;
#  2. a queued upload whose content file was removed by hand: dropped, `upload_lost` activity,
#     the item back to the server version (no op stuck forever).
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
API="python3 -I /tests/srvapi.py /out/token-claire.json"
D="--data-dir /out/rc-data --cache-dir /out/rc-cache"
MNT=/mnt/twake-rc
DIR="tdesk-recovery-$(date +%s)"
REC="Récupérés"
settle() {
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/rc-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
start() {
  twake-sync $D mount $MNT --poll 30 > "/out/rc-mount-$1.log" 2>&1 &
  MPID=$!
  for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
  mountpoint -q $MNT || { fail "mount $1"; cat "/out/rc-mount-$1.log"; }
}
$API exists "/$REC" && $API destroy "$($API meta "/$REC" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')" > /dev/null
DID=$($API mkdir "$DIR")
$API create "$DID" "existant.txt" "contenu du serveur" > /dev/null
$API create "$DID" "intact.txt" "intact" > /dev/null
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT

step "crash while files are open for writing"
start 1
settle 20
cat "$MNT/$DIR/existant.txt" "$MNT/$DIR/intact.txt" > /dev/null
python3 - "$MNT/$DIR" > /out/rc-writer.log 2>&1 <<'EOF' &
import os, sys, time
d = sys.argv[1]
a = open(os.path.join(d, "rapport.txt"), "w")       # new file
a.write("texte jamais enregistré\n"); a.flush()
e = open(os.path.join(d, "existant.txt"), "r+")    # existing file, modified
e.write("modifié"); e.flush()
b = open(os.path.join(d, "intact.txt"), "r+")      # opened for writing, nothing changed
print("open", flush=True)
time.sleep(600)
EOF
WPID=$!
for _ in $(seq 1 40); do grep -q open /out/rc-writer.log && break; sleep 0.1; done
ls /out/rc-data/pending/ > /out/rc-pending-before.txt
[ "$(wc -l < /out/rc-pending-before.txt)" -ge 3 ] && pass "work files in the pending folder: $(tr '\n' ' ' < /out/rc-pending-before.txt)" || fail "pending: $(cat /out/rc-pending-before.txt)"
kill -9 $MPID; wait $MPID 2>/dev/null
fusermount3 -u -z $MNT; kill $WPID 2>/dev/null; wait $WPID 2>/dev/null
pass "service killed (-9) with both files open"

step "restart: the pending folder is reconciled"
start 2
grep -q "pending folder reconciled" /out/rc-mount-2.log && pass "log: $(grep -o 'removed: [0-9]*, recovered: [0-9]*, lost: [0-9]*' /out/rc-mount-2.log)" || fail "no reconciliation: $(grep -i pending /out/rc-mount-2.log)"
settle 30 || fail "settle"
R=$($API ls "/$REC" 2>/dev/null)
echo "  server /$REC: $R"
cid() { $API meta "$1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])'; }
[ "$($API content "$(cid "/$DIR/rapport.txt")")" = "texte jamais enregistré" ] && pass "new file: content kept in place and uploaded" || fail "rapport.txt"
NAME=$(echo "$R" | grep '^existant (récupéré ')
[ -n "$NAME" ] && [ "$($API content "$(cid "/$REC/$NAME")" | head -c 8)" = "modifié" ] \
  && pass "modified existing file: recovered into « $REC » ($NAME)" || fail "not recovered"
[ "$($API content "$(cid "/$DIR/existant.txt")")" = "contenu du serveur" ] && pass "its server version untouched" || fail "server version changed"
! echo "$R" | grep -q intact && pass "unchanged leftover not recovered (removed)" || fail "unchanged file recovered"
[ -z "$(ls /out/rc-data/pending/)" ] && pass "pending folder empty" || fail "pending: $(ls /out/rc-data/pending/)"
twake-sync $D rpc activity '{"limit": 20}' | grep -q '"recovered"' && pass "activity: recovered" || fail "no activity"

step "queued upload whose content file was removed"
DEF4=$(ip route show default)
ip link set eth0 down
echo "jamais envoyé" > "$MNT/$DIR/perdu.txt"
sleep 1
P=$(twake-sync $D ops | python3 -c 'import json,sys; [print(json.loads(l)["path"]) for l in sys.stdin if l.strip() and json.loads(l)["kind"]=="upload"]' | head -1)
[ -n "$P" ] && pass "upload queued offline ($(basename "$P"))" || fail "no upload queued: $(twake-sync $D ops)"
kill -TERM $MPID; wait $MPID
rm -f "$P"
ip link set eth0 up; [ -n "$DEF4" ] && ip route replace $DEF4
start 3
grep -q "content of a queued upload is gone" /out/rc-mount-3.log && pass "log: dropped" || fail "not detected"
settle 30 && pass "up to date (nothing stuck)" || fail "stuck: $(twake-sync $D ops --all)"
twake-sync $D rpc activity '{"limit": 20}' | grep -q '"upload_lost"' && pass "activity: upload_lost" || fail "no upload_lost"
[ ! -e "$MNT/$DIR/perdu.txt" ] && pass "the never-sent item is gone (nothing to keep)" || fail "perdu.txt still listed"

step "cleanup"
kill -TERM $MPID; wait $MPID
$API destroy "$DID" > /dev/null
$API destroy "$($API meta "/$REC" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')" > /dev/null
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
