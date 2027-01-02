#!/usr/bin/env bash
# Lot 5: pinning (eager download, refresh on remote change, inherited), LRU eviction with a size
# limit, pending content never evicted, xattr states, JSON-RPC API (status, activity with the
# offline-read event, ops, pause/resume, settings, subscribe, errors), fast offline detection.
# Inside tdesk-e2e:22.04, against claire, in a dedicated top-level folder destroyed at the end.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
D="--data-dir /out/k-data --cache-dir /out/k-cache"
MNT=/mnt/twake-k
LOG=/out/k-mount.log
API="python3 -I /tests/srvapi.py /out/token-claire.json"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
jget() { python3 -c 'import json,sys; v=json.loads(sys.argv[1]); [v := v[int(k) if k.isdigit() else k] for k in sys.argv[2].split(".")]; print(v)' "$1" "$2"; }
xstate() { getfattr --absolute-names --only-values -n user.twake.state "$1" 2>/dev/null; }
rpc() { twake-sync $D rpc "$@"; }
rget() { local p="${3:-}"; [ -n "$p" ] || p='{}'; rpc "$1" "$p" | python3 -c 'import json,sys; v=json.load(sys.stdin)["result"]; [v := v[k] for k in sys.argv[1].split(".")]; print(v)' "$2"; }
wait_state() { # wait_state <file> <state> <timeout_s>
  for _ in $(seq 1 $(($3 * 4))); do [ "$(xstate "$1")" = "$2" ] && return 0; sleep 0.25; done; return 1; }
settle() {
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/k-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
blob() { python3 -c 'import sys; print((sys.argv[1] * 40000)[:40000])' "$1"; }  # 40 kB text
DEF4=""
net_down() { DEF4=$(ip route show default); ip link set eth0 down; }
net_up() { ip link set eth0 up; [ -n "$DEF4" ] && ip route replace $DEF4; }

DIR="tdesk-k-test-$(date +%s)"
step "setup: /$DIR on claire: P/ (3 files) and U1..U4, 40 kB each, created through the API"
DIR_ID=$($API mkdir "$DIR") || { echo "cannot create test folder"; exit 1; }
P_ID=$(python3 -I - "$DIR_ID" <<'EOF'
import json, subprocess, sys
tok = json.load(open("/out/token-claire.json"))
import urllib.request, urllib.parse
req = urllib.request.Request(tok["instance"] + "/files/" + sys.argv[1] + "?Type=directory&Name=P", method="POST",
                             headers={"Authorization": "Bearer " + tok["access_token"]})
print(json.load(urllib.request.urlopen(req))["data"]["id"])
EOF
)
for i in 1 2 3; do $API create "$P_ID" "p$i.txt" "$(blob "p$i ")" > /dev/null; done
for i in 1 2 3 4; do $API create "$DIR_ID" "U$i.txt" "$(blob "U$i ")" > /dev/null; done
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 30 > $LOG 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted" || { fail "mount"; cat $LOG; exit 1; }
R="$MNT/$DIR"
settle 20
[ "$(xstate "$R/U1.txt")" = online ] && [ "$(xstate "$R/P/p1.txt")" = online ] && pass "state online before any read" || fail "initial states"
for _ in $(seq 1 40); do st=$(rget status state); [ "$st" = up_to_date ] && break; sleep 0.25; done  # a new round may have just begun
[ "$st" = up_to_date ] && pass "rpc status: up_to_date" || fail "status $(rpc status)"

step "pin a folder: eager download of everything below, inherited, state pinned"
twake-sync $D pin "$R/P" | grep -q '"pinned":true' && pass "twake-sync pin (CLI -> API)" || fail "pin"
ok=1; for i in 1 2 3; do wait_state "$R/P/p$i.txt" pinned 15 || ok=0; done
[ $ok = 1 ] && pass "P/p1..p3 pinned and downloaded without being read" || fail "not all pinned: $(xstate "$R/P/p1.txt") $(xstate "$R/P/p2.txt")"
[ "$(xstate "$R/P")" = pinned ] && pass "folder state pinned" || fail "folder state $(xstate "$R/P")"
[ "$(rget status pinned_files)" = 3 ] && pass "status: pinned_files = 3" || fail "pinned_files"
$API create "$P_ID" "p4.txt" "$(blob "p4 ")" > /dev/null
wait_state "$R/P/p4.txt" pinned 15 && pass "new file in a pinned folder downloaded at once (inherited)" || fail "p4: $(xstate "$R/P/p4.txt")"

step "pinned file changed on the server -> refreshed automatically"
P1_ID=$(getfattr --absolute-names --only-values -n user.twake.id "$R/P/p1.txt")
$API put "$P1_ID" "$(blob "p1 v2 ")" > /dev/null
for _ in $(seq 1 40); do [ "$(grep -c 'pinned contents downloaded' $LOG)" -ge 3 ] && break; sleep 0.25; done
wait_state "$R/P/p1.txt" pinned 10
net_down; sleep 0.3
head -c 12 "$R/P/p1.txt" | grep -q "p1 v2" && pass "offline: p1.txt has the new server version (refreshed without a read)" || fail "p1 not refreshed: $(head -c 12 "$R/P/p1.txt")"

step "offline (rtnetlink): status offline at once, read of a non-downloaded file -> EIO at once + activity event"
[ "$(rget status state)" = offline ] && pass "rpc status: offline" || fail "status $(rget status state)"
t=$(date +%s.%N); cat "$R/U3.txt" > /dev/null 2>&1; rc=$?; el=$(python3 -c "print(f'{$(date +%s.%N) - $t:.3f}')")
[ $rc -ne 0 ] && python3 -c "import sys; sys.exit(0 if $el < 0.5 else 1)" && pass "EIO in ${el}s (was 8 s before netwatch)" || fail "read: rc=$rc in ${el}s"
rpc activity '{"limit":10}' > /out/k-act.json
python3 -c 'import json,sys; a=json.load(open("/out/k-act.json"))["result"]; e=[x for x in a if x["kind"]=="offline_read"]; sys.exit(0 if e and e[0]["data"]["path"].endswith("/U3.txt") else 1)' \
  && pass "activity: offline_read event {path: .../U3.txt} for the UI notification" || fail "no offline_read event: $(head -c 300 /out/k-act.json)"

step "pending content is never evicted"
printf 'modifié hors ligne\n' > "$R/U2.txt" && pass "offline overwrite of U2.txt" || fail "offline write"
[ "$(xstate "$R/U2.txt")" = pending ] && pass "state pending" || fail "state $(xstate "$R/U2.txt")"
rpc settings.set '{"cache_limit_bytes": 0}' > /dev/null
[ "$(cat "$R/U2.txt")" = "modifié hors ligne" ] && pass "cache limit 0: pending U2 still readable" || fail "pending content lost"
[ "$(ls /out/k-data/pending | wc -l)" -ge 1 ] && pass "content in the pending folder ($(ls /out/k-data/pending | wc -l) file)" || fail "pending folder empty"
[ "$(xstate "$R/P/p2.txt")" = pinned ] && pass "cache limit 0: pinned contents kept" || fail "pinned evicted"
net_up
settle 30 && pass "back online: queue empty" || fail "not settled after reconnection"
[ "$($API content "$(getfattr --absolute-names --only-values -n user.twake.id "$R/U2.txt")")" = "modifié hors ligne" ] && pass "U2 uploaded" || fail "U2 not uploaded"
[ "$(ls /out/k-data/pending | wc -l)" = 0 ] && pass "pending folder empty after upload" || fail "pending not empty"

step "LRU eviction with a size limit (100 kB)"
rpc settings.set '{"cache_limit_bytes": 100000}' | grep -q '"cache_limit_bytes":100000' && pass "settings.set cache_limit_bytes" || fail "settings.set"
[ "$(rget settings.get cache_limit_bytes)" = 100000 ] && pass "settings.get" || fail "settings.get"
twake-sync $D unpin "$R/P" > /dev/null
for f in U1 U3 U4; do cat "$R/$f.txt" > /dev/null; sleep 1.1; done   # distinct last-access seconds
[ "$(xstate "$R/U4.txt")" = cached ] && [ "$(xstate "$R/U1.txt")" = online ] && pass "after reading U1, U3, U4: U4 cached, U1 evicted (least recently used)" \
  || fail "states U1=$(xstate "$R/U1.txt") U3=$(xstate "$R/U3.txt") U4=$(xstate "$R/U4.txt")"
used=$(rget status cache_bytes)
[ "$used" -le 100000 ] && pass "cache within the limit ($used bytes)" || fail "cache $used > limit"
rpc settings.set '{"cache_limit_bytes": 10000000000}' > /dev/null

step "pause / resume (API)"
rpc pause | grep -q '"paused":true' && pass "pause" || fail "pause"
sleep 0.5
[ "$(rget status state)" = paused ] && pass "status: paused" || fail "status $(rget status state)"
printf 'pendant la pause\n' > "$R/pause.txt"; sleep 2
! $API exists "/$DIR/pause.txt" && pass "nothing sent while paused" || fail "sent while paused"
rpc ops.list | grep -q '"item_path":"/'"$DIR"'/pause.txt"' && pass "ops.list shows the queued upload" || fail "ops.list"
rpc resume > /dev/null
settle 20 && $API exists "/$DIR/pause.txt" && pass "resume: sent" || fail "not sent after resume"

step "subscribe (events pushed by the API) and errors"
( timeout 4 twake-sync $D rpc subscribe --follow > /out/k-sub.txt 2>&1 & )
sleep 1; twake-sync $D pin "$R/U4.txt" > /dev/null; sleep 2
grep -q '"type":"activity"' /out/k-sub.txt && grep -q '"kind":"pin"' /out/k-sub.txt && pass "subscribe: activity event pushed" || fail "no pushed event: $(head -c 300 /out/k-sub.txt)"
grep -q '"type":"status"' /out/k-sub.txt && pass "subscribe: status event pushed" || fail "no status event"
out=$(rpc nope 2>/dev/null); grep -q '"code":-32601' <<<"$out" && pass "unknown method -> -32601" || fail "error code"

step "cleanup"
kill -TERM $MPID; wait $MPID
mountpoint -q $MNT && fail "still mounted" || pass "unmounted"
[ ! -e /out/k-data/twake-sync.sock ] && pass "socket removed" || fail "socket left"
$API destroy "$DIR_ID" > /dev/null && pass "test folder destroyed on claire"
grep -E "WARN|ERROR" $LOG | cut -c1-200 | sed 's/^/  log: /' | head -20
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
