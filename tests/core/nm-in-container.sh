#!/usr/bin/env bash
# Lot 5: offline detection through NetworkManager (D-Bus), with a mock NetworkManager on a private
# bus (DBUS_SYSTEM_BUS_ADDRESS). The container's link stays UP: only NetworkManager says
# "disconnected", so a refused read proves the D-Bus path (rtnetlink would see nothing).
# Then the Metered property (PropertiesChanged): pinned contents are not prefetched on a metered
# connection, and are once it is not metered any more.
# Inside tdesk-e2e:22.04, against claire (read only).
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
D="--data-dir /out/n-data --cache-dir /out/n-cache"
MNT=/mnt/twake-n
LOG=/out/n-mount.log
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
state() { twake-sync $D rpc status | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["state"])'; }

step "setup: private bus + NetworkManager mock (state 70 = connected)"
command -v gdbus > /dev/null || { apt-get update -qq > /dev/null 2>&1; apt-get install -y -qq libglib2.0-bin > /dev/null 2>&1; }
command -v gdbus > /dev/null && pass "gdbus available" || { fail "gdbus missing"; exit 1; }
dbus-daemon --session --fork --print-address=3 3> /out/n-bus.addr
export DBUS_SYSTEM_BUS_ADDRESS="$(head -1 /out/n-bus.addr)"
echo 70 > /out/n-state; echo 0 > /out/n-state.metered
python3 /tests/nm_mock.py "$DBUS_SYSTEM_BUS_ADDRESS" /out/n-state > /out/n-mock.log 2>&1 &
for _ in $(seq 1 40); do grep -q ready /out/n-mock.log && break; sleep 0.1; done
gdbus call --system --dest org.freedesktop.NetworkManager --object-path /org/freedesktop/NetworkManager \
  --method org.freedesktop.DBus.Properties.Get org.freedesktop.NetworkManager State | grep -q 70 && pass "mock answers State = 70" || fail "mock"
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 30 --read-only > $LOG 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted" || { fail "mount"; cat $LOG; exit 1; }
for _ in $(seq 1 40); do grep -q "watching NetworkManager" $LOG && break; sleep 0.1; done
grep -q "watching NetworkManager" $LOG && pass "netwatch subscribed to NetworkManager" || fail "not watching NM"
for _ in $(seq 1 40); do [ "$(state)" = up_to_date ] && break; sleep 0.25; done
[ "$(state)" = up_to_date ] && pass "status up_to_date" || fail "status $(state)"
FILE=$(find $MNT/Documents -type f -size +1k | head -1)

step "NetworkManager says disconnected (link still up)"
t=$(date +%s.%N); echo 20 > /out/n-state
for _ in $(seq 1 40); do [ "$(state)" = offline ] && break; sleep 0.05; done
el=$(python3 -c "print(f'{$(date +%s.%N) - $t:.2f}')")
[ "$(state)" = offline ] && pass "status offline ${el}s after StateChanged(20)" || fail "status $(state)"
ip link show eth0 | grep -q "state UP" && pass "eth0 still up (only NetworkManager knows)" || fail "eth0 down?"
t=$(date +%s.%N); cat "$FILE" > /dev/null 2>&1; rc=$?; el=$(python3 -c "print(f'{$(date +%s.%N) - $t:.3f}')")
[ $rc -ne 0 ] && pass "read of a non-downloaded file refused at once (${el}s, EIO)" || fail "read succeeded"

step "NetworkManager connected again"
echo 70 > /out/n-state
for _ in $(seq 1 40); do [ "$(state)" = up_to_date ] && break; sleep 0.25; done
[ "$(state)" = up_to_date ] && pass "status back to up_to_date" || fail "status $(state)"
cat "$FILE" > /dev/null && pass "read works again" || fail "read after reconnection"

step "metered connection: no background prefetch of pinned contents"
echo 1 > /out/n-state.metered
for _ in $(seq 1 40); do grep -q "metered connection changed" $LOG && break; sleep 0.1; done
grep -q "metered connection changed metered=true" $LOG && pass "Metered = yes seen (PropertiesChanged)" || fail "metered not seen: $(grep -i meter $LOG)"
PIN=""
for f in "$MNT"/Documents/*; do [ "$(getfattr --only-values -n user.twake.state "$f" 2>/dev/null)" = online ] && PIN="$f" && break; done
[ -n "$PIN" ] && pass "a file not on the device: $(basename "$PIN")" || fail "no online-only file in Documents"
twake-sync $D rpc pin '{"path": "/Documents"}' > /dev/null
for _ in $(seq 1 40); do twake-sync $D rpc status | grep -q '"prefetch_suspended":true' && break; sleep 0.25; done
twake-sync $D rpc status | grep -q '"prefetch_suspended":true' && pass "status: prefetch_suspended, metered" || fail "status: $(twake-sync $D rpc status | head -c 300)"
sleep 2
[ "$(getfattr --only-values -n user.twake.state "$PIN" 2>/dev/null)" = online ] && pass "pinned file not downloaded (still online)" || fail "downloaded anyway: $(getfattr --only-values -n user.twake.state "$PIN")"
twake-sync $D rpc activity '{"limit": 10}' | grep -q '"prefetch_suspended"' && pass "activity prefetch_suspended" || fail "no activity"
echo 4 > /out/n-state.metered
for _ in $(seq 1 40); do [ "$(getfattr --only-values -n user.twake.state "$PIN" 2>/dev/null)" = pinned ] && break; sleep 0.25; done
[ "$(getfattr --only-values -n user.twake.state "$PIN" 2>/dev/null)" = pinned ] && pass "not metered any more: pinned contents downloaded" || fail "not prefetched: $(getfattr --only-values -n user.twake.state "$PIN")"
twake-sync $D rpc unpin '{"path": "/Documents"}' > /dev/null

step "cleanup"
kill -TERM $MPID; wait $MPID
mountpoint -q $MNT && fail "still mounted" || pass "unmounted"
grep -E "netwatch" $LOG | cut -c1-200 | sed 's/^/  log: /'
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
