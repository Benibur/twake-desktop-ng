#!/usr/bin/env bash
# Write-path test, inside tdesk-e2e:22.04, against claire (writes allowed). See run.sh.
# A dedicated top-level folder is created through the API and destroyed at the end.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
D="--data-dir /out/w-data --cache-dir /out/w-cache"
MNT=/mnt/twake-w
API="python3 -I /tests/srvapi.py /out/token-claire.json"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
md5b64() { python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1"; }
jget() { python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$1" "$2"; }
wait_log() { # wait_log <pattern> <count> <timeout_s>
  for _ in $(seq 1 $(($3 * 2))); do [ "$(grep -c "$1" /out/w-mount.log)" -ge "$2" ] && return 0; sleep 0.5; done; return 1; }

DIR="tdesk-core-test-$(date +%s)"
step "setup: folder /$DIR on claire (API)"
DIR_ID=$($API mkdir "$DIR") || { echo "cannot create test folder"; exit 1; }
echo "dir id: $DIR_ID"
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
# --poll 0: no background pull, so that the conflict test controls when the server change is seen.
twake-sync $D mount $MNT --poll 0 > /out/w-mount.log 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted read-write: $(grep $MNT /proc/mounts)" || { fail "mount"; cat /out/w-mount.log; exit 1; }
F="$MNT/$DIR/note.txt"

step "create a file in the mount"
printf 'Bonjour depuis Twake Desktop NG\n' > "$F" && pass "created $F" || fail "create"
echo "xattr right after close: id=$(getfattr --only-values -n user.twake.id "$F")"
wait_log "ops: uploaded" 1 15 && pass "upload done" || fail "no upload"
m=$($API meta "/$DIR/note.txt") || m='{}'
echo "server: $m"
[ "$(jget "$m" md5)" = "$(md5b64 "$F")" ] && pass "server md5 == local md5 ($(jget "$m" md5))" || fail "server md5"
[ "$(getfattr --only-values -n user.twake.id "$F")" = "$(jget "$m" id)" ] && pass "tmp id replaced by server id $(jget "$m" id)" || fail "id"
echo "state: $(getfattr --only-values -n user.twake.state "$F"), rev: $(getfattr --only-values -n user.twake.rev "$F")"

step "modify it (append) -> PUT with If-Match"
REV1=$(jget "$m" rev)
printf 'Deuxième ligne\n' >> "$F" || fail "append"
wait_log "ops: uploaded" 2 15 && pass "second upload done" || fail "no second upload"
m=$($API meta "/$DIR/note.txt"); echo "server: $m"
[ "$(jget "$m" md5)" = "$(md5b64 "$F")" ] && [ "$(jget "$m" rev)" != "$REV1" ] \
  && pass "server content updated: rev $REV1 -> $(jget "$m" rev), md5 ok" || fail "update"
$API content "$(jget "$m" id)"

step "concurrent change: server modified, then local edit on the stale base -> conflict copy"
FID=$(jget "$m" id)
$API put "$FID" $'Version modifiée sur le serveur\n' > /dev/null && pass "server-side change via API"
printf 'Modif locale sur base périmée\n' >> "$F"
COPY="note (conflit Claire $(date -u +%F)).txt"
wait_log "content conflict" 1 15 && pass "content conflict detected" || fail "no conflict"
wait_log "ops: uploaded" 3 15 && pass "conflict copy uploaded" || fail "conflict copy not uploaded"
srvc=$($API content "$FID"); echo "server content: $srvc"
[ "$srvc" = "Version modifiée sur le serveur" ] && pass "server version not overwritten (keeps the name)" || fail "server content"
sleep 1.5  # kernel attribute cache (TTL 1 s)
[ "$(cat "$F")" = "Version modifiée sur le serveur" ] && pass "local note.txt now shows the server version" || fail "local original: $(cat "$F")"
grep -q "Modif locale" "$MNT/$DIR/$COPY" && pass "local version kept as \"$COPY\"" || fail "local version lost"
cm=$($API meta "/$DIR/$COPY") || cm='{}'
[ "$(jget "$cm" md5)" = "$(md5b64 "$MNT/$DIR/$COPY")" ] && pass "server: conflict copy uploaded as a new file" || fail "server copy"
[ "$(getfattr --only-values -n user.twake.state "$MNT/$DIR/$COPY")" = conflict ] && pass "xattr state of the copy: conflict" || fail "copy state"
twake-sync $D conflicts | tee /out/w-conflicts.txt
grep -q "\"copy_name\":\"$COPY\"" /out/w-conflicts.txt && pass "conflict recorded" || fail "conflict not recorded"

step "offline: create a file while eth0 is down, replay when back"
DEF4=$(ip route show default)
ip link set eth0 down
G="$MNT/$DIR/hors-ligne.txt"
printf 'Écrit hors ligne\n' > "$G" && pass "created offline" || fail "offline create"
sleep 2
twake-sync $D ops | tee /out/w-ops-offline.txt
grep -q 'hors-ligne\|"state":"pending"' /out/w-ops-offline.txt && pass "upload queued (pending)" || fail "not queued"
cat "$G" && pass "readable locally while offline"
ip link set eth0 up; [ -n "$DEF4" ] && ip route replace $DEF4
t0=$(date +%s)
wait_log "ops: uploaded" 4 40 && pass "replayed $(( $(date +%s) - t0 ))s after reconnection" || fail "no replay"
m=$($API meta "/$DIR/hors-ligne.txt") || m='{}'; echo "server: $m"
[ "$(jget "$m" md5)" = "$(md5b64 "$G")" ] && pass "server has the offline file (md5 ok)" || fail "offline file on server"

step "close-to-open: a new file is readable in full by another process right after the writer's close"
# The content used to be committed on FUSE release, which the kernel sends after close() returns: a reader
# opening the file at once could see it empty (flaky e2e apps [views], 2026-12-17). Now committed on flush.
head -c $((64 * 1024 * 1024)) /dev/urandom > /out/w-big.bin
want=$(md5b64 /out/w-big.bin); bad=0
for i in 1 2 3 4 5; do
  cp /out/w-big.bin "$MNT/$DIR/gros-$i.bin"   # cp closes, then another process reads at once
  got=$(md5b64 "$MNT/$DIR/gros-$i.bin"); sz=$(stat -c %s "$MNT/$DIR/gros-$i.bin")
  [ "$got" = "$want" ] || { bad=$((bad + 1)); echo "  gros-$i.bin: size $sz, md5 $got (want $want)"; }
done
[ $bad = 0 ] && pass "5 × 64 MiB read back at once, md5 identical" || fail "$bad/5 read back with other content"
rm -f /out/w-big.bin

step "cleanup"
kill -TERM $MPID; wait $MPID
mountpoint -q $MNT && fail "still mounted" || pass "unmounted"
$API destroy "$DIR_ID" && pass "test folder destroyed on claire"
grep -E "uploaded|conflict|queued|offline" /out/w-mount.log | cut -c1-220 | sed 's/^/  log: /'
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
