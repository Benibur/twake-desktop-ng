#!/usr/bin/env bash
# Moves across shared drive boundaries (POST /sharings/drives/move, ADR 018), dataset "sharing"
# (`bin/stack reset sharing`: alice owns "Drive Équipe" (bob rw, claire ro) and "Drive Projets"
# (bob rw)). Inside tdesk-e2e:22.04, run by `ONLY=drives tests/core/run.sh`.
# - bob (member, drives hosted by alice): personal -> drive, drive -> personal, drive -> other
#   drive (same owner: same id), folder with content, move + rename, offline queue, rename-over;
# - alice (owner): personal -> her own drive and back (same id, same history).
# Every check is made on the server side (alice's or bob's API), plus the local inode.
set -uo pipefail
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
jget() { python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$1" "$2"; }
md5b64() { python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1"; }
ALICE="python3 -I /tests/srvapi.py /out/token.json"
BOB="python3 -I /tests/srvapi.py /out/token-bob.json"
cp /out/token.json /out/token-alice.json
D1="Drives partagés/Drive Équipe"
D2="Drives partagés/Drive Projets"
TAG="mv-$(date +%s)"
settle() { # settle <data-dir> <timeout_s>
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($2 * 4))); do
    python3 -c 'import json,sys; s=json.load(open(sys.argv[2]+"/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" "$1" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
mount_as() { # mount_as <user> <mountpoint> <data-dir>
  mkdir -p "$2"
  twake-sync --token-file "/out/token-$1.json" --data-dir "$3" --cache-dir "$3-cache" sync --all-feeds > /dev/null || fail "$1 initial sync"
  twake-sync --token-file "/out/token-$1.json" --data-dir "$3" --cache-dir "$3-cache" mount "$2" --poll 3 > "$3.log" 2>&1 &
  for _ in $(seq 1 50); do mountpoint -q "$2" && break; sleep 0.1; done
  mountpoint -q "$2" && pass "$1 mounted" || { fail "$1 mount"; cat "$3.log"; }
  settle "$3" 30 || true
}
ino() { stat -c %i "$1" 2>/dev/null; }
id_of() { $1 meta "$2" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' 2>/dev/null; }

step "bob mounts (member of two drives hosted by alice)"
mount_as bob /mnt/d-bob /out/d-bob
B=/mnt/d-bob
[ -d "$B/$D1" ] && [ -d "$B/$D2" ] && pass "both drives visible" || fail "drives: $(ls "$B/Drives partagés" 2>&1)"
mkdir -p "$B/Documents/$TAG"
printf 'perso vers drive\n' > "$B/Documents/$TAG/a.txt"
printf 'à renommer\n' > "$B/Documents/$TAG/b.txt"
mkdir -p "$B/Documents/$TAG/Dossier/Sous"
printf 'un\n' > "$B/Documents/$TAG/Dossier/un.txt"
printf 'deux\n' > "$B/Documents/$TAG/Dossier/Sous/deux.txt"
settle /out/d-bob 30 || fail "bob settle (setup)"

step "personal -> drive (file): server-side move, inode kept"
I0=$(ino "$B/Documents/$TAG/a.txt"); OLD=$(id_of "$BOB" "/Documents/$TAG/a.txt")
mv "$B/Documents/$TAG/a.txt" "$B/$D1/$TAG-a.txt" && pass "mv returns at once (no EXDEV)" || fail "mv: $?"
[ "$(ino "$B/$D1/$TAG-a.txt")" = "$I0" ] && pass "same inode in the mount ($I0)" || fail "inode changed"
settle /out/d-bob 30 || fail "settle"
m=$($ALICE meta "/Drive Équipe/$TAG-a.txt" 2>/dev/null) && [ "$(jget "$m" md5)" = "$(md5b64 "$B/$D1/$TAG-a.txt")" ] \
  && pass "alice's drive has it, same md5" || fail "not in the drive"
! $BOB exists "/Documents/$TAG/a.txt" && ! $BOB trash_ls | grep -qx "a.txt" && pass "gone from bob's drive (moved, not a copy in the trash)" || fail "still in bob's drive / trash"
grep -q "moved across a shared drive boundary" /out/d-bob.log && pass "log: POST /sharings/drives/move" || fail "no drive move in log"
[ "$(cat "$B/$D1/$TAG-a.txt")" = "perso vers drive" ] && pass "content readable after the move" || fail "read after move"
NEWID=$(jget "$m" id)
[ "$NEWID" != "$OLD" ] && pass "new id across instances ($OLD -> $NEWID: server limitation, documented)" || pass "same id"

step "personal -> drive with a new name (move, then rename in the drive)"
mv "$B/Documents/$TAG/b.txt" "$B/$D1/$TAG-b renommé.txt" && settle /out/d-bob 30
$ALICE exists "/Drive Équipe/$TAG-b renommé.txt" && ! $ALICE exists "/Drive Équipe/b.txt" && pass "moved and renamed" || fail "rename after move: $($ALICE ls "/Drive Équipe" | tr '\n' '|')"

step "drive -> other drive of the same owner: same id, same history"
DID=$(id_of "$ALICE" "/Drive Équipe/$TAG-a.txt")
mv "$B/$D1/$TAG-a.txt" "$B/$D2/$TAG-a.txt" && settle /out/d-bob 30
[ "$(id_of "$ALICE" "/Drive Projets/$TAG-a.txt")" = "$DID" ] && pass "in Drive Projets with the same id ($DID)" || fail "id changed or missing: $(id_of "$ALICE" "/Drive Projets/$TAG-a.txt")"
! $ALICE exists "/Drive Équipe/$TAG-a.txt" && pass "gone from Drive Équipe" || fail "still in Drive Équipe"

step "drive -> personal"
mv "$B/$D2/$TAG-a.txt" "$B/Documents/$TAG/retour.txt" && settle /out/d-bob 30
[ "$($BOB content "$(id_of "$BOB" "/Documents/$TAG/retour.txt")")" = "perso vers drive" ] && pass "back in bob's drive (content ok)" || fail "drive -> personal"
! $ALICE exists "/Drive Projets/$TAG-a.txt" && pass "gone from the drive" || fail "still in drive"

step "folder with content: personal -> drive"
mv "$B/Documents/$TAG/Dossier" "$B/$D1/$TAG-Dossier" && settle /out/d-bob 30
$ALICE exists "/Drive Équipe/$TAG-Dossier/Sous/deux.txt" && $ALICE exists "/Drive Équipe/$TAG-Dossier/un.txt" && pass "subtree in the drive" || fail "subtree"
! $BOB exists "/Documents/$TAG/Dossier" && pass "gone from bob's drive" || fail "still in bob's drive"
for _ in $(seq 1 20); do [ -f "$B/$D1/$TAG-Dossier/Sous/deux.txt" ] && break; sleep 0.25; done
[ "$(cat "$B/$D1/$TAG-Dossier/Sous/deux.txt" 2>/dev/null)" = "deux" ] && pass "mount: content back from the drive's feed (new ids)" || fail "mount: $(ls -R "$B/$D1/$TAG-Dossier" 2>&1 | tr '\n' ' ')"
[ "$(ls "$B/$D1/$TAG-Dossier" | sort | tr '\n' ' ')" = "Sous un.txt " ] && pass "no duplicate entries" || fail "listing: $(ls "$B/$D1/$TAG-Dossier" | tr '\n' '|')"

step "offline: the move is queued, visible at once, replayed"
printf 'hors ligne\n' > "$B/Documents/$TAG/off.txt"; settle /out/d-bob 20
DEF4=$(ip route show default)
ip link set eth0 down
mv "$B/Documents/$TAG/off.txt" "$B/$D1/$TAG-off.txt" && [ -f "$B/$D1/$TAG-off.txt" ] && pass "offline mv: visible at the destination" || fail "offline mv"
twake-sync --data-dir /out/d-bob ops | grep -q move && pass "move queued" || fail "not queued: $(twake-sync --data-dir /out/d-bob ops)"
ip link set eth0 up; [ -n "$DEF4" ] && ip route replace $DEF4
settle /out/d-bob 40 || fail "settle after reconnect"
$ALICE exists "/Drive Équipe/$TAG-off.txt" && ! $BOB exists "/Documents/$TAG/off.txt" && pass "replayed: in the drive" || fail "offline move not replayed"

step "rename-over across drives: EXDEV, mv falls back to copy + delete"
printf 'source\n' > "$B/Documents/$TAG/over.txt"; printf 'cible\n' > "$B/$D1/$TAG-over.txt"; settle /out/d-bob 30
python3 -c 'import os,sys
try:
    os.rename(sys.argv[1], sys.argv[2]); print("renamed")
except OSError as e: print(e.errno)' "$B/Documents/$TAG/over.txt" "$B/$D1/$TAG-over.txt" > /out/d-exdev.txt
[ "$(cat /out/d-exdev.txt)" = 18 ] && pass "rename(2) over an existing item in another drive: EXDEV" || fail "got $(cat /out/d-exdev.txt)"
mv -f "$B/Documents/$TAG/over.txt" "$B/$D1/$TAG-over.txt" && settle /out/d-bob 30
[ "$($ALICE content "$(id_of "$ALICE" "/Drive Équipe/$TAG-over.txt")")" = "source" ] && pass "mv -f: target replaced (copy)" || fail "mv -f"

step "alice (owner): personal -> her own drive and back, same id"
mount_as alice /mnt/d-alice /out/d-alice
A=/mnt/d-alice
printf 'à la maison\n' > "$A/Documents/$TAG-own.txt"; settle /out/d-alice 30
OID=$(id_of "$ALICE" "/Documents/$TAG-own.txt")
mv "$A/Documents/$TAG-own.txt" "$A/Drive Équipe/$TAG-own.txt" && settle /out/d-alice 30
[ "$(id_of "$ALICE" "/Drive Équipe/$TAG-own.txt")" = "$OID" ] && pass "in her drive, same id ($OID)" || fail "owner move: $(id_of "$ALICE" "/Drive Équipe/$TAG-own.txt")"
mv "$A/Drive Équipe/$TAG-own.txt" "$A/Documents/$TAG-own.txt" && settle /out/d-alice 30
[ "$(id_of "$ALICE" "/Documents/$TAG-own.txt")" = "$OID" ] && pass "back, same id" || fail "owner move back"
[ "$(twake-sync --data-dir /out/d-alice ops --all | wc -l)" = 0 ] && pass "no op failed (a PATCH would get 422)" || fail "ops: $(twake-sync --data-dir /out/d-alice ops --all)"
for _ in $(seq 1 20); do [ -f "$B/$D1/$TAG-Dossier/un.txt" ] && break; sleep 0.25; done

step "cleanup"
for m in /mnt/d-bob /mnt/d-alice; do fusermount3 -u -z "$m"; done
sleep 1; pkill -TERM twake-sync; sleep 1
for p in "/Drive Équipe/$TAG-b renommé.txt" "/Drive Équipe/$TAG-Dossier" "/Drive Équipe/$TAG-off.txt" "/Drive Équipe/$TAG-over.txt" "/Documents/$TAG-own.txt"; do
  id=$(id_of "$ALICE" "$p") && $ALICE destroy "$id" > /dev/null 2>&1
done
id=$(id_of "$BOB" "/Documents/$TAG") && $BOB destroy "$id" > /dev/null 2>&1
grep -hE "WARN|ERROR" /out/d-bob.log /out/d-alice.log | cut -c1-220 | sed 's/^/  log: /' | head -20
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
