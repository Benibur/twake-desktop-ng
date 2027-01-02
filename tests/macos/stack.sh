#!/usr/bin/env bash
# A small Twake server on this Mac, for tests/macos/finder.py: CouchDB and cozy-stack in Docker, in plain HTTP on 127.0.0.1.
# (`bin/stack` needs a domain name with its certificate.) Nothing in it is worth keeping, and nothing else is touched.
# Usage: tests/macos/stack.sh up                 start it, empty; does nothing when it already answers
#        tests/macos/stack.sh account <space>    JSON account on <space>.<domain>, same fields as `bin/stack account`; the space
#                                                is created if needed
#        tests/macos/stack.sh documents <space>  writes documents ({"docs": [...]} on stdin) straight into the database of the
#                                                files: seconds, where the server takes an hour to import 100 000 files
#        tests/macos/stack.sh down               remove it, with all it holds
# Env:   TDESK_FINDER_PORT    port in the address of the spaces (default 18180). The server listens on the next one: in between,
#                             finder.py cuts the network when a test wants it
#        TDESK_FINDER_DOMAIN  default tdesk.localhost. A macOS that does not know the names under localhost needs a public one
#                             that leads to 127.0.0.1, such as localtest.me
set -euo pipefail
NAME=tdesk-finder; PORT="${TDESK_FINDER_PORT:-18180}"; LISTEN=$((PORT + 1)); DOMAIN="${TDESK_FINDER_DOMAIN:-tdesk.localhost}"
SCOPE=(io.cozy.files io.cozy.settings:GET io.cozy.apps:GET io.cozy.sharings:GET)

cli() { docker exec "$NAME-stack" cozy-stack "$@"; }
answers() { curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$LISTEN/version" 2>/dev/null; }
random() { openssl rand -hex 16; }
base() { cli instances ls | awk -v d="$1" '$1 == d { print $NF }'; }   # name of the database of a space

case "${1:-help}" in
  up)
    ! answers || exit 0
    "$0" down
    secret="$(random)"   # stays in the two containers
    docker network create "$NAME" >/dev/null
    docker run -d --name "$NAME-couchdb" --network "$NAME" --network-alias couchdb --memory 1g \
      -e COUCHDB_USER=cozy -e COUCHDB_PASSWORD="$secret" couchdb:3.4 >/dev/null
    docker run -d --name "$NAME-stack" --platform linux/amd64 --network "$NAME" --memory 1g -p "127.0.0.1:$LISTEN:$LISTEN" \
      -e COUCHDB_PASSWORD="$secret" -e COZY_ADMIN_PASSPHRASE="$secret" cozy/cozy-stack:1.6.78 \
      cozy-stack serve --dev --host 0.0.0.0 --port "$LISTEN" --subdomains flat --fs-url file:///var/lib/cozy/storage \
      --couchdb-url "http://cozy:$secret@couchdb:5984/" >/dev/null
    for _ in $(seq 120); do ! answers || exit 0; sleep 1; done
    docker logs --tail 20 "$NAME-stack" >&2; echo "the server does not answer" >&2; exit 1 ;;
  account)
    d="${2:?space}.$DOMAIN:$PORT"
    [ -n "$(base "$d")" ] ||
      cli instances add "$d" --locale fr --email test@example.invalid --public-name Finder --passphrase "$(random)" >/dev/null
    client="$(cli instances client-oauth --json "$d" http://localhost/twake-desktop-ng/oauth/callback "tdesk-tests (finder)" \
      github.com/Benibur/twake-desktop-ng)"
    id="$(python3 -I -c 'import json, sys; print(json.load(sys.stdin)["client_id"])' <<<"$client")"
    python3 -I -c 'import json, sys, time
c = json.loads(sys.argv[2])
print(json.dumps({"version": 1, "instance": sys.argv[1], "client_id": c["client_id"], "client_secret": c["client_secret"],
  "registration_access_token": c.get("registration_access_token", ""), "access_token": sys.argv[3], "refresh_token": sys.argv[4],
  "scope": sys.argv[5], "updated_at": time.time()}))' \
      "http://$d" "$client" "$(cli instances token-oauth "$d" "$id" "${SCOPE[@]}")" \
      "$(cli instances refresh-token-oauth "$d" "$id" "${SCOPE[@]}")" "${SCOPE[*]}" ;;
  documents)
    db="$(base "${2:?space}.$DOMAIN:$PORT")"; : "${db:?no such space}"
    docker exec -i "$NAME-couchdb" sh -c 'curl -fsS -o /dev/null -u "$COUCHDB_USER:$COUCHDB_PASSWORD" -H "Content-Type: application/json" \
      --data-binary @- "http://localhost:5984/$1%2Fio-cozy-files/_bulk_docs"' _ "$db" ;;
  down)
    docker rm -f -v "$NAME-stack" "$NAME-couchdb" >/dev/null 2>&1 || true
    docker network rm "$NAME" >/dev/null 2>&1 || true ;;
  *) sed -n '2,15p' "$0" ;;
esac
