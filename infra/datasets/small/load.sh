#!/usr/bin/env bash
# Dataset "small": the mockup's tree + edge cases for alice; a minimal tree for bob and claire.
# Called by `bin/stack reset small` after the instances are recreated. Arg 1: repo root.
set -euo pipefail
cd "$1"
S="${TDESK_STACK_DOMAIN:-cozy.tdesk.dev.sonadresse.com}"   # exported by bin/stack
cli() { docker compose -f infra/stack/compose.yml --env-file "$HOME/.config/tdesk/stack.env" exec -T stack cozy-stack "$@"; }
cli files import --domain "alice.$S" --from /datasets/small/tree --to /
for u in bob claire; do
  cli files import --domain "$u.$S" --from /datasets/small/tree/Documents --to /Documents
done
echo "dataset small loaded (alice: full tree, bob/claire: Documents)"
