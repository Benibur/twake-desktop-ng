#!/bin/bash
# Builds, assembles and signs « Twake Drive.app »: the supervisor, the sync service and the Finder extension. The Finder
# names the folders after the application that holds the extension: hence this one, inside the application of the user.
#
#   SIGN_ID=<codesign identity> TEAM=<Apple team id> macos/build.sh [--no-install | --package]
#
# Without option: « Twake Desktop NG Dev.app », that stands in for the Electron application (Dev/), installed in
# ~/Applications. --no-install leaves it in OUT. --package only makes what the Electron application takes in: OUT/Contents
# (app/electron-builder.config.cjs).
#
# An Apple certificate is required: without a team there is no container shared by the application and its extension.
# Variables: OUT (default macos/build), CARGO_TARGET_DIR, APP_ID (application of the user), DRIVE_ID (« Twake Drive.app »),
# GROUP (shared container), EXTENSION (name of the .appex), VERSION, ICON (.icns); DEV=1 adds the program of Dev/ to a package.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
: "${SIGN_ID:?codesign identity}" "${TEAM:?Apple team id}"
app_id="${APP_ID:-app.twake.desktop.ng.dev}"; drive_id="${DRIVE_ID:-$app_id.drive}"; group="${GROUP:-$TEAM.$app_id}"
app_name="Twake Desktop NG Dev"; drive_name="Twake Drive"; ext_name="${EXTENSION:-TwakeDrive}"; min=15.0; arch="$(uname -m)"
[ "${1:-}" = --package ] || DEV=1
out="${OUT:-$here/build}"; app="$out/$app_name.app"; drive="$out/Contents/Helpers/$drive_name.app"; bin="$drive/Contents/MacOS"
ext="$drive/Contents/PlugIns/$ext_name.appex"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$here/../core/target}" MACOSX_DEPLOYMENT_TARGET=$min

# strip: rustc 1.97 strips the procedural macros too, and macOS then refuses to load them.
CARGO_PROFILE_RELEASE_STRIP=none cargo build --release --locked --manifest-path "$here/../core/Cargo.toml" -p twake-vfs-macos

rm -rf "$app" "$out/Contents"; mkdir -p "$bin" "$ext/Contents/MacOS" "$out/Contents/Library/LaunchAgents"
swift() { swiftc -O -swift-version 5 -target "$arch-apple-macos$min" -framework FileProvider "$@"; }
swift -parse-as-library -application-extension -module-name TwakeDrive "$here"/Shared/*.swift "$here"/Extension/*.swift \
  -Xlinker -e -Xlinker _NSExtensionMain -o "$ext/Contents/MacOS/$ext_name" &
swift -module-name TwakeSupervisor "$here"/Shared/*.swift "$here"/Supervisor/*.swift -o "$bin/TwakeSupervisor" &
[ -z "${DEV:-}" ] || swift -module-name TwakeDesktopDev "$here"/Shared/*.swift "$here"/Dev/*.swift -o "$bin/TwakeDesktopDev" &
wait
for f in "$ext/Contents/MacOS/$ext_name" "$bin/TwakeSupervisor" ${DEV:+"$bin/TwakeDesktopDev"}; do [ -x "$f" ] || { echo "not built: $f" >&2; exit 1; }; done
install -m 755 "$CARGO_TARGET_DIR/release/twake-vfs-macos" "$bin/"

plist() { # <file> <key type value>...
  local file="$1"; shift; rm -f "$file"; plutil -create xml1 "$file"
  while [ $# -gt 0 ]; do plutil -insert "$1" "-$2" "$3" "$file"; shift 3; done
}
common=(CFBundleShortVersionString string "${VERSION:-0.1}" CFBundleVersion string "$(date +%Y%m%d.%H%M%S)" CFBundleInfoDictionaryVersion string 6.0
  CFBundleSupportedPlatforms json '["MacOSX"]' LSMinimumSystemVersion string "$min" TwakeGroup string "$group")
application() { # <folder> <identifier> <name> <executable>
  local icon=(); [ -z "${ICON:-}" ] || { mkdir -p "$1/Contents/Resources"; cp "$ICON" "$1/Contents/Resources/icon.icns"; icon=(CFBundleIconFile string icon); }
  plist "$1/Contents/Info.plist" "${common[@]}" ${icon[@]+"${icon[@]}"} CFBundleIdentifier string "$2" CFBundleName string "$3" \
    CFBundleDisplayName string "$3" CFBundleExecutable string "$4" CFBundlePackageType string APPL LSUIElement bool true
}
application "$drive" "$drive_id" "$drive_name" "$([ -z "${DEV:-}" ] && echo TwakeSupervisor || echo TwakeDesktopDev)"
# The menu of the Finder. An entry is there when an item of the selection has its action (`userInfo`, Extension/Item.swift),
# and nothing else is selected for those that open a window. Then the badges (`decorations`): the first of an item is shown.
entry() { # <action> <name> [<condition>]
  printf '{"NSExtensionFileProviderActionIdentifier": "%s", "NSExtensionFileProviderActionName": "%s",
    "NSExtensionFileProviderActionActivationRule": "%sSUBQUERY(fileproviderItems, $i, $i.userInfo.%s == YES).@count > 0"}' "$1" "$2" "${3:-}" "$1"
}
alone="fileproviderItems.@count == 1 AND "
actions="[$(entry solve "Résoudre le conflit…" "$alone"), $(entry keep "Toujours conserver sur cet appareil"), $(entry free "Libérer de l'espace"),
  $(entry open "Ouvrir dans Twake Drive" "$alone"), $(entry share "Partager via Twake…" "$alone")]"
badge() { # <name> <image of macOS> <label>
  printf '{"Identifier": "%s", "BadgeImageType": "com.apple.icon-decoration.badge.%s", "Label": "%s", "Category": "Badge"}' "$drive_id.fileprovider.$1" "$2" "$3"
}
badges="[$(badge conflict warning "Conflit à résoudre"), $(badge pending syncing "En attente d'envoi"),
  $(badge kept pinned "Toujours conservé sur cet appareil")]"
plist "$ext/Contents/Info.plist" "${common[@]}" CFBundleIdentifier string "$drive_id.fileprovider" CFBundleName string "$ext_name" \
  CFBundleDisplayName string "$drive_name" CFBundleExecutable string "$ext_name" CFBundlePackageType string 'XPC!' \
  NSExtension json "{\"NSExtensionPointIdentifier\": \"com.apple.fileprovider-nonui\", \"NSExtensionPrincipalClass\": \"TwakeExtension\",
    \"NSExtensionFileProviderSupportsEnumeration\": true, \"NSExtensionFileProviderDocumentGroup\": \"$group\",
    \"NSExtensionFileProviderDownloadPipelineDepth\": 8, \"NSExtensionFileProviderUploadPipelineDepth\": 8,
    \"NSExtensionFileProviderMetadataOnlyUploadPipelineDepth\": 16,
    \"NSExtensionFileProviderActions\": $actions, \"NSFileProviderDecorations\": $badges}"
# macOS looks for this file in the application that registers the agent, and for the program from there. For the programs of
# an agent, what the Finder has not shown yet does not exist, unless they ask for it (MaterializeDatalessFiles): the service
# has macOS open a file of the Drive (`fp.show`), maybe in a folder that nobody has opened.
plist "$out/Contents/Library/LaunchAgents/$app_id.supervisor.plist" Label string "$app_id.supervisor" \
  BundleProgram string "Contents/Helpers/$drive_name.app/Contents/MacOS/TwakeSupervisor" RunAtLoad bool true KeepAlive bool true \
  ProcessType string Interactive MaterializeDatalessFiles bool true
groups=(com\\.apple\\.security\\.application-groups json "[\"$group\"]")
plist "$out/app.entitlements" "${groups[@]}"
plist "$out/extension.entitlements" "${groups[@]}" com\\.apple\\.security\\.app-sandbox bool true
# For the Electron application, that electron-builder signs: what its programs may do, and what it cannot find by itself.
plist "$out/electron.entitlements" "${groups[@]}" com\\.apple\\.security\\.cs\\.allow-jit bool true
plist "$out/electron-helpers.entitlements" com\\.apple\\.security\\.cs\\.allow-jit bool true
mkdir -p "$out/Contents/Resources"
printf '{"group": "%s", "agent": "%s"}\n' "$group" "$app_id.supervisor.plist" > "$out/Contents/Resources/macos.json"

# Apple notarizes nothing without its own date on the signature; the other certificates do not need it.
case "$SIGN_ID" in "Developer ID"*) stamp=--timestamp ;; *) stamp=--timestamp=none ;; esac
sign() { codesign --force --sign "$SIGN_ID" --options runtime $stamp "$@"; }
# Never to be changed: the Keychain knows the service by its identifier, and macOS refuses to start a supervisor that has
# another one than the first time (« Launch Constraint Violation »), until the application registers it afresh. In a package
# the supervisor is the main program of « Twake Drive.app » and bears its identifier: the same with the program of Dev/.
sign --entitlements "$out/app.entitlements" --identifier "$drive_id.service" "$bin/twake-vfs-macos"
sign --entitlements "$out/app.entitlements" --identifier "$drive_id" "$bin/TwakeSupervisor"
sign --entitlements "$out/extension.entitlements" "$ext"
sign --entitlements "$out/app.entitlements" "$drive"
codesign --verify --strict --deep "$drive"
[ "${1:-}" != --package ] || { echo "built: $out/Contents"; exit 0; }

ditto "$out/Contents" "$app/Contents"
mkdir -p "$app/Contents/MacOS"; cp "$bin/TwakeDesktopDev" "$app/Contents/MacOS/"
application "$app" "$app_id" "$app_name" TwakeDesktopDev
sign --entitlements "$out/app.entitlements" "$app"
codesign --verify --strict --deep "$app"
echo "built: $app"
[ "${1:-}" != --no-install ] || exit 0

installed="$HOME/Applications/$app_name.app"
mkdir -p "$HOME/Applications"; rm -rf "$installed"; ditto "$app" "$installed"
echo "installed: $installed"
