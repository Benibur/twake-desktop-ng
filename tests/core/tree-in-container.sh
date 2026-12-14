#!/usr/bin/env bash
# Tree operations in the FUSE mount (mkdir, rename/move, rename-over = atomic save, unlink, rmdir),
# online then offline with replay. Inside tdesk-e2e:22.04, against claire (writes allowed), in a
# dedicated top-level folder created through the API and destroyed at the end. See run.sh.
set -uo pipefail
export TWAKE_TOKEN_FILE=/out/token-claire.json
D="--data-dir /out/t-data --cache-dir /out/t-cache"
MNT=/mnt/twake-t
LOG=/out/t-mount.log
API="python3 -I /tests/srvapi.py /out/token-claire.json"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
step() { echo; echo "=== $* ==="; }
jget() { python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$1" "$2"; }
md5b64() { python3 -c 'import base64,hashlib,sys; print(base64.b64encode(hashlib.md5(open(sys.argv[1],"rb").read()).digest()).decode())' "$1"; }
# Waits until the engine reports "up_to_date" with an empty queue (written after each cycle).
settle() { # settle <timeout_s>
  local t; t=$(date +%s.%N)
  for _ in $(seq 1 $(($1 * 4))); do
    python3 -c 'import json,sys; s=json.load(open("/out/t-data/status.json")); sys.exit(0 if s["state"]=="up_to_date" and s["pending_ops"]==0 and s["at"]>float(sys.argv[1]) else 1)' "$t" 2>/dev/null && return 0
    sleep 0.25
  done; return 1; }
srv_exists() { $API exists "$1"; }

DIR="tdesk-tree-test-$(date +%s)"
step "setup: folder /$DIR on claire (API) with one file"
DIR_ID=$($API mkdir "$DIR") || { echo "cannot create test folder"; exit 1; }
twake-sync $D sync > /dev/null || fail "initial sync"
mkdir -p $MNT
twake-sync $D mount $MNT --poll 30 > $LOG 2>&1 &
MPID=$!
for _ in $(seq 1 50); do mountpoint -q $MNT && break; sleep 0.1; done
mountpoint -q $MNT && pass "mounted" || { fail "mount"; cat $LOG; exit 1; }
R="$MNT/$DIR"
printf 'version 1\n' > "$R/doc.txt"; settle 20 || fail "settle after first file"
DOC_ID=$(jget "$($API meta "/$DIR/doc.txt")" id); echo "doc.txt id: $DOC_ID"

step "mkdir (nested) and a file inside"
mkdir "$R/Projets été" && mkdir "$R/Projets été/Sous-dossier" && pass "mkdir in the mount" || fail "mkdir"
printf 'dans le sous-dossier\n' > "$R/Projets été/Sous-dossier/note.md"
settle 20 && pass "engine up to date" || fail "not settled"
srv_exists "/$DIR/Projets été/Sous-dossier/note.md" && pass "server: nested dirs + file created" || fail "server nested"
[ "$(getfattr --absolute-names --only-values -n user.twake.id "$R/Projets été")" != "" ] && \
  [[ "$(getfattr --absolute-names --only-values -n user.twake.id "$R/Projets été")" != tmp-* ]] && pass "dir has its server id" || fail "dir id"

step "rename and move"
mv "$R/Projets été/Sous-dossier/note.md" "$R/Projets été/Sous-dossier/note renommée.md" && pass "rename" || fail "rename"
mv "$R/Projets été/Sous-dossier" "$R/Déplacé" && pass "move dir to the parent with a new name" || fail "move dir"
NID=$(getfattr --absolute-names --only-values -n user.twake.id "$R/Déplacé/note renommée.md")
settle 20 || fail "not settled"
srv_exists "/$DIR/Déplacé/note renommée.md" && ! srv_exists "/$DIR/Projets été/Sous-dossier" \
  && pass "server: renamed + moved" || fail "server rename/move"
[ "$(jget "$($API meta "/$DIR/Déplacé/note renommée.md")" id)" = "$NID" ] && pass "same server id after rename/move ($NID)" || fail "id changed"

step "rename-over (atomic save: temp file + rename onto the original)"
python3 - "$R/doc.txt" <<'EOF' && pass "editor-style save done" || fail "atomic save"
import os, sys
p = sys.argv[1]; tmp = os.path.join(os.path.dirname(p), ".doc.txt.swp")
with open(tmp, "w") as f:
    f.write("version 2 (atomic save)\n"); f.flush(); os.fsync(f.fileno())
os.replace(tmp, p)
EOF
[ "$(cat "$R/doc.txt")" = "version 2 (atomic save)" ] && pass "local content is the new version" || fail "local content"
settle 20 || fail "not settled"
m=$($API meta "/$DIR/doc.txt"); echo "server: $m"
[ "$(jget "$m" id)" = "$DOC_ID" ] && pass "server: same id (new version of the target, not a new file)" || fail "target id changed"
[ "$(jget "$m" md5)" = "$(md5b64 "$R/doc.txt")" ] && pass "server: new content (md5 ok)" || fail "server content"
! srv_exists "/$DIR/.doc.txt.swp" && pass "server: no leftover temp file" || fail "temp file on server"
[ "$(getfattr --absolute-names --only-values -n user.twake.id "$R/doc.txt")" = "$DOC_ID" ] && pass "local xattr id = target id" || fail "local id"

step "rename-over with a source already on the server"
printf 'brouillon\n' > "$R/brouillon.txt"; settle 20
BR_ID=$(jget "$($API meta "/$DIR/brouillon.txt")" id)
mv "$R/brouillon.txt" "$R/doc.txt" && pass "mv onto doc.txt" || fail "mv over"
settle 20 || fail "not settled"
m=$($API meta "/$DIR/doc.txt")
[ "$(jget "$m" id)" = "$DOC_ID" ] && [ "$(jget "$m" md5)" = "$(md5b64 "$R/doc.txt")" ] && pass "server: doc.txt new version = brouillon content" || fail "server doc.txt"
[ "$(jget "$($API info "$BR_ID")" trashed)" = "True" ] && pass "server: old brouillon.txt in the trash" || fail "brouillon not trashed"

TRASHED="$BR_ID"
step "unlink and rmdir (to the Twake trash)"
DEPL_ID=$(getfattr --absolute-names --only-values -n user.twake.id "$R/Déplacé"); TRASHED="$TRASHED $NID $DEPL_ID"
rmdir "$R/Déplacé" 2>/dev/null && fail "rmdir of a non-empty dir succeeded" || pass "rmdir non-empty -> ENOTEMPTY"
rm "$R/Déplacé/note renommée.md" && rmdir "$R/Déplacé" && pass "rm + rmdir" || fail "rm/rmdir"
[ ! -e "$R/Déplacé" ] && pass "gone locally" || fail "still visible"
settle 20 || fail "not settled"
[ "$(jget "$($API info "$NID")" trashed)" = "True" ] && pass "server: file in the trash" || fail "file not trashed"
! srv_exists "/$DIR/Déplacé" && pass "server: dir gone from the tree (trash)" || fail "dir still there"

step "offline: mkdir, create, rename, move, delete while eth0 is down, then replay"
DEF4=$(ip route show default)
printf 'à supprimer\n' > "$R/a-supprimer.txt"; printf 'à renommer\n' > "$R/a-renommer.txt"; settle 20
TRASHED="$TRASHED $(getfattr --absolute-names --only-values -n user.twake.id "$R/a-supprimer.txt")"
$API create "$DIR_ID" "serveur.txt" "créé sur le serveur" > /dev/null
for _ in $(seq 1 50); do [ -e "$R/serveur.txt" ] && break; sleep 0.1; done
[ -e "$R/serveur.txt" ] && [ "$(getfattr --absolute-names --only-values -n user.twake.state "$R/serveur.txt")" = online ] \
  && pass "server-side file visible within 5 s (realtime), not downloaded" || fail "server file not seen"
ip link set eth0 down
printf 'écrasé hors ligne\n' > "$R/serveur.txt" && pass "offline overwrite (O_TRUNC) of a never-downloaded file" || fail "offline overwrite"
mkdir "$R/Hors ligne" && printf 'créé hors ligne\n' > "$R/Hors ligne/nouveau.txt" \
  && mv "$R/a-renommer.txt" "$R/Hors ligne/renommé hors ligne.txt" && rm "$R/a-supprimer.txt" \
  && mv "$R/Projets été" "$R/Hors ligne/Projets été" && pass "offline tree changes accepted" || fail "offline changes"
twake-sync $D ops > /out/t-ops-offline.txt; echo "queued: $(wc -l < /out/t-ops-offline.txt) ops ($(cut -c1-60 /out/t-ops-offline.txt | tr '\n' ' '))"
ls -R "$R" | head -20 | sed 's/^/  /'
ip link set eth0 up; [ -n "$DEF4" ] && ip route replace $DEF4
t0=$(date +%s.%N)
settle 60 && pass "replayed in $(python3 -c "print(f'{$(date +%s.%N) - $t0:.1f}')") s after reconnection" || fail "no replay"
$API ls "/$DIR" | sed 's/^/  server: /'; $API ls "/$DIR/Hors ligne" | sed 's/^/  server Hors ligne\/: /'
srv_exists "/$DIR/Hors ligne/nouveau.txt" && srv_exists "/$DIR/Hors ligne/renommé hors ligne.txt" \
  && srv_exists "/$DIR/Hors ligne/Projets été" && ! srv_exists "/$DIR/a-supprimer.txt" && ! srv_exists "/$DIR/a-renommer.txt" \
  && pass "server matches the offline changes" || fail "server after replay"
[ "$($API content "$(jget "$($API meta "/$DIR/serveur.txt")" id)")" = "écrasé hors ligne" ] \
  && pass "server: overwritten content of serveur.txt" || fail "serveur.txt content"

step "local tree == server tree"
python3 - "$DIR" > /out/t-compare.txt <<'EOF'
import json, subprocess, sys
d = sys.argv[1]
loc = json.loads(subprocess.run(["twake-sync", "--data-dir", "/out/t-data", "dump"], capture_output=True, text=True).stdout)
srv = json.loads(subprocess.run(["python3", "-I", "/tests/walk_server.py", "/out/token-claire.json"], capture_output=True, text=True).stdout)
pick = lambda e: {p: (v["type"], v["id"], v["size"], v["md5"]) for p, v in e["entries"].items() if p.startswith("/" + d)}
a, b = pick(loc), pick(srv)
print(len(a), len(b), a == b)
for p in sorted(set(a) | set(b)):
    if a.get(p) != b.get(p): print("DIFF", p, a.get(p), b.get(p))
EOF
head -5 /out/t-compare.txt
[ "$(head -1 /out/t-compare.txt | cut -d' ' -f3)" = True ] && pass "identical ($(head -1 /out/t-compare.txt | cut -d' ' -f1) entries)" || fail "trees differ"

step "cleanup"
kill -TERM $MPID; wait $MPID
mountpoint -q $MNT && fail "still mounted" || pass "unmounted"
$API destroy "$DIR_ID" > /dev/null && pass "test folder destroyed on claire"
for id in $TRASHED; do $API purge "$id" > /dev/null || echo "  (could not purge $id from the trash)"; done
grep -E "WARN|ERROR" $LOG | cut -c1-200 | sed 's/^/  log: /' | head -20
echo; echo "=== $FAILS failure(s) ==="
exit $FAILS
