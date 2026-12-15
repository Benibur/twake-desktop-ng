#!/usr/bin/env bash
# Kernel cache invalidation (FUSE notifications, ADR 019 bis in core/README): a change made on
# the server becomes visible to applications that already looked at the file, without waiting
# for the kernel's entry/attribute validity. Inside tdesk-e2e:22.04, against claire, realtime on.
# Measures three modes (tests/core/inval.py, results in /out/inval-results.json):
#   inval   : notifications on, TTL 5 s (default)
#   noinval : notifications off (--no-kernel-inval), TTL 5 s: the cached state stays up to 5 s
#   legacy  : notifications off, TTL 1 s (before this change)
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
API="python3 -I /tests/srvapi.py /out/token-claire.json"
DIR="tdesk-inval-$(date +%s)"
TRIALS="${TRIALS:-10}"
MNT=/mnt/twake-i
D="--data-dir /out/i-data --cache-dir /out/i-cache"
twake-sync $D sync > /dev/null || fail "initial sync"
DID=$($API mkdir "$DIR")
mkdir -p $MNT
echo '{}' > /out/inval-results.json
for mode in inval noinval legacy; do
  step "mode $mode"
  case $mode in
    inval) opts="" ;; noinval) opts="--no-kernel-inval" ;; legacy) opts="--no-kernel-inval --ttl 1" ;;
  esac
  twake-sync $D mount $MNT --poll 30 $opts > /out/i-$mode.log 2>&1 &
  MPID=$!
  for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
  for _ in $(seq 1 80); do [ -d "$MNT/$DIR" ] && break; sleep 0.1; done
  sleep 1
  python3 -I /tests/inval.py /out/token-claire.json /out/i-data/twake.db $MNT "/$DIR" "$TRIALS" 12 > /out/inval-$mode.json \
    || fail "$mode: measure failed"
  python3 - "$mode" <<'EOF'
import json, sys
mode = sys.argv[1]
r = json.load(open(f"/out/inval-{mode}.json"))
all_ = json.load(open("/out/inval-results.json"))
all_[mode] = {k: v["summary"] for k, v in r.items()}
json.dump(all_, open("/out/inval-results.json", "w"), indent=1)
for k in ("update", "rename", "trash"):
    s, db = r[k]["summary"], r[k + "_db"]["summary"]
    print(f"  {k:7s} mount: median {s.get('median')} s, max {s.get('max')} s, timeouts {s['timeouts']}"
          f"   (database: median {db.get('median')} s)")
EOF
  if [ $mode = inval ]; then
    python3 -c 'import json,sys; r=json.load(open("/out/inval-inval.json")); sys.exit(0 if all(r[k]["summary"]["timeouts"]==0 and r[k]["summary"]["max"]<1.0 for k in ("update","rename","trash")) else 1)' \
      && pass "with notifications: every change visible through the kernel cache in < 1 s" || fail "inval: over 1 s"
    twake-sync $D rpc status | python3 -c 'import json,sys; k=json.load(sys.stdin)["result"]["kernel_cache"]; print("  kernel_cache:", k); sys.exit(0 if k["notifications"]>0 else 1)' \
      && pass "status.kernel_cache: notifications sent" || fail "no notification sent"
  fi
  if [ $mode = noinval ]; then
    python3 -c 'import json,sys; r=json.load(open("/out/inval-noinval.json")); sys.exit(0 if r["update"]["summary"].get("median",99)>1.0 else 1)' \
      && pass "without notifications: stale attributes until the TTL (control)" || fail "control: no staleness seen?"
  fi
  kill -TERM $MPID; wait $MPID
done
step "cleanup"
$API destroy "$DID" > /dev/null
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
