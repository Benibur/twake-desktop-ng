#!/usr/bin/env bash
# Network cut of the Windows VM (dockur exposes no QMP): rules in the FORWARD chain of the
# tdesk-vm-windows container, between the guest bridge and the outside. SSH into the guest keeps
# working (inbound DNAT, replies are not matched); everything the guest initiates is dropped (DROP,
# not REJECT: like a real cut, connections time out).
# Usage: tests/windows/net.sh down | up | status
set -euo pipefail
[ -n "${DOCKER_HOST:-}" ] || [ ! -f /etc/profile.d/devtools.sh ] || . /etc/profile.d/devtools.sh
C=tdesk-vm-windows
case "${1:-status}" in down|up) "$(dirname "$0")/../../bin/stream" vm check windows || exit $? ;; esac   # docs/organisation.md § 3
rule=(FORWARD -i docker ! -o docker -m conntrack --ctstate NEW -m comment --comment tdesk-netcut -j DROP)
est=(FORWARD -i docker ! -o docker -p tcp ! --sport 22 -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment tdesk-netcut-est -j DROP)
case "${1:-status}" in
  down)
    docker exec "$C" iptables -C "${rule[@]}" 2>/dev/null || docker exec "$C" iptables -I "${rule[@]}"
    # Also cut connections already open by the guest (keep-alive HTTPS, realtime WebSocket),
    # but not the replies of inbound SSH (those leave the guest with source port 22).
    docker exec "$C" iptables -C "${est[@]}" 2>/dev/null \
      || docker exec "$C" iptables -I "${est[@]}"
    echo "windows VM network: down"
    ;;
  up)
    while docker exec "$C" iptables -D "${rule[@]}" 2>/dev/null; do :; done
    while docker exec "$C" iptables -D "${est[@]}" 2>/dev/null; do :; done
    echo "windows VM network: up"
    ;;
  status) n="$(docker exec "$C" iptables -S FORWARD | grep -c tdesk-netcut || true)"; [ "$n" = 0 ] && echo up || echo down ;;
  *) sed -n 2,7p "$0"; exit 2 ;;
esac
