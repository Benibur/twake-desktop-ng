#!/bin/sh
# GNOME Remote Desktop in "desktop sharing" mode on the test VMs: RDP shows the auto-login session of
# user tdesk (the desktop the smoke tests drive), not a remote-login greeter. Runs as root, from cloud-init
# (bin/vm build) or on a running VM (bin/vm rdp-setup). Passwords from the environment:
# TDESK_USER_PASSWORD, TDESK_RDP_PASSWORD. Expects tdesk-session-setup(.service) next to this script.
#
# Why not GNOME's "remote login" (system mode): the handover from the greeter to the client never
# happens with auto-login (Ubuntu 24.04: "No connection waiting for handover", white screen, closed
# after 30 s), and on Fedora a remote login ends the local session.
set -eu
here=$(dirname "$0")
: "${TDESK_USER_PASSWORD:?}" "${TDESK_RDP_PASSWORD:?}"
home=/home/tdesk; grd="$home/.local/share/gnome-remote-desktop"

# System mode off (it would also listen on 3389).
grdctl --system rdp disable >/dev/null 2>&1 || true
systemctl disable --now gnome-remote-desktop.service >/dev/null 2>&1 || true

# Self-signed TLS certificate for the user daemon.
install -d -o tdesk -g tdesk -m 700 "$home/.local" "$home/.local/share" "$grd" "$home/.config" "$home/.config/tdesk-vm"
if [ ! -f "$grd/tls.key" ]; then
  openssl req -new -x509 -days 3650 -nodes -subj "/CN=$(hostname)" -newkey rsa:2048 \
    -keyout "$grd/tls.key" -out "$grd/tls.crt" 2>/dev/null
  chown tdesk:tdesk "$grd/tls.key" "$grd/tls.crt"; chmod 600 "$grd/tls.key"
fi

# Settings as system dconf defaults (RDP on, full control).
mkdir -p /etc/dconf/db/local.d
cat > /etc/dconf/db/local.d/10-tdesk-rdp <<EOF
[org/gnome/desktop/remote-desktop/rdp]
enable=true
view-only=false
tls-cert='$grd/tls.crt'
tls-key='$grd/tls.key'
EOF
dconf update

# Passwords for the session helper (test VM only), then the helper and both user units.
umask 077
printf 'USER_PASSWORD=%s\nRDP_PASSWORD=%s\n' "$TDESK_USER_PASSWORD" "$TDESK_RDP_PASSWORD" > "$home/.config/tdesk-vm/secrets"
chown tdesk:tdesk "$home/.config/tdesk-vm/secrets"
install -D -m 755 "$here/tdesk-session-setup" /usr/local/libexec/tdesk-session-setup
install -D -m 644 "$here/tdesk-session-setup.service" /etc/systemd/user/tdesk-session-setup.service
systemctl --global enable tdesk-session-setup.service gnome-remote-desktop.service
echo "rdp: desktop sharing mode set up"
