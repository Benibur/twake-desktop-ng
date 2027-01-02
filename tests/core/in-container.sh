#!/usr/bin/env bash
# Runs inside tdesk-e2e:22.04 (see run.sh). Writes logs to /out, prints a PASS/FAIL summary.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token.json
# Instance under test (https://alice.<domain>), from the token made by run.sh.
INSTANCE_URL=$(python3 -c 'import json; print(json.load(open("/out/token.json"))["instance"])')
D="--data-dir /out/data --cache-dir /out/cache"
MNT=/mnt/twake
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
md5b64() { python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1"; }
srv() { python3 -c 'import json,sys; e=json.load(open("/out/server.json"))["entries"][sys.argv[1]]; print(e[sys.argv[2]])' "$1" "$2"; }
now() { date +%s.%N; }
elapsed() { python3 -c "print(f'{$(now) - $1:.3f}')"; }

DOCX="/Documents/Compte rendu réunion 08-12.docx"
PDF="/Documents/Rapport annuel 2025.pdf"
MD="/Projets/Lancement 2027/Notes atelier.md"
EMPTY="/Cas limites/Fichier vide.txt"
UNCACHED="/Projets/Lancement 2027/Budget 2027.xlsx"
UNCACHED2="/Projets/Lancement 2027/Rétroplanning.xlsx"

step "server tree (independent walk of GET /files/:id)"
python3 -I /tests/walk_server.py /out/token.json > /out/server.json || { echo "cannot reach server"; exit 1; }
python3 -c 'import json; d=json.load(open("/out/server.json")); print("server: dirs=%d files=%d bytes=%d" % (d["dirs"], d["files"], d["bytes"]))'

step "initial sync (since=0)"
t=$(now)
twake-sync $D sync > /out/sync1.json || fail "initial sync"
echo "wall time: $(elapsed $t) s"; cat /out/sync1.json
python3 - <<'PY' && pass "initial sync count matches the server tree" || fail "initial sync count"
import json
s = json.load(open("/out/sync1.json"))["tree"]; v = json.load(open("/out/server.json"))
print("local : dirs=%d files=%d bytes=%d" % (s["visible_dirs"], s["visible_files"], s["visible_bytes"]))
assert (s["visible_dirs"], s["visible_files"], s["visible_bytes"]) == (v["dirs"], v["files"], v["bytes"])
PY

step "incremental sync (nothing changed)"
t=$(now)
twake-sync $D sync > /out/sync2.json || fail "incremental sync"
echo "wall time: $(elapsed $t) s"; cat /out/sync2.json
python3 -c 'import json,sys; p=json.load(open("/out/sync2.json"))["pull"]; sys.exit(p["upserts"] != 0)' \
  && pass "incremental sync: no upsert" || fail "incremental sync applied changes"
twake-sync $D stats

step "mount"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 5 > /out/mount.log 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted ($(grep $MNT /proc/mounts))" || { fail "mount"; cat /out/mount.log; exit 1; }

step "ls -R on the mount"
ls -lR $MNT | tee /out/ls-R.txt | head -60
echo "... ($(wc -l < /out/ls-R.txt) lines, full output in ls-R.txt)"
find $MNT -mindepth 1 -printf '%y %s %P\n' > /out/find.txt
python3 - <<'PY' && pass "mount listing == server tree (paths, types, sizes)" || fail "mount listing differs"
import json
v = json.load(open("/out/server.json"))["entries"]
srv = {(("d" if e["type"] == "directory" else "f"), p.lstrip("/")): e["size"] for p, e in v.items()}
loc = {}
for line in open("/out/find.txt", encoding="utf-8"):
    t, size, p = line.rstrip("\n").split(" ", 2)
    loc[(t, p)] = int(size)
print("mount: %d entries, server: %d entries" % (len(loc), len(srv)))
assert set(loc) == set(srv), (set(loc) ^ set(srv))
assert all(loc[k] == srv[k] for k in srv if k[0] == "f")
PY

step "xattr before reading"
getfattr -d -m 'user.twake' "$MNT$DOCX"
s=$(getfattr --only-values -n user.twake.state "$MNT$DOCX")
[ "$s" = online ] && pass "state before read = online" || fail "state before read = $s"
c=$(find /out/cache -mindepth 1 -maxdepth 1 ! -name '*tmp*' | wc -l); echo "cache entries before reads: $c"

step "on-demand read (docx, pdf, md, empty file)"
for f in "$DOCX" "$PDF" "$MD" "$EMPTY"; do
  t=$(now)
  cp "$MNT$f" /tmp/read.bin || { fail "read $f"; continue; }
  el=$(elapsed $t)
  got=$(md5b64 /tmp/read.bin); exp=$(srv "$f" md5)
  st=$(getfattr --only-values -n user.twake.state "$MNT$f")
  [ "$got" = "$exp" ] && pass "read $f: $(stat -c %s /tmp/read.bin) B in ${el}s, md5 $got == server, state=$st" \
                      || fail "read $f: md5 $got != $exp"
  [ "$st" = cached ] || fail "state after read of $f = $st"
done
file "$MNT$DOCX" "$MNT$PDF" 2>/dev/null || true
head -c 200 "$MNT$MD"; echo
grep "downloaded on demand" /out/mount.log | sed 's/^/  log: /'
t=$(now); cat "$MNT$DOCX" > /dev/null; echo "second read of the docx (cache): $(elapsed $t) s"

step "full-text index (ADR 028): the files read are indexed in the background"
# Rounds every 15 s: wait until the three contents read above are indexed.
for _ in $(seq 1 90); do
  twake-sync $D rpc search.status > /out/index-status.json 2>/dev/null || true
  python3 -c 'import json,sys; s=json.load(open("/out/index-status.json")).get("result",{}); sys.exit(not (s.get("counts",{}).get("indexed",0) >= 3 and s.get("queued",1) == 0))' 2>/dev/null && break
  sleep 1
done
cat /out/index-status.json; echo
python3 -c 'import json,sys; s=json.load(open("/out/index-status.json"))["result"]; sys.exit(s["counts"]["indexed"] < 3)' \
  && pass "docx, pdf and md indexed" || fail "full-text index: contents not indexed"

step "offline (ip link set eth0 down)"
DEF4=$(ip route show default); DEF6=$(ip -6 route show default 2>/dev/null)
echo "saved routes: v4='$DEF4' v6='$DEF6'"
ip link set eth0 down
curl -s -m 5 -o /dev/null "$INSTANCE_URL/" && fail "network still up" || pass "server unreachable"
# Offline: found by words of their text (docx paragraph, md list item, pdf text layer), with a snippet.
for q in "presents claire|$DOCX" "prioriser|$MD" "annuel|$PDF"; do
  words=${q%%|*}; want=${q#*|}
  twake-sync $D rpc search.query "{\"q\": \"$words\", \"type\": \"file\"}" > /out/index-q.json
  python3 - "$want" <<'PY' && pass "offline content search finds $want" || fail "offline content search: $want not found by its text"
import json, sys
r = json.load(open("/out/index-q.json"))["result"]
hit = [i for i in r["items"] if i["path"] == sys.argv[1]]
print("  took %.1f ms; %s" % (r["took_ms"], [(i["name"], i["match"], "".join(p["text"] for p in i.get("snippet", []))[:80]) for i in r["items"]]))
assert hit and hit[0]["match"] in ("content", "both") and any(p["hl"] for p in hit[0]["snippet"]), hit
PY
done
t=$(now)
n=$(find $MNT -mindepth 1 | wc -l)
[ "$n" -eq "$(wc -l < /out/find.txt)" ] && pass "offline listing: $n entries in $(elapsed $t)s" || fail "offline listing: $n entries"
ls -l "$MNT/Projets/Lancement 2027" && pass "offline ls -l" || fail "offline ls -l"
t=$(now)
err=$(cat "$MNT$UNCACHED" 2>&1 >/dev/null); rc=$?
el=$(elapsed $t)
[ $rc -ne 0 ] && pass "offline read of un-downloaded file fails cleanly in ${el}s: rc=$rc '$err'" \
              || fail "offline read of un-downloaded file succeeded"
getfattr -n user.twake.state "$MNT$UNCACHED"
t=$(now)
cat "$MNT$UNCACHED2" > /dev/null 2>&1 && fail "second offline read succeeded" \
  || pass "second un-downloaded file, offline state known: fails in $(elapsed $t)s"
got=$(md5b64 "$MNT$DOCX" 2>/dev/null)
[ "$got" = "$(srv "$DOCX" md5)" ] && pass "offline read of cached docx works (md5 ok)" || fail "offline cached read"
getfattr -n user.twake.state "$MNT$DOCX"
twake-sync $D sync > /dev/null 2>/out/sync-offline.err && fail "sync succeeded offline" \
  || pass "sync offline fails with: $(tail -c 300 /out/sync-offline.err)"
# The engine must have noticed before the network comes back: a request on its way at the cut can hold it up to 30 s.
for _ in $(seq 1 90); do grep -q "local changes stay queued" /out/mount.log && break; sleep 0.5; done
grep -m1 "local changes stay queued" /out/mount.log | sed 's/^/  log: /'

step "back online"
ip link set eth0 up
[ -n "$DEF4" ] && ip route replace $DEF4
[ -n "$DEF6" ] && ip -6 route replace $DEF6
for _ in $(seq 1 30); do curl -s -m 3 -o /dev/null "$INSTANCE_URL/" && break; sleep 0.5; done
ip route show default
# The poll thread (every 5 s) notices the network is back and clears the offline hint.
t=$(now)
for _ in $(seq 1 40); do grep -q "back online" /out/mount.log && break; sleep 0.5; done
grep -q "back online" /out/mount.log && pass "poll thread saw the network back after $(elapsed $t)s" || fail "no 'back online'"
got=$(md5b64 "$MNT$UNCACHED" 2>/dev/null)
[ "$got" = "$(srv "$UNCACHED" md5)" ] && pass "read after reconnection works (md5 ok)" || fail "read after reconnection: '$got'"

step "unmount (SIGTERM)"
kill -TERM $MPID; wait $MPID; rc=$?
mountpoint -q $MNT && fail "still mounted" || pass "unmounted cleanly (exit $rc)"
tail -5 /out/mount.log | sed 's/^/  log: /'
du -sh /out/data /out/cache

echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
