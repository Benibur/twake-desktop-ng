#!/bin/bash
# deb postrm / rpm %postun of Twake Desktop NG (electron-builder template).
# Only clean up when the application is really gone: on an upgrade, rpm runs the old %postun AFTER the
# new %post, so removing the links unconditionally (electron-builder's default) would break them.
APP='/opt/${sanitizedProductName}'
[ -e "$APP/${executable}" ] && exit 0

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' "$APP/${executable}" || true
fi
rm -f '/usr/bin/${executable}'
[ -L /usr/bin/twake-sync ] && [ ! -e /usr/bin/twake-sync ] && rm -f /usr/bin/twake-sync

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi
exit 0
