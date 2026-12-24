# shellcheck shell=bash
# Read-only probe of a Linux test VM, piped to `ssh … bash -s` by infra/vm-dashboard/runner.py.
# Prints key=value lines only (parsed against a whitelist by the runner); never prints secrets.
uid="$(id -u)"; export XDG_RUNTIME_DIR="/run/user/$uid"
v="$(dpkg-query -W -f '${Version}' twake-desktop-ng 2>/dev/null || rpm -q --qf '%{VERSION}' twake-desktop-ng 2>/dev/null || true)"
case "$v" in *"not installed"*) v="" ;; esac
echo "version=$v"
echo "app=$(pgrep -f '^/opt/Twake Desktop NG/twake-desktop-ng' >/dev/null && echo 1 || echo 0)"
echo "service=$(systemctl --user is-active twake-sync.service 2>/dev/null)"
echo "offline=$(sudo -n nft list table inet tdesk_offline >/dev/null 2>&1 && echo 1 || echo 0)"
echo "uptime=$(cut -d. -f1 /proc/uptime)"
