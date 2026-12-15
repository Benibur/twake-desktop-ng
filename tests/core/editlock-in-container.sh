#!/usr/bin/env bash
# Office editor <-> sync service (ADR 016, Ben's decisions B.3, B.4, F.3 of 2026-12-15):
# - item.info {local_path | path | id} on Linux (what the editor used getfattr for);
# - edit lock edit.begin / edit.end: a server change to a file open in the local editor is held
#   back (the mount keeps the version the editor opened), applied at edit.end, when the RPC
#   connection that took the lock closes, or when its lease expires;
# - lock + local save (preference "always local"): the server change is NOT overwritten, our
#   version becomes the conflict copy;
# - cache.keep_fresh: a new server version of a recently edited document is downloaded into the
#   cache at once (state "cached" without any read), other files keep the normal rules.
# Inside tdesk-e2e:22.04, against claire, in a dedicated top-level folder destroyed at the end.
# Run: ONLY=editlock tests/core/run.sh
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
D="--data-dir /out/l-data --cache-dir /out/l-cache"
SOCK=/out/l-data/twake-sync.sock
MNT=/mnt/twake-l
LOG=/out/l-mount.log
API="python3 -I /tests/srvapi.py /out/token-claire.json"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
jget() { python3 -c 'import json,sys; v=json.loads(sys.argv[1]); [v := v[int(k) if k.isdigit() else k] for k in sys.argv[2].split(".")]; print(v)' "$1" "$2"; }
xget() { getfattr --absolute-names --only-values -n "user.twake.$2" "$1" 2>/dev/null; }
rpc() { twake-sync $D rpc "$@"; }
info() { rpc item.info "{\"local_path\": \"$1\"}"; }
iget() { jget "$(info "$1")" "result.$2"; }
settle() { # settle <timeout_s>: engine up to date with an empty queue, after now
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/l-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
wait_until() { # wait_until <timeout_s> <command...>
  local n=$(($1 * 4)); shift
  for _ in $(seq 1 $n); do "$@" && return 0; sleep 0.25; done; return 1; }
# A persistent RPC connection (the editor's): LK_IN / LK_OUT.
open_conn() { coproc LK { python3 -u -I /tests/rpcconn.py $SOCK; }; LK_PID=$LK_PID; }
conn() { echo "$*" >&"${LK[1]}"; local r; read -r -t 10 r <&"${LK[0]}"; echo "$r"; }
close_conn() { eval "exec ${LK[1]}>&-"; wait "$LK_PID" 2>/dev/null; }
held() { [ "$(iget "$1" held_rev)" != None ]; }
state_is() { [ "$(xget "$1" state)" = "$2" ]; }
TODAY=$(date -u +%F)

DIR="tdesk-l-test-$(date +%s)"
step "setup: /$DIR on claire, mount (polling every second, no realtime)"
DIR_ID=$($API mkdir "$DIR") || { echo "cannot create test folder"; exit 1; }
for f in a b c d k n; do $API create "$DIR_ID" "$f.docx" "version 1 de $f" > /dev/null; done
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 1 --no-realtime > $LOG 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted" || { fail "mount"; cat $LOG; exit 1; }
R="$MNT/$DIR"
for f in a b c d k n; do cat "$R/$f.docx" > /dev/null; done   # in the cache (available offline)
settle 20 || true

step "item.info on Linux (replaces getfattr for the editor)"
I=$(info "$R/a.docx")
[ "$(jget "$I" result.id)" = "$(xget "$R/a.docx" id)" ] && [ "$(jget "$I" result.rev)" = "$(xget "$R/a.docx" rev)" ] \
  && pass "item.info {local_path} = xattrs id/rev ($(jget "$I" result.id))" || fail "item.info: $I"
[ "$(jget "$I" result.state)" = cached ] && [ "$(jget "$I" result.state)" = "$(xget "$R/a.docx" state)" ] && pass "state cached (= user.twake.state)" || fail "state $(jget "$I" result.state)"
[ "$(jget "$I" result.local_path)" = "$R/a.docx" ] && [ "$(jget "$I" result.path)" = "/$DIR/a.docx" ] && pass "local_path and drive path" || fail "paths: $I"
AID=$(jget "$I" result.id)
[ "$(jget "$(rpc item.info "{\"id\": \"$AID\"}")" result.path)" = "/$DIR/a.docx" ] && pass "item.info {id}" || fail "item.info id"
o=$(rpc item.info "{\"local_path\": \"/tmp/x.docx\"}"); grep -q '"code":-32004' <<<"$o" && pass "outside the mount -> -32004" || fail "outside the mount: $o"

step "edit lock: a server change is held back while the file is open in the editor"
open_conn
r=$(conn edit.begin "{\"local_path\": \"$R/a.docx\", \"lease_s\": 60}")
[ "$(jget "$r" result.locked)" = True ] && pass "edit.begin (lease $(jget "$r" result.lease_s | cut -c1-4) s)" || fail "edit.begin: $r"
REV0=$(xget "$R/a.docx" rev)
$API put "$AID" "version serveur de a" > /dev/null
wait_until 15 held "$R/a.docx" && pass "server change seen and held (held_rev $(iget "$R/a.docx" held_rev))" || fail "not held: $(info "$R/a.docx")"
sleep 2
[ "$(cat "$R/a.docx")" = "version 1 de a" ] && [ "$(xget "$R/a.docx" rev)" = "$REV0" ] && pass "the mount keeps the version the editor opened" || fail "replaced under the editor: $(cat "$R/a.docx")"
[ "$(jget "$(rpc status)" result.edit_locks)" = 1 ] && pass "status.edit_locks = 1" || fail "status edit_locks"
r=$(conn edit.end "{\"id\": \"$AID\"}")
[ "$(jget "$r" result.released)" = True ] && pass "edit.end (held_rev $(jget "$r" result.held_rev))" || fail "edit.end: $r"
wait_until 15 grep -qx "version serveur de a" "$R/a.docx" && pass "after edit.end: server version applied in the mount" || fail "not applied: $(cat "$R/a.docx")"
[ "$(iget "$R/a.docx" held_rev)" = None ] && pass "nothing held any more" || fail "still held"

step "the lock does not outlive the editor: connection closed"
BID=$(iget "$R/b.docx" id)
r=$(conn edit.begin "{\"id\": \"$BID\"}")
$API put "$BID" "version serveur de b" > /dev/null
wait_until 15 held "$R/b.docx" && pass "held while the connection is open" || fail "not held"
close_conn
wait_until 15 grep -qx "version serveur de b" "$R/b.docx" && pass "connection closed (editor gone) -> lock released, server version applied" || fail "b: $(cat "$R/b.docx")"

step "the lock does not outlive the editor: lease not renewed"
CID=$(iget "$R/c.docx" id)
open_conn
r=$(conn edit.begin "{\"id\": \"$CID\", \"lease_s\": 4}")
$API put "$CID" "version serveur de c" > /dev/null
sleep 2
[ "$(cat "$R/c.docx")" = "version 1 de c" ] && pass "held during the lease" || fail "c replaced during the lease"
wait_until 15 grep -qx "version serveur de c" "$R/c.docx" && pass "lease expired (connection still open) -> server version applied" || fail "c: $(cat "$R/c.docx")"
r=$(conn edit.begin "{\"id\": \"$CID\", \"lease_s\": 4}")
sleep 3
r=$(conn edit.begin "{\"id\": \"$CID\", \"lease_s\": 4}")
sleep 3
[ -n "$(jget "$(info "$R/c.docx")" result.edit_lock | grep -v None)" ] && pass "renewed lease still valid after 6 s" || fail "renewal"
conn edit.end "{\"id\": \"$CID\"}" > /dev/null

step "edit lock + local save (always local): server change -> our version in the conflict copy, nothing overwritten"
DID=$(iget "$R/d.docx" id)
r=$(conn edit.begin "{\"id\": \"$DID\"}")
$API put "$DID" "version serveur de d" > /dev/null
wait_until 15 held "$R/d.docx" || fail "d not held"
printf 'version locale de d' > "$R/d.docx"   # the editor's Ctrl+S
settle 30 || fail "settle"
COPY="d (conflit Claire $TODAY).docx"
sleep 1.2
[ "$(cat "$R/d.docx")" = "version serveur de d" ] && pass "d.docx = server version (not overwritten)" || fail "d.docx = $(cat "$R/d.docx")"
[ "$(cat "$R/$COPY" 2>/dev/null)" = "version locale de d" ] && pass "\"$COPY\" = our version" || fail "copy: $(ls "$R")"
[ "$($API content "$DID")" = "version serveur de d" ] && pass "server keeps the other version" || fail "server d = $($API content "$DID")"
conn edit.end "{\"id\": \"$DID\"}" > /dev/null
close_conn

step "keep fresh: a new server version of a recently edited document is downloaded at once"
KID=$(iget "$R/k.docx" id); NID=$(iget "$R/n.docx" id)
r=$(rpc cache.keep_fresh "{\"local_path\": \"$R/k.docx\", \"duration_s\": 3600}")
[ "$(jget "$r" result.id)" = "$KID" ] && pass "cache.keep_fresh (until $(jget "$r" result.until | cut -d. -f1))" || fail "keep_fresh: $r"
KREV=$($API put "$KID" "version enregistrée par le Document Server" > /dev/null; jget "$($API info "$KID")" rev)
NREV=$($API put "$NID" "autre version serveur" > /dev/null; jget "$($API info "$NID")" rev)
rev_is() { [ "$(iget "$1" rev)" = "$2" ]; }
wait_until 20 rev_is "$R/k.docx" "$KREV" && wait_until 20 rev_is "$R/n.docx" "$NREV" || fail "new versions not pulled"
wait_until 20 state_is "$R/k.docx" cached && pass "k.docx: new version pulled and downloaded into the cache without any read (state cached)" || fail "k state $(xget "$R/k.docx" state)"
[ "$(xget "$R/n.docx" state)" = online ] && pass "n.docx (no mark): normal rules, the stale copy is not refreshed (state online)" || fail "n state $(xget "$R/n.docx" state)"
kc=$(cat /out/l-cache/"$KID"/* 2>/dev/null)
[ "$kc" = "version enregistrée par le Document Server" ] && pass "cache content = the new version" || fail "cache content: $(ls /out/l-cache/"$KID"/) '$kc'"
rpc cache.evict "{\"local_path\": \"$R/k.docx\"}" > /dev/null
[ "$(iget "$R/k.docx" keep_fresh_until)" = None ] && pass "cache.evict removes the mark" || fail "mark kept after evict"

step "cleanup"
kill -TERM $MPID; wait $MPID
mountpoint -q $MNT && fail "still mounted" || pass "unmounted"
$API destroy "$DIR_ID" > /dev/null && pass "test folder destroyed on claire"
grep -E "WARN|ERROR" $LOG | cut -c1-220 | sed 's/^/  log: /' | head -30
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
