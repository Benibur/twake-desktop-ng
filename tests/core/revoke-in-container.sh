#!/usr/bin/env bash
# A shared drive revoked while a member has unsent changes (ADR 021): the drive disappears
# from the mount, the local changes are recovered into « Récupérés/<drive> » of the member's
# own drive. DESTRUCTIVE for the dataset: alice removes bob from "Drive Projets"; run
# `bin/stack reset sharing` afterwards. Run by `ONLY=revoke tests/core/run.sh`.
set -uo pipefail
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
ALICE="python3 -I /tests/srvapi.py /out/token.json"
BOB="python3 -I /tests/srvapi.py /out/token-bob.json"
D="--token-file /out/token-bob.json --data-dir /out/rv-data --cache-dir /out/rv-cache"
MNT=/mnt/twake-rv
DRV="Drives partagés/Drive Projets"
settle() {
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/rv-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
twake-sync $D sync --all-feeds > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 3 > /out/rv-mount.log 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
settle 30
[ -f "$MNT/$DRV/Feuille de route.txt" ] && pass "bob sees Drive Projets" || { fail "no Drive Projets: $(ls "$MNT/Drives partagés")"; exit 1; }

step "bob edits a drive file and creates one, sync paused (not sent yet)"
twake-sync --data-dir /out/rv-data rpc pause > /dev/null
sleep 1
printf 'T1 : prototype\nT2 : bêta\nT3 : version de Bob\n' > "$MNT/$DRV/Feuille de route.txt"
printf 'idée de Bob\n' > "$MNT/$DRV/Idées.txt"
[ "$(twake-sync --data-dir /out/rv-data ops | grep -c upload)" = 2 ] && pass "2 uploads queued" || fail "ops: $(twake-sync --data-dir /out/rv-data ops)"

step "meanwhile alice removes bob from the drive"
python3 - <<'EOF' > /out/rv-revoke.txt
import json, urllib.request
tok = json.load(open("/out/token.json"))
base, t = tok["instance"].rstrip("/"), tok["access_token"]
def call(m, p):
    r = urllib.request.Request(base + p, method=m, headers={"Authorization": "Bearer " + t, "Accept": "application/vnd.api+json"})
    with urllib.request.urlopen(r, timeout=30) as x:
        return x.status, x.read()
drives = json.loads(call("GET", "/sharings/drives")[1])["data"]
d = [x for x in drives if x["attributes"]["description"] == "Drive Projets"][0]
idx = [i for i, m in enumerate(d["attributes"]["members"]) if "bob." in (m.get("instance") or "")][0]
print(call("DELETE", f"/sharings/{d['id']}/recipients/{idx}")[0])
EOF
grep -q 20 /out/rv-revoke.txt && pass "bob revoked (HTTP $(cat /out/rv-revoke.txt))" || fail "revoke: $(cat /out/rv-revoke.txt)"

step "bob resumes: drive retired, changes recovered"
twake-sync --data-dir /out/rv-data rpc resume > /dev/null
for _ in $(seq 1 120); do [ ! -d "$MNT/$DRV" ] && break; sleep 0.25; done
[ ! -d "$MNT/$DRV" ] && pass "Drive Projets gone from the mount" || fail "still there"
[ -d "$MNT/Drives partagés/Drive Équipe" ] && pass "the other drive stays" || fail "Drive Équipe gone too"
settle 40 || fail "settle: $(twake-sync --data-dir /out/rv-data ops --all)"
R=$($BOB ls "/Récupérés/Drive Projets" 2>/dev/null)
echo "  bob's /Récupérés/Drive Projets: $(echo "$R" | tr '\n' '|')"
cid() { $BOB meta "$1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])'; }
F=$(echo "$R" | grep '^Feuille de route (récupéré ')
[ -n "$F" ] && $BOB content "$(cid "/Récupérés/Drive Projets/$F")" | grep -q "version de Bob" && pass "edited file recovered with bob's version" || fail "edit not recovered"
I=$(echo "$R" | grep '^Idées (récupéré ')
[ -n "$I" ] && [ "$($BOB content "$(cid "/Récupérés/Drive Projets/$I")")" = "idée de Bob" ] && pass "new file recovered" || fail "new file not recovered"
twake-sync --data-dir /out/rv-data rpc activity '{"limit": 30}' | grep -q '"share_removed"' && pass "activity: share_removed" || fail "no activity"
[ "$(twake-sync --data-dir /out/rv-data stats | python3 -c 'import json,sys; print(len([s for s in json.load(sys.stdin)["shares"] if s["name"]=="Drive Projets"]))')" = 0 ] \
  && pass "share row removed" || fail "share still recorded"

step "cleanup (dataset: run bin/stack reset sharing)"
kill -TERM $MPID; wait $MPID
$BOB destroy "$(cid "/Récupérés")" > /dev/null 2>&1
grep -hE "WARN|ERROR" /out/rv-mount.log | grep -v netwatch | cut -c1-220 | sed 's/^/  log: /' | head
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
