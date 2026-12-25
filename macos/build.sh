#!/bin/bash
# Builds, assembles and signs the development application, then installs it in ~/Applications.
#
#   SIGN_ID=<codesign identity> TEAM=<Apple team id> macos/build.sh [--no-install]
#
# An Apple certificate is required: without a team there is no container shared by the application and its extension.
# Variables: OUT (result, default macos/build), CARGO_TARGET_DIR, APP_ID, EXTENSION (name of the .appex).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
: "${SIGN_ID:?codesign identity}" "${TEAM:?Apple team id}"
app_id="${APP_ID:-app.twake.desktop.ng.dev}"; ext_name="${EXTENSION:-TwakeDrive}"
app_name="Twake Desktop NG Dev"; folder_name="Twake Drive"; min=15.0; version=0.1; arch="$(uname -m)"
group="$TEAM.$app_id"; out="${OUT:-$here/build}"; app="$out/$app_name.app"; ext="$app/Contents/PlugIns/$ext_name.appex"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$here/../core/target}" MACOSX_DEPLOYMENT_TARGET=$min

# strip: rustc 1.97 strips the procedural macros too, and macOS then refuses to load them.
CARGO_PROFILE_RELEASE_STRIP=none cargo build --release --locked --manifest-path "$here/../core/Cargo.toml" -p twake-vfs-macos

rm -rf "$app"; mkdir -p "$app/Contents/MacOS" "$app/Contents/Library/LaunchAgents" "$ext/Contents/MacOS"
swift() { swiftc -O -swift-version 5 -target "$arch-apple-macos$min" -framework FileProvider "$@"; }
swift -parse-as-library -application-extension -module-name TwakeDrive "$here"/Shared/*.swift "$here"/Extension/*.swift \
  -Xlinker -e -Xlinker _NSExtensionMain -o "$ext/Contents/MacOS/$ext_name" &
swift -module-name TwakeSupervisor "$here"/Shared/*.swift "$here"/Supervisor/*.swift -o "$app/Contents/MacOS/TwakeSupervisor" &
swift -module-name TwakeDesktopDev "$here"/Shared/*.swift "$here"/Dev/*.swift -o "$app/Contents/MacOS/TwakeDesktopDev" &
for _ in 1 2 3; do wait -n 2>/dev/null || wait; done
for f in "$ext/Contents/MacOS/$ext_name" "$app/Contents/MacOS/TwakeSupervisor" "$app/Contents/MacOS/TwakeDesktopDev"; do [ -x "$f" ] || { echo "not built: $f" >&2; exit 1; }; done
install -m 755 "$CARGO_TARGET_DIR/release/twake-vfs-macos" "$app/Contents/MacOS/twake-vfs-macos"

plist() { # <file> <key type value>...
  local file="$1"; shift; rm -f "$file"; plutil -create xml1 "$file"
  while [ $# -gt 0 ]; do plutil -insert "$1" "-$2" "$3" "$file"; shift 3; done
}
common=(CFBundleShortVersionString string "$version" CFBundleVersion string "$(date +%Y%m%d.%H%M%S)" CFBundleInfoDictionaryVersion string 6.0
  CFBundleSupportedPlatforms json '["MacOSX"]' LSMinimumSystemVersion string "$min" TwakeGroup string "$group")
plist "$app/Contents/Info.plist" "${common[@]}" CFBundleIdentifier string "$app_id" CFBundleName string "$app_name" \
  CFBundleDisplayName string "$app_name" CFBundleExecutable string TwakeDesktopDev CFBundlePackageType string APPL LSUIElement bool true
plist "$ext/Contents/Info.plist" "${common[@]}" CFBundleIdentifier string "$app_id.fileprovider" CFBundleName string "$ext_name" \
  CFBundleDisplayName string "$folder_name" CFBundleExecutable string "$ext_name" CFBundlePackageType string 'XPC!' \
  NSExtension json "{\"NSExtensionPointIdentifier\": \"com.apple.fileprovider-nonui\", \"NSExtensionPrincipalClass\": \"TwakeExtension\",
    \"NSExtensionFileProviderSupportsEnumeration\": true, \"NSExtensionFileProviderDocumentGroup\": \"$group\",
    \"NSExtensionFileProviderDownloadPipelineDepth\": 8, \"NSExtensionFileProviderUploadPipelineDepth\": 8,
    \"NSExtensionFileProviderMetadataOnlyUploadPipelineDepth\": 16}"
plist "$app/Contents/Library/LaunchAgents/$app_id.supervisor.plist" Label string "$app_id.supervisor" \
  BundleProgram string Contents/MacOS/TwakeSupervisor RunAtLoad bool true KeepAlive bool true ProcessType string Interactive
plist "$out/app.entitlements" com\\.apple\\.security\\.application-groups json "[\"$group\"]"
plist "$out/extension.entitlements" com\\.apple\\.security\\.application-groups json "[\"$group\"]" com\\.apple\\.security\\.app-sandbox bool true

sign() { codesign --force --sign "$SIGN_ID" --options runtime --timestamp=none "$@"; }
sign --entitlements "$out/app.entitlements" --identifier "$app_id.service" "$app/Contents/MacOS/twake-vfs-macos"
sign --entitlements "$out/app.entitlements" --identifier "$app_id.supervisor" "$app/Contents/MacOS/TwakeSupervisor"
sign --entitlements "$out/extension.entitlements" "$ext"
sign --entitlements "$out/app.entitlements" "$app"
codesign --verify --strict --deep "$app"
echo "built: $app"
[ "${1:-}" != --no-install ] || exit 0

installed="$HOME/Applications/$app_name.app"
mkdir -p "$HOME/Applications"; rm -rf "$installed"; ditto "$app" "$installed"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f -R -trusted "$installed"
echo "installed: $installed"
