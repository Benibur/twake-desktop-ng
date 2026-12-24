#!/usr/bin/env bash
# Dashboard action "resume": starts a stopped VM KEEPING its state (bin/vm resume / bin/vm-windows up), and does
# nothing when it already runs (both commands would otherwise kill and recreate a running VM's container).
# Never `bin/vm start` (fresh overlay = state wiped). Usage: infra/vm-dashboard/resume-if-stopped.sh <vm>
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
vm="${1:?vm}"
case "$vm" in ubuntu|fedora|windows) ;; *) echo "unknown vm $vm" >&2; exit 2 ;; esac
bin/stream vm check "$vm" || exit $?
if [ "$(docker inspect -f '{{.State.Status}}' "tdesk-vm-$vm" 2>/dev/null)" = running ]; then echo "$vm already running"; exit 0; fi
if [ "$vm" = windows ]; then exec bin/vm-windows up; else exec bin/vm resume "$vm"; fi
