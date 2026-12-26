#!/usr/bin/env bash
# Lot 5: three-state planner and conflict rules (architecture 4.4 / 4.5), pending folder,
# rm -r as one trash operation, conflict resolution through the JSON-RPC API.
# Inside tdesk-e2e:22.04, against claire, in a dedicated top-level folder destroyed at the end.
# The mount runs with --no-realtime --poll 0: a server change made through the API is only
# seen by the pull that the next local change triggers, so both sides really diverge.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
D="--data-dir /out/c-data --cache-dir /out/c-cache"
MNT=/mnt/twake-c
LOG=/out/c-mount.log
API="python3 -I /tests/srvapi.py /out/token-claire.json"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
jget() { python3 -c 'import json,sys; v=json.loads(sys.argv[1]); [v := v[int(k) if k.isdigit() else k] for k in sys.argv[2].split(".")]; print(v)' "$1" "$2"; }
md5b64() { python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1"; }
xid() { getfattr --absolute-names --only-values -n user.twake.id "$1" 2>/dev/null; }
xstate() { getfattr --absolute-names --only-values -n user.twake.state "$1" 2>/dev/null; }
rpc() { twake-sync $D rpc "$@"; }
settle() { # settle <timeout_s>: engine up to date with an empty queue, after now
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/c-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
poke() { touch "$R/.poke-$RANDOM" && rm -f "$R"/.poke-*; }  # a local change: wakes the engine (pull, plan, push)
TODAY=$(date -u +%F)

DIR="tdesk-c-test-$(date +%s)"
step "setup: /$DIR on claire, mount without realtime nor polling"
DIR_ID=$($API mkdir "$DIR") || { echo "cannot create test folder"; exit 1; }
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 0 --no-realtime > $LOG 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted" || { fail "mount"; cat $LOG; exit 1; }
R="$MNT/$DIR"
for f in a b c d e g; do printf "base %s\n" "$f" > "$R/$f.txt"; done
settle 30 && pass "6 files uploaded" || fail "initial uploads"
rpc subscribe --follow > /out/c-events.jsonl 2>&1 &
SUBPID=$!
[ "$(stat -c %a /out/c-data/twake-sync.sock)" = 600 ] && pass "API socket mode 600" || fail "socket mode $(stat -c %a /out/c-data/twake-sync.sock)"

step "pending folder: edits live in <data>/pending until uploaded, then move into the cache"
exec 7>>"$R/a.txt"; printf 'ligne en cours\n' >&7
n=$(ls /out/c-data/pending | wc -l); [ "$n" -ge 1 ] && pass "work file in the pending folder while open ($n)" || fail "no work file in pending"
exec 7>&-
settle 20 || fail "settle"
[ "$(ls /out/c-data/pending | wc -l)" = 0 ] && pass "pending folder empty once uploaded" || fail "pending not emptied: $(ls /out/c-data/pending)"
AID=$(xid "$R/a.txt")
[ -n "$(ls /out/c-cache/$AID/ 2>/dev/null)" ] && pass "uploaded content moved into the cache (/out/c-cache/$AID/)" || fail "not in cache"
[ "$(xstate "$R/a.txt")" = cached ] && pass "state cached" || fail "state $(xstate "$R/a.txt")"

step "content conflict: server edit + local edit -> conflict copy, server version keeps the name"
BID=$(xid "$R/b.txt")
$API put "$BID" $'serveur b\n' > /dev/null
printf 'local b\n' > "$R/b.txt"
settle 20 || fail "settle"
COPY="b (conflit Claire $TODAY).txt"
sleep 1.1
[ "$(cat "$R/b.txt")" = "serveur b" ] && pass "b.txt = server version" || fail "b.txt = $(cat "$R/b.txt")"
[ "$(cat "$R/$COPY" 2>/dev/null)" = "local b" ] && pass "\"$COPY\" = local version" || fail "copy missing"
cm=$($API meta "/$DIR/$COPY" 2>/dev/null) || cm='{}'
[ "$(jget "$cm" md5 2>/dev/null)" = "$(md5b64 "$R/$COPY")" ] && pass "copy uploaded at once (new file)" || fail "copy not on server"
[ "$(xstate "$R/$COPY")" = conflict ] && [ "$(xstate "$R/b.txt")" = conflict ] && pass "xattr state conflict (original and copy)" || fail "states $(xstate "$R/b.txt")/$(xstate "$R/$COPY")"
CID=$(rpc conflicts.list | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(r[0]["id"] if r else "")')
[ -n "$CID" ] && pass "conflicts.list (RPC): conflict $CID" || fail "no conflict listed"
rpc activity '{"limit":20}' | grep -q '"kind":"conflict"' && pass "activity: conflict event" || fail "no conflict event"
for _ in $(seq 1 20); do rpc conflicts.list | grep -q '"modified_by"' && break; sleep 0.25; done
rpc conflicts.list | python3 -c 'import json,sys; c=json.load(sys.stdin)["result"][0]; print("  remote:", c["remote"]); sys.exit(0 if "modified_by" in c["remote"] and c["modified_by"] is not None else 1)' \
  && pass "conflicts.list: remote.modified_by looked up (null when the server does not tell)" || fail "no modified_by"

step "resolve (RPC) \"mine\": the local version becomes a new version of b.txt, the copy goes to the trash"
CPID=$(xid "$R/$COPY")
rpc conflicts.resolve "{\"id\": $CID, \"choice\": \"mine\"}" | grep -q '"resolved"' && pass "resolved" || fail "resolve"
settle 20 || fail "settle"
[ "$($API content "$BID")" = "local b" ] && pass "server b.txt = local version (same id)" || fail "server b = $($API content "$BID")"
# The version history alone would not keep it: the server drops a version replaced within 15 minutes of the previous one.
KEPT=$($API kept "$BID" $'serveur b\n') && pass "replaced server version still on the server: $KEPT" || fail "replaced server version lost: neither in the history nor in the trash"
[ "${KEPT#trash * }" = "b (version écartée $TODAY).txt" ] && [ ! -e "$R/${KEPT#trash * }" ] && pass "set aside in the Twake trash, never in the folder" || fail "not set aside in the trash: $(ls "$R" | tr '\n' ' ')"
[ "$(jget "$($API info "$CPID")" trashed)" = True ] && pass "copy in the Twake trash (restorable)" || fail "copy not trashed"
sleep 1.1; [ ! -e "$R/$COPY" ] && pass "copy gone locally" || fail "copy still visible"
[ "$(rpc conflicts.list | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["result"]))')" = 0 ] && pass "no open conflict left" || fail "conflict still open"
TRASHED="$CPID $(echo "$KEPT" | cut -d' ' -f2)"

step "resolve \"server\" and \"keep_both\""
CID_ID=$(xid "$R/c.txt"); $API put "$CID_ID" $'serveur c\n' > /dev/null; printf 'local c\n' > "$R/c.txt"
GID=$(xid "$R/g.txt"); $API put "$GID" $'serveur g\n' > /dev/null; printf 'local g\n' > "$R/g.txt"
settle 20 || fail "settle"
rpc conflicts.list > /out/c-conflicts.json
C1=$(python3 -c 'import json; r=json.load(open("/out/c-conflicts.json"))["result"]; print([c["id"] for c in r if c["orig_name"]=="c.txt"][0])')
C2=$(python3 -c 'import json; r=json.load(open("/out/c-conflicts.json"))["result"]; print([c["id"] for c in r if c["orig_name"]=="g.txt"][0])')
CCOPY_ID=$(xid "$R/c (conflit Claire $TODAY).txt")
rpc conflicts.resolve "{\"id\": $C1, \"choice\": \"server\"}" > /dev/null
rpc conflicts.resolve "{\"id\": $C2, \"choice\": \"keep_both\"}" > /dev/null
settle 20 || fail "settle"
[ "$($API content "$CID_ID")" = "serveur c" ] && [ "$(jget "$($API info "$CCOPY_ID")" trashed)" = True ] \
  && pass "server: c.txt keeps the server version, copy in the trash" || fail "resolve server"
[ -e "$R/g (conflit Claire $TODAY).txt" ] && [ "$(xstate "$R/g (conflit Claire $TODAY).txt")" = cached ] \
  && pass "keep_both: both files stay, conflict mark removed" || fail "keep_both"
TRASHED="$TRASHED $CCOPY_ID"

step "modified locally, trashed on the server -> restored with the local version"
DID=$(xid "$R/d.txt")
$API trash "$DID" > /dev/null
printf 'local d après corbeille\n' > "$R/d.txt"
settle 20 || fail "settle"
i=$($API info "$DID")
[ "$(jget "$i" trashed)" = False ] && [ "$(jget "$i" dir_id)" = "$DIR_ID" ] && pass "server: d.txt restored to its place (same id)" || fail "not restored: $i"
[ "$($API content "$DID")" = "local d après corbeille" ] && pass "server: local version sent after the restore" || fail "content $($API content "$DID")"
DR=$(rpc conflicts.list | python3 -c 'import json,sys; r=[c for c in json.load(sys.stdin)["result"] if c["kind"]=="deleted_remote" and c["orig_name"]=="d.txt"]; print(r[0]["id"] if r and r[0]["remote"]["trashed"] else "")')
[ -n "$DR" ] && pass "conflicts.list: kind deleted_remote for d.txt (remote.trashed)" || fail "no deleted_remote conflict: $(rpc conflicts.list | head -c 300)"
[ "$(xstate "$R/d.txt")" = conflict ] && pass "d.txt marked conflict until the user decides" || fail "state $(xstate "$R/d.txt")"
rpc conflicts.resolve "{\"id\": $DR, \"choice\": \"keep_both\"}" > /dev/null && settle 20
[ "$(xstate "$R/d.txt")" != conflict ] && [ "$(jget "$($API info "$DID")" trashed)" = False ] && pass "resolved (keep): d.txt stays, restored" || fail "resolve deleted_remote"

step "deleted locally, modified on the server -> the server version comes back"
EID=$(xid "$R/e.txt")
$API put "$EID" $'serveur e\n' > /dev/null
rm "$R/e.txt"
settle 20 || fail "settle"
sleep 1.1
[ "$(cat "$R/e.txt" 2>/dev/null)" = "serveur e" ] && pass "e.txt back locally with the server content" || fail "e.txt: $(ls "$R")"
[ "$(jget "$($API info "$EID")" trashed)" = False ] && pass "server: e.txt not trashed" || fail "e.txt trashed on server"

step "renamed on both sides -> the server name wins"
AID=$(xid "$R/a.txt")
$API rename "$AID" "a-serveur.txt" > /dev/null
mv "$R/a.txt" "$R/a-local.txt"
settle 20 || fail "settle"
sleep 1.1
[ -e "$R/a-serveur.txt" ] && [ ! -e "$R/a-local.txt" ] && pass "local: a-serveur.txt" || fail "local names: $(ls "$R" | tr '\n' ' ')"
[ "$(jget "$($API info "$AID")" name)" = "a-serveur.txt" ] && pass "server: a-serveur.txt" || fail "server name"
rpc activity '{"limit":30}' | grep -q '"local_name":"a-local.txt"' && pass "activity: local name proposed (rename_conflict)" || fail "no rename_conflict event"

step "created on both sides with the same name -> suffix on the local one"
$API create "$DIR_ID" "meme-nom.txt" "serveur" > /dev/null
printf 'local\n' > "$R/meme-nom.txt"
settle 20 || fail "settle"
sleep 1.1
[ "$($API content "$(jget "$($API meta "/$DIR/meme-nom.txt")" id)")" = "serveur" ] && pass "server meme-nom.txt untouched" || fail "server meme-nom"
SUF="meme-nom (conflit Claire $TODAY).txt"
$API exists "/$DIR/$SUF" && [ "$(cat "$R/$SUF")" = local ] && pass "local file uploaded as \"$SUF\"" || fail "suffix: $(ls "$R" | tr '\n' ' ')"

grep -q '"type":"conflicts"' /out/c-events.jsonl && pass "subscribe: \"conflicts\" event when the open conflicts change" || fail "no conflicts event: $(grep -o '"type":"[a-z]*"' /out/c-events.jsonl | sort | uniq -c | tr '\n' ' ')"

step "modified locally, deleted for good on the server (trash emptied) -> recreated"
FID_OLD=$(xid "$R/c.txt")
$API destroy "$FID_OLD" > /dev/null
printf 'local c recréé\n' > "$R/c.txt"
settle 20 || fail "settle"
m=$($API meta "/$DIR/c.txt" 2>/dev/null) || m='{}'
[ "$(jget "$m" md5 2>/dev/null)" = "$(md5b64 "$R/c.txt")" ] && [ "$(jget "$m" id)" != "$FID_OLD" ] \
  && pass "server: c.txt recreated with the local content (new id)" || fail "not recreated: $m"

step "rm -r of a folder = one DELETE of the folder, restorable as one item"
mkdir -p "$R/Arbre/Sous/Fond"
for i in 1 2 3 4 5; do printf "f$i\n" > "$R/Arbre/f$i.txt"; printf "s$i\n" > "$R/Arbre/Sous/s$i.txt"; done
printf 'fond\n' > "$R/Arbre/Sous/Fond/x.txt"
settle 30 || fail "settle"
ARBRE_ID=$(xid "$R/Arbre"); S3=$(xid "$R/Arbre/Sous/s3.txt")
before=$(grep -c "moved to the Twake trash" $LOG)
rm -r "$R/Arbre" && pass "rm -r (16 entries) accepted" || fail "rm -r"
[ ! -e "$R/Arbre" ] && pass "gone locally at once" || fail "still visible"
settle 20 || fail "settle"
after=$(grep -c "moved to the Twake trash" $LOG)
[ $((after - before)) = 1 ] && pass "exactly one trash request (was one per entry)" || fail "$((after - before)) trash requests"
grep -q "children trash ops collapsed" $LOG && pass "log: children collapsed into the folder's trash" || fail "no collapse in log"
$API trash_ls > /out/c-trash.txt
grep -qx "Arbre" /out/c-trash.txt && ! grep -qx "s3.txt" /out/c-trash.txt && pass "server trash: one item \"Arbre\" (children inside it)" || fail "trash: $(tr '\n' ' ' < /out/c-trash.txt)"
$API restore "$ARBRE_ID" > /dev/null
[ "$(jget "$($API info "$S3")" trashed)" = False ] && $API exists "/$DIR/Arbre/Sous/s3.txt" && pass "restored as one item: children back in place" || fail "restore"
poke; settle 20
[ -e "$R/Arbre/Sous/s3.txt" ] && pass "restored tree visible in the mount again" || fail "not visible after restore"

step "local tree == server tree"
python3 - "$DIR" > /out/c-compare.txt <<'EOF'
import json, subprocess, sys
d = sys.argv[1]
loc = json.loads(subprocess.run(["twake-sync", "--data-dir", "/out/c-data", "dump"], capture_output=True, text=True).stdout)
srv = json.loads(subprocess.run(["python3", "-I", "/tests/walk_server.py", "/out/token-claire.json"], capture_output=True, text=True).stdout)
pick = lambda e: {p: (v["type"], v["id"], v["size"], v["md5"]) for p, v in e["entries"].items() if p.startswith("/" + d)}
a, b = pick(loc), pick(srv)
print(len(a), len(b), a == b)
for p in sorted(set(a) | set(b)):
    if a.get(p) != b.get(p): print("DIFF", p, a.get(p), b.get(p))
EOF
head -5 /out/c-compare.txt
[ "$(head -1 /out/c-compare.txt | cut -d' ' -f3)" = True ] && pass "identical ($(head -1 /out/c-compare.txt | cut -d' ' -f1) entries)" || fail "trees differ"

step "cleanup"
kill -TERM $MPID; wait $MPID
mountpoint -q $MNT && fail "still mounted" || pass "unmounted"
$API destroy "$DIR_ID" > /dev/null && pass "test folder destroyed on claire"
for id in $TRASHED; do $API purge "$id" > /dev/null 2>&1 || true; done
grep -E "WARN|ERROR" $LOG | cut -c1-220 | sed 's/^/  log: /' | head -30
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
