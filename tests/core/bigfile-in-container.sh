#!/usr/bin/env bash
# Streamed upload of a large file (default 2 GiB, SIZE_MB to change): the content is never read
# whole into memory (bounded RSS), its byte progress is visible in ops.list (`progress_bytes`)
# and in status.transfer, and the server gets the same md5. Inside tdesk-e2e:22.04, against
# claire; needs about 3 x SIZE of free disk in the output dir (pending file, cache) plus the
# server copy. Run by `ONLY=bigfile tests/core/run.sh`.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
API="python3 -I /tests/srvapi.py /out/token-claire.json"
D="--data-dir /out/bf-data --cache-dir /out/bf-cache"
MNT=/mnt/twake-bf
DIR="tdesk-big-$(date +%s)"
SIZE_MB="${SIZE_MB:-2048}"
rss() { awk '/^VmRSS/ {print $2}' "/proc/$1/status"; }
hwm() { awk '/^VmHWM/ {print $2}' "/proc/$1/status"; }
DID=$($API mkdir "$DIR")
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 30 > /out/bf-mount.log 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
for _ in $(seq 1 80); do [ -d "$MNT/$DIR" ] && break; sleep 0.1; done
pass "mounted, RSS $(rss $MPID) kB"

step "write ${SIZE_MB} MiB into the mount"
t0=$(date +%s.%N)
MD5=$(python3 - "$MNT/$DIR/gros.bin" "$SIZE_MB" <<'EOF'
import base64, hashlib, os, sys
path, mb = sys.argv[1], int(sys.argv[2])
h = hashlib.md5()
block = os.urandom(1 << 20)
with open(path, "wb", buffering=0) as f:
    for i in range(mb):
        b = block[i % 251:] + block[:i % 251]  # cheap, all blocks different
        h.update(b)
        f.write(b)
print(base64.b64encode(h.digest()).decode())
EOF
)
el=$(python3 -c "print(round($(date +%s.%N) - $t0, 1))")
pass "written in ${el} s (md5 $MD5), service RSS $(rss $MPID) kB, peak $(hwm $MPID) kB"

step "upload: progress, then done"
t0=$(date +%s.%N)
# close() returns before FUSE's release (which hashes the file and queues the upload).
for _ in $(seq 1 600); do twake-sync $D ops | grep -q '"upload"' && break; sleep 0.1; done
twake-sync $D ops | grep -q '"upload"' && pass "upload queued after $(python3 -c "print(round($(date +%s.%N) - $t0, 1))") s (release: md5 of the work file)" || fail "upload never queued"
: > /out/bf-progress.txt
for _ in $(seq 1 3600); do
  twake-sync $D rpc ops.list > /out/bf-ops.json 2>/dev/null
  python3 -c 'import json; r=json.load(open("/out/bf-ops.json"))["result"]; u=[o for o in r if o["kind"]=="upload"]; print(u[0].get("progress_bytes", "-") if u else "done")' >> /out/bf-progress.txt
  echo "$(rss $MPID)" >> /out/bf-rss.txt
  tail -1 /out/bf-progress.txt | grep -q done && break
  sleep 0.5
done
el=$(python3 -c "print(round($(date +%s.%N) - $t0, 1))")
P=$(grep -v -e done -e - /out/bf-progress.txt | sort -n | uniq | wc -l)
[ "$P" -ge 3 ] && pass "ops.list progress_bytes advanced ($P distinct values, e.g. $(grep -v -e done -e - /out/bf-progress.txt | sort -n | uniq | sed -n '2p;$p' | tr '\n' ' '))" || fail "no byte progress: $(sort -u /out/bf-progress.txt | head)"
for _ in $(seq 1 600); do
  python3 -c 'import json,sys; s=json.load(open("/out/bf-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 else 1)' && break; sleep 0.5
done
PEAK=$(hwm $MPID)
MAXRSS=$(sort -n /out/bf-rss.txt | tail -1)
pass "upload done in ${el} s ($(python3 -c "print(round($SIZE_MB / max($el, 0.1), 1))") MiB/s)"
[ "$PEAK" -lt 204800 ] && pass "service peak RSS ${PEAK} kB (max sampled during upload ${MAXRSS} kB) for a ${SIZE_MB} MiB file: bounded" || fail "peak RSS ${PEAK} kB"
M=$($API meta "/$DIR/gros.bin")
[ "$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["md5"])' "$M")" = "$MD5" ] && pass "server md5 = local md5" || fail "md5: $M"
[ "$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["size"])' "$M")" = $((SIZE_MB * 1048576)) ] && pass "server size ok" || fail "size"
[ "$(getfattr --only-values -n user.twake.state "$MNT/$DIR/gros.bin")" = cached ] && pass "now cached (pending file moved into the cache, no copy)" || fail "state $(getfattr --only-values -n user.twake.state "$MNT/$DIR/gros.bin")"
echo "{\"size_mb\": $SIZE_MB, \"upload_s\": $el, \"peak_rss_kb\": $PEAK, \"max_rss_during_upload_kb\": $MAXRSS}" > /out/bf-results.json

step "cleanup"
kill -TERM $MPID; wait $MPID
$API destroy "$DID" > /dev/null
rm -rf /out/bf-data /out/bf-cache
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
