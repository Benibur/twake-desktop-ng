#!/usr/bin/env bash
# Sync engine edge cases (tests/core/edge.py), against the dedicated empty instance "edge"
# (`bin/stack reset edge`). Inside tdesk-e2e:22.04. Run by `ONLY=edge tests/core/run.sh`;
# EDGE_ONLY=EDGE-MV,EDGE-DL-01 selects scenarios (id prefixes). See docs/tests/catalogue.md.
exec python3 -I /tests/edge.py "$@"
