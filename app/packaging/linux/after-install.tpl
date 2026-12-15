#!/bin/bash
# deb postinst / rpm %post of Twake Desktop NG (electron-builder template: ${executable}, ${sanitizedProductName}).
# Same as electron-builder's default script, plus the twake-sync command and a reload of the user units.
APP='/opt/${sanitizedProductName}'

if type update-alternatives >/dev/null 2>&1; then
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' "$APP/${executable}" 100 || ln -sf "$APP/${executable}" '/usr/bin/${executable}'
else
    ln -sf "$APP/${executable}" '/usr/bin/${executable}'
fi

# Sync service binary (the systemd --user unit, /usr/lib/systemd/user/twake-sync.service, calls /usr/bin/twake-sync).
ln -sf "$APP/resources/bin/twake-sync" /usr/bin/twake-sync

# Chromium sandbox: SUID helper only where unprivileged user namespaces are unavailable.
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    chmod 4755 "$APP/chrome-sandbox" || true
else
    chmod 0755 "$APP/chrome-sandbox" || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi
if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
if hash gtk-update-icon-cache 2>/dev/null; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi

# AppArmor profile (Ubuntu 24.04+ restricts unprivileged user namespaces): installed when supported.
if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE="$APP/resources/apparmor-profile"
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

# The user unit is picked up by `systemctl --user daemon-reload` (run by the app before enabling the service).
exit 0
