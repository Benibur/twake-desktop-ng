#!/usr/bin/env bash
# Nautilus extension (app/linux/nautilus) against a real twake-sync mount of instance ui, in Nautilus 46
# (Ubuntu 24.04 container tdesk-nautilus, Xvfb, X11 backend driven with xdotool): emblems from the
# user.twake.state xattr (grid and list views), context menu « Toujours conserver sur cet appareil » /
# « Libérer de l'espace » and their effect. Screenshots in $OUT (default /tmp/tdesk-nautilus).
# Usage: tests/nautilus/run.sh [outdir]
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
OUT="${1:-/tmp/tdesk-nautilus}"; rm -rf "$OUT"; mkdir -p "$OUT"; chmod 700 "$OUT"   # holds a token
[ -x core/target/release/twake-sync ] || { echo "build twake-sync first (core/README.md)" >&2; exit 1; }
docker image inspect tdesk-nautilus:24.04 >/dev/null 2>&1 || docker build -t tdesk-nautilus:24.04 infra/nautilus
bin/stack account ui > "$OUT/account-ui.json"
C=tdesk-nautilus-test
docker rm -f $C >/dev/null 2>&1 || true
trap 'docker rm -f $C >/dev/null 2>&1; rm -f "$OUT/account-ui.json"' EXIT
docker run -d --name $C --init --ulimit core=0 --device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  -v "$PWD/core/target/release/twake-sync:/usr/local/bin/twake-sync:ro" -v "$PWD/app/linux:/ext:ro" \
  -v "$PWD/tests/nautilus:/tests:ro" -v "$OUT:/out" tdesk-nautilus:24.04 /tests/start.sh >/dev/null
for _ in $(seq 1 60); do docker logs $C 2>&1 | grep -q READY && break; sleep 0.5; done
x() { docker exec $C bash -c ". /tmp/session.env; $1"; }
state() { x "getfattr -n user.twake.state --only-values \"/root/Twake Drive/Projets/$1\" 2>/dev/null"; }
shot() { x "import -window root /out/$1"; }
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 (got '$2', want '$3')"; fail=$((fail+1)); fi; }

x 'twake-sync rpc pin "{\"path\":\"/Projets/Lancement 2027\"}" >/dev/null'
for _ in $(seq 1 30); do [ "$(state 'Lancement 2027/Budget 2027.xlsx')" = pinned ] && break; sleep 0.5; done
check "xattr : dossier épinglé" "$(state 'Lancement 2027')" pinned
docker exec -d $C bash -c '. /tmp/session.env; GSK_RENDERER=cairo GDK_BACKEND=x11 nautilus --new-window "/root/Twake Drive/Projets" > /tmp/nautilus.log 2>&1'
sleep 8
x 'python3 -c "import gi; gi.require_version(\"Nautilus\", \"4.0\")"' && echo "  ok   python3-nautilus (API 4.0)"
shot 01-grille-emblemes.png
x 'xdotool mousemove 450 125 click 3'; sleep 1.5; shot 02-menu-epingle.png
x 'xdotool mousemove 530 443 click 1'; sleep 3; shot 03-apres-liberer.png   # « Libérer de l'espace »
check "« Libérer de l'espace » : dossier en ligne" "$(state 'Lancement 2027')" online
check "« Libérer de l'espace » : contenu supprimé" "$(state 'Lancement 2027/Budget 2027.xlsx')" online
x 'xdotool mousemove 450 125 click 3'; sleep 1.5; shot 04-menu-en-ligne.png
x 'xdotool mousemove 580 443 click 1'; sleep 4                            # « Toujours conserver… »
check "« Toujours conserver » : dossier épinglé" "$(state 'Lancement 2027')" pinned
check "« Toujours conserver » : contenu téléchargé" "$(state 'Lancement 2027/Budget 2027.xlsx')" pinned
x 'xdotool key ctrl+1; sleep 1; xdotool mousemove 700 400 click 1'; sleep 1; shot 05-liste-emblemes.png
x 'twake-sync rpc unpin "{\"path\":\"/Projets/Lancement 2027\"}" >/dev/null'
echo "Captures : $OUT/0*.png (vérifier visuellement les emblèmes) — nautilus: $pass ok, $fail failed"
[ "$fail" = 0 ]
