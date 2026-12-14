#!/usr/bin/env bash
# Dataset "sharing" (lot 5): the "small" dataset, plus a folder and a shared drive shared by alice
# with bob (read-write) and claire (read-only), invitations accepted automatically (Mailpit).
# Called by `bin/stack reset sharing` after alice, bob and claire are recreated. Arg 1: repo root.
# Details: infra/datasets/sharing/setup.py. Tokens live in a mode-700 temp dir, removed at the end.
set -euo pipefail
cd "$1"
"infra/datasets/small/load.sh" "$1"
TOK_DIR="$(mktemp -d)"; chmod 700 "$TOK_DIR"
trap 'rm -rf "$TOK_DIR"' EXIT
for u in alice bob claire; do bin/stack token "$u" io.cozy.files > "$TOK_DIR/$u.json"; done
ENV_FILE="$HOME/.config/tdesk/stack.env"
PASSWORD_bob="$(sed -n 's/^PASSWORD_bob=//p' "$ENV_FILE")" \
PASSWORD_claire="$(sed -n 's/^PASSWORD_claire=//p' "$ENV_FILE")" \
TOK_DIR="$TOK_DIR" python3 -I infra/datasets/sharing/setup.py
echo "dataset sharing loaded (alice -> bob rw, claire ro: folder \"Projet partagé\" and drive \"Drive Équipe\")"
