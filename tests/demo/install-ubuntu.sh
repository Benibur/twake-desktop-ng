#!/usr/bin/env bash
# Install the lot 2 and lot 3 prototypes into the Ubuntu test VM, so Ben can try them over RDP:
#  - twake-sync (Rust + FUSE) as a systemd --user service, mounting alice's Drive in ~/Twake Drive
#    (+ Nautilus bookmark);
#  - the offline OnlyOffice editor prototype, set as the default app for docx/xlsx/pptx: double-click a
#    document in ~/Twake Drive, edit, Ctrl+S -> "<name>-saved.<ext>" is written next to it, hence
#    uploaded to Twake by twake-sync.
# Usage: tests/demo/install-ubuntu.sh [instance]   (default: alice; the VM must be running: bin/vm resume ubuntu)
set -euo pipefail
cd "$(dirname "$0")/../.."
INSTANCE="${1:-alice}"
OO=prototypes/onlyoffice-local
BIN=core/target/release/twake-sync
[ -x "$BIN" ] || { echo "missing $BIN: build it first (see core/README.md)" >&2; exit 1; }
[ -d "$OO/vendor/ds-min" ] || { echo "missing $OO/vendor: run $OO/scripts/fetch-assets.sh" >&2; exit 1; }
vm() { bin/vm ssh ubuntu "$@"; }
vm true || { echo "Ubuntu VM not reachable: bin/vm resume ubuntu" >&2; exit 1; }

echo "== twake-sync"
vm 'mkdir -p ~/.local/bin ~/.config/twake ~/.local/share/twake ~/.cache/twake "$HOME/Twake Drive" && chmod 700 ~/.config/twake'
vm 'systemctl --user stop twake-sync 2>/dev/null || true; fusermount3 -u "$HOME/Twake Drive" 2>/dev/null || true'
vm 'cat > ~/.local/bin/twake-sync' < "$BIN"
vm 'chmod +x ~/.local/bin/twake-sync'
# OAuth token straight into the VM (mode 600), never written on the host disk.
bin/stack token "$INSTANCE" io.cozy.files | vm 'umask 077; cat > ~/.config/twake/tok.json'
vm 'mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/twake-sync.service' <<'EOF'
[Unit]
Description=Twake Desktop NG prototype: Twake Drive mounted in ~/Twake Drive (FUSE)
After=network-online.target

[Service]
ExecStart=%h/.local/bin/twake-sync --token-file %h/.config/twake/tok.json --data-dir %h/.local/share/twake --cache-dir %h/.cache/twake mount "%h/Twake Drive"
ExecStopPost=-/usr/bin/fusermount3 -u -z "%h/Twake Drive"
Restart=on-failure

[Install]
WantedBy=default.target
EOF
vm 'sudo loginctl enable-linger tdesk; systemctl --user daemon-reload && systemctl --user enable --now twake-sync'
vm 'mkdir -p ~/.config/gtk-3.0 && touch ~/.config/gtk-3.0/bookmarks && grep -q "Twake%20Drive" ~/.config/gtk-3.0/bookmarks || echo "file:///home/tdesk/Twake%20Drive Twake Drive" >> ~/.config/gtk-3.0/bookmarks'

echo "== OnlyOffice local editor (prototype)"
vm 'rm -rf ~/.local/share/twake-oo && mkdir -p ~/.local/share/twake-oo'
tar -C "$OO" -cf - package.json app vendor/ds-min vendor/dl/x2t node_modules/electron/dist node_modules/electron/package.json \
  | vm 'tar -C ~/.local/share/twake-oo -xf -'
vm 'cat > ~/.local/bin/twake-oo && chmod +x ~/.local/bin/twake-oo' <<'EOF'
#!/bin/sh
# Prototype launcher: open a document in the offline OnlyOffice editor; Ctrl+S writes "<name>-saved.<ext>"
# next to the original (in ~/Twake Drive, so it is uploaded to Twake).
D="$HOME/.local/share/twake-oo"
f="$(realpath "$1")"
OTL_DS="$D/vendor/ds-min" X2T_DIR="$D/vendor/dl/x2t" OTL_OUT="$(dirname "$f")" exec "$D/node_modules/electron/dist/electron" --no-sandbox "$D/app/main.cjs" "$f"
EOF
vm 'mkdir -p ~/.local/share/applications && cat > ~/.local/share/applications/twake-oo.desktop' <<'EOF'
[Desktop Entry]
Type=Application
Name=Twake OnlyOffice (local, prototype)
Comment=Éditeur OnlyOffice hors ligne — prototype Twake Desktop NG
Exec=/home/tdesk/.local/bin/twake-oo %f
Icon=x-office-document
MimeType=application/vnd.openxmlformats-officedocument.wordprocessingml.document;application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;application/vnd.openxmlformats-officedocument.presentationml.presentation;
Terminal=false
EOF
vm 'update-desktop-database ~/.local/share/applications 2>/dev/null || true; for t in application/vnd.openxmlformats-officedocument.wordprocessingml.document application/vnd.openxmlformats-officedocument.spreadsheetml.sheet application/vnd.openxmlformats-officedocument.presentationml.presentation; do xdg-mime default twake-oo.desktop $t; done'

echo "== check"
sleep 3
vm 'systemctl --user is-active twake-sync; ls "$HOME/Twake Drive" | head; getfattr -n user.twake.state --only-values "$HOME/Twake Drive/Projets/Lancement 2027/Plan de lancement.docx"; echo'
echo "Done. Connect over RDP (bin/vm rdp) and open Fichiers > Twake Drive."
