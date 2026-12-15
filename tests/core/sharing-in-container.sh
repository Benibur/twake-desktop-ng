#!/usr/bin/env bash
# Lot 5: shared folders and shared drives (dataset "sharing": `bin/stack reset sharing`).
# Inside tdesk-e2e:22.04. claire is a read-only member (folder "Projet partagé" and drive
# "Drive Équipe"): reads work, every change is refused with EACCES. bob is a read-write member:
# his changes in the drive go through /sharings/drives/:id/... and are checked on alice's side;
# alice's changes in the drive reach bob through the drive's own changes feed.
set -uo pipefail
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
jget() { python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$1" "$2"; }
md5b64() { python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1"; }
ALICE="python3 -I /tests/srvapi.py /out/token.json"
BOB="python3 -I /tests/srvapi.py /out/token-bob.json"
# The platform's "Partages reçus" folder is hidden, its content shown at the root (2.3).
F="Projet partagé"
DRV="Drives partagés/Drive Équipe"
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
  settle "$3" 20 || true
}
ERR=/out/s-err.txt
eacces() { grep -q "Permission denied" $ERR; }

step "claire (read-only member)"
cp /out/token-claire.json /out/token-claire.json 2>/dev/null
mount_as claire /mnt/s-claire /out/s-claire
C=/mnt/s-claire
twake-sync --data-dir /out/s-claire stats | python3 -c 'import json,sys; s=json.load(sys.stdin)["shares"]; print("shares:", [(x["kind"], x["name"], x["read_only"]) for x in s])'
[ -d "$C/$F" ] && [ -d "$C/$DRV" ] && pass "shared folder (at the root) and drive (Drives partagés) visible" || fail "missing: $(ls "$C" "$C/Drives partagés" 2>&1 | tr '\n' ' ')"
[ ! -e "$C/Partages reçus" ] && pass "technical folder \"Partages reçus\" hidden (2.3)" || fail "\"Partages reçus\" shown: $(ls "$C/Partages reçus" | tr '\n' ' ')"
[ ! -e "$C/Drive Équipe.url" ] && ! ls "$C" | grep -q '[.]url$' && pass "shortcuts of the shared drives hidden at the root (2.4)" || fail "shortcut shown: $(ls "$C" | tr '\n' ' ')"
grep -q "Alice" "$C/$F/Lisez-moi.txt" && pass "read in the shared folder" || fail "read folder"
A_CHARTE=$($ALICE meta "/Drive Équipe/Charte.txt")
[ "$(md5b64 "$C/$DRV/Charte.txt")" = "$(jget "$A_CHARTE" md5)" ] && pass "read in the drive (download through /sharings/drives/:id/download), md5 = alice's" || fail "read drive"
[ -f "$C/$DRV/Réunions/Ordre du jour.txt" ] && pass "drive sub-folder listed" || fail "drive subfolder"
echo x 2> $ERR > "$C/$F/nouveau.txt"; eacces && pass "create in read-only folder -> EACCES" || fail "create allowed: $(cat $ERR)"
echo x 2> $ERR >> "$C/$F/Planning.txt"; eacces && pass "modify in read-only folder -> EACCES" || fail "modify allowed"
rm "$C/$F/Planning.txt" 2> $ERR; eacces && pass "delete in read-only folder -> EACCES" || fail "delete allowed"
mv "$C/$F/Planning.txt" "$C/$F/P2.txt" 2> $ERR; eacces && pass "rename in read-only folder -> EACCES" || fail "rename allowed"
mkdir "$C/$F/Sous" 2> $ERR; eacces && pass "mkdir in read-only folder -> EACCES" || fail "mkdir allowed"
echo x 2> $ERR > "$C/$DRV/nouveau.txt"; eacces && pass "create in read-only drive -> EACCES" || fail "drive create allowed"
rm "$C/$DRV/Charte.txt" 2> $ERR; eacces && pass "delete in read-only drive -> EACCES" || fail "drive delete allowed"
mkdir "$C/Drives partagés/X" 2> $ERR; eacces && pass "mkdir in \"Drives partagés\" -> EACCES" || fail "mkdir in Drives partagés"
echo ok > "$C/Documents/claire-ok.txt" && pass "personal drive still writable" || fail "personal write"
settle /out/s-claire 20 || fail "claire settle"
[ "$(twake-sync --data-dir /out/s-claire ops --all | wc -l)" = 0 ] && pass "nothing queued for the shares" || fail "ops queued: $(twake-sync --data-dir /out/s-claire ops --all)"

step "bob (read-write member): changes in the drive"
mount_as bob /mnt/s-bob /out/s-bob
B=/mnt/s-bob
printf 'écrit par Bob dans le drive\n' > "$B/$DRV/de-bob.txt" && pass "create in the drive" || fail "create in drive"
mkdir "$B/$DRV/Dossier Bob" && printf 'note\n' > "$B/$DRV/Dossier Bob/note.txt" && pass "mkdir + file in the drive" || fail "mkdir in drive"
printf 'Charte modifiée par Bob\n' > "$B/$DRV/Charte.txt" && pass "modify a drive file" || fail "modify"
printf "à déplacer\n" > "$B/$DRV/A déplacer.txt"; settle /out/s-bob 20
mv "$B/$DRV/A déplacer.txt" "$B/$DRV/Réunions/Déplacé par Bob.txt" && pass "move + rename inside the drive" || fail "move"
settle /out/s-bob 30 && pass "bob up to date" || fail "bob settle"
m=$($ALICE meta "/Drive Équipe/de-bob.txt" 2>/dev/null) && [ "$(jget "$m" md5)" = "$(md5b64 "$B/$DRV/de-bob.txt")" ] && pass "alice's drive: de-bob.txt (md5 ok)" || fail "alice: de-bob.txt"
$ALICE exists "/Drive Équipe/Dossier Bob/note.txt" && pass "alice's drive: Dossier Bob/note.txt" || fail "alice: Dossier Bob"
[ "$($ALICE content "$(jget "$A_CHARTE" id)")" = "Charte modifiée par Bob" ] && pass "alice's drive: Charte.txt new version (same id)" || fail "alice: Charte"
$ALICE exists "/Drive Équipe/Réunions/Déplacé par Bob.txt" && ! $ALICE exists "/Drive Équipe/A déplacer.txt" && pass "alice's drive: moved/renamed" || fail "alice: move"
rm "$B/$DRV/de-bob.txt" && settle /out/s-bob 20
DEBOB=$(jget "$m" id)
[ "$(jget "$($ALICE info "$DEBOB")" trashed)" = True ] && pass "delete in the drive -> alice's trash" || fail "drive delete"

step "alice changes the drive -> bob sees it (drive changes feed)"
DROOT=$(jget "$($ALICE meta "/Drive Équipe")" id)
$ALICE create "$DROOT" "d-alice.txt" "nouveau fichier d'Alice" > /dev/null
for _ in $(seq 1 40); do [ -e "$B/$DRV/d-alice.txt" ] && break; sleep 0.25; done
[ "$(cat "$B/$DRV/d-alice.txt" 2>/dev/null)" = "nouveau fichier d'Alice" ] && pass "bob: d-alice.txt visible and readable (<10 s)" || fail "bob: d-alice.txt missing"

step "bob: shared folder (synchronized sharing, read-write)"
printf 'réponse de Bob\n' > "$B/$F/Réponse Bob.txt" && pass "create in the shared folder" || fail "create in shared folder"
settle /out/s-bob 20 || fail "bob settle"
for _ in $(seq 1 60); do $ALICE exists "/Projet partagé/Réponse Bob.txt" && break; sleep 1; done
$ALICE exists "/Projet partagé/Réponse Bob.txt" && pass "alice receives it (replicated by the stack)" || fail "not replicated to alice"

step "move between the personal drive and a shared drive"
printf 'perso\n' > "$B/Documents/perso.txt"; settle /out/s-bob 20
mv "$B/Documents/perso.txt" "$B/$DRV/perso.txt" && pass "mv personal -> drive (rename(2), sent as POST /sharings/drives/move: see drives-in-container.sh)" || fail "mv across"
settle /out/s-bob 20
$ALICE exists "/Drive Équipe/perso.txt" && ! $BOB exists "/Documents/perso.txt" && pass "file now in the drive, gone from the personal drive" || fail "cross move"

step "cleanup (bob's and claire's test files; the dataset stays)"
for m in /mnt/s-claire /mnt/s-bob; do fusermount3 -u -z "$m"; done
sleep 1; pkill -TERM twake-sync; sleep 1
$ALICE destroy "$($ALICE meta "/Drive Équipe/Dossier Bob" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')" > /dev/null 2>&1
for p in "/Drive Équipe/d-alice.txt" "/Drive Équipe/perso.txt" "/Drive Équipe/Réunions/Déplacé par Bob.txt" "/Projet partagé/Réponse Bob.txt"; do
  id=$($ALICE meta "$p" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' 2>/dev/null) && $ALICE destroy "$id" > /dev/null 2>&1
done
grep -hE "WARN|ERROR" /out/s-claire.log /out/s-bob.log | cut -c1-200 | sed 's/^/  log: /' | head -20
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
