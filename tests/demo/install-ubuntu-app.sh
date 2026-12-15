#!/usr/bin/env bash
# Install the Twake Desktop NG app (lot 6 integration) into the Ubuntu test VM, for Ben over RDP and
# for tests/demo/vm-flow.sh:
#  - twake-sync in ~/.local/bin (the app finds it there, stores the OAuth account in the keyring with
#    it and installs ~/.config/systemd/user/twake-sync.service after its wizard);
#  - the Electron app in ~/.local/share/twake-desktop-ng (launcher ~/.local/bin/twake-desktop-ng,
#    entry « Twake Desktop NG » in the applications);
#  - the Nautilus extension (python3-nautilus) and its emblems.
# Replaces the lot 2 demo service (alice, token file): the app's wizard sets up the account. The
# offline OnlyOffice editor of tests/demo/install-ubuntu.sh stays the default app of docx/xlsx/pptx.
# Usage: tests/demo/install-ubuntu-app.sh   (VM running: bin/vm resume ubuntu; app built: cd app && pnpm build)
set -euo pipefail
cd "$(dirname "$0")/../.."
BIN=core/target/release/twake-sync
ELECTRON=app/node_modules/electron/dist
[ -x "$BIN" ] || { echo "missing $BIN: build it first (see core/README.md)" >&2; exit 1; }
[ -f app/dist/main/main.cjs ] || { echo "missing app/dist: cd app && pnpm build" >&2; exit 1; }
[ -x "$ELECTRON/electron" ] || { echo "missing $ELECTRON: pnpm --filter twake-desktop-ng-app setup" >&2; exit 1; }
vm() { bin/vm ssh ubuntu "$@"; }
vm true || { echo "Ubuntu VM not reachable: bin/vm resume ubuntu" >&2; exit 1; }

echo "== lot 2 demo service (token file) removed"
vm 'systemctl --user disable --now twake-sync 2>/dev/null || true; fusermount3 -u -z "$HOME/Twake Drive" 2>/dev/null || true
    rm -f ~/.config/twake/tok.json ~/.config/systemd/user/twake-sync.service; systemctl --user daemon-reload'

echo "== twake-sync"
vm 'mkdir -p ~/.local/bin && cat > ~/.local/bin/twake-sync.new && chmod +x ~/.local/bin/twake-sync.new && mv ~/.local/bin/twake-sync.new ~/.local/bin/twake-sync' < "$BIN"

echo "== app"
vm 'rm -rf ~/.local/share/twake-desktop-ng && mkdir -p ~/.local/share/twake-desktop-ng/app ~/.local/share/twake-desktop-ng/electron'
tar -C app -cf - package.json dist | vm 'tar -C ~/.local/share/twake-desktop-ng/app -xf -'
tar -C "$ELECTRON" -cf - . | vm 'tar -C ~/.local/share/twake-desktop-ng/electron -xf -'
vm 'cat > ~/.local/bin/twake-desktop-ng && chmod +x ~/.local/bin/twake-desktop-ng' <<'EOF'
#!/bin/sh
# Twake Desktop NG (test build). --no-sandbox: chrome-sandbox is not setuid root in this user install.
D="$HOME/.local/share/twake-desktop-ng"
exec "$D/electron/electron" --no-sandbox "$D/app" "$@"
EOF
vm 'mkdir -p ~/.local/share/applications && cat > ~/.local/share/applications/twake-desktop-ng.desktop' <<'EOF'
[Desktop Entry]
Type=Application
Name=Twake Desktop NG
Comment=Votre Twake Drive dans Fichiers, même hors ligne
Exec=/home/tdesk/.local/bin/twake-desktop-ng
Icon=folder-remote
Terminal=false
Categories=Network;FileTransfer;
EOF

echo "== Nautilus extension"
vm 'dpkg -s python3-nautilus >/dev/null 2>&1 || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q python3-nautilus >/dev/null'
vm 'mkdir -p ~/.local/share/nautilus-python/extensions ~/.local/share/icons/hicolor/scalable/emblems'
vm 'cat > ~/.local/share/nautilus-python/extensions/twake_desktop_ng.py' < app/linux/nautilus/twake_desktop_ng.py
tar -C app/linux/icons/emblems -cf - . | vm 'tar -C ~/.local/share/icons/hicolor/scalable/emblems -xf -'
vm 'nautilus -q 2>/dev/null || true'
vm 'mkdir -p ~/.config/gtk-3.0 && touch ~/.config/gtk-3.0/bookmarks && grep -q "Twake%20Drive" ~/.config/gtk-3.0/bookmarks || echo "file:///home/tdesk/Twake%20Drive Twake Drive" >> ~/.config/gtk-3.0/bookmarks'
echo "Done. Start « Twake Desktop NG » from the applications (or tests/demo/vm-flow.sh)."
