#!/usr/bin/env bash
# Checks the access rules of the Twake Desktop NG test channel through the real public chain (nginx -> dev-hub
# Caddy): the download page needs the SSO, the update feed answers only with a valid bearer token (deny by
# default, same 404 as an unknown name). Never prints the token.
# Usage: tests/packaging/check-feed.sh [file under the feed, default test/test-linux.yml]
set -uo pipefail
ENV="${TDESK_UPDATES_ENV:-$HOME/.config/dev-hub/tdesk-updates.env}"
FILE="${1:-test/test-linux.yml}"
U=https://updates.tdesk.dev.sonadresse.com
B=https://builds.tdesk.dev.sonadresse.com
TOK="$(sed -n 's/^TDESK_UPDATES_TOKEN=//p' "$ENV" | head -1)"
fail=0
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1 ($3)"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi
}
check "builds page, anonymous -> SSO redirect" 302 "$(code "$B/")"
check "feed, no token" 404 "$(code "$U/$FILE")"
check "feed, wrong token" 404 "$(code -H 'Authorization: Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' "$U/$FILE")"
check "feed, empty bearer" 404 "$(code -H 'Authorization: Bearer ' "$U/$FILE")"
check "feed, token as query string" 404 "$(code "$U/$FILE?token=$TOK")"
check "feed, token in another header" 404 "$(code -H "X-Token: $TOK" "$U/$FILE")"
check "feed, valid token" 200 "$(code -H @<(printf 'Authorization: Bearer %s\n' "$TOK") "$U/$FILE")"
check "feed, valid token, missing file" 404 "$(code -H @<(printf 'Authorization: Bearer %s\n' "$TOK") "$U/nope.yml")"
exit $fail
