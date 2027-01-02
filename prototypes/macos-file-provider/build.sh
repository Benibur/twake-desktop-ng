#!/bin/bash
# build.sh <adhoc|dev>: builds and signs one variant of the trial app, then installs it in ~/Applications.
#   adhoc  local signature, no Apple account needed
#   dev    SIGN_ID=<codesign identity> TEAM=<Apple team id>: hardened runtime and a container shared by app and extension
# PAGE=<n>: items per page of a folder listing (0 = what macOS suggests; default: 0 for adhoc, 5000 for dev)
set -euo pipefail
cd "$(dirname "$0")"
V="${1:-}"; BID="app.twake.desktop.ng.spike.$V"; T="${CARGO_TARGET_DIR:-$PWD/bridge/target}/release"
case "$V" in
  adhoc) ID="-"; GROUP=""; PAGE="${PAGE:-0}"; opt=() ;;
  dev) ID="${SIGN_ID:?codesign identity}"; GROUP="${TEAM:?Apple team id}.app.twake.desktop.ng.spike"; PAGE="${PAGE:-5000}"; opt=(-o runtime) ;;
  *) echo "usage: build.sh adhoc|dev" >&2; exit 1 ;;
esac

export MACOSX_DEPLOYMENT_TARGET=13.0
cargo build --release --locked --manifest-path bridge/Cargo.toml
mkdir -p gen
(cd bridge && "$T/uniffi-bindgen" generate --library "$T/libtwake_fpcore.dylib" --language swift --out-dir ../gen)
cp gen/twake_fpcoreFFI.modulemap gen/module.modulemap

O="out/$V"; APP="$O/Twake Spike $V.app"; X="$APP/Contents/PlugIns/TwakeSpikeFP.appex"; target="$(uname -m)-apple-macos13.0"
rm -rf "$O"; mkdir -p "$APP/Contents/MacOS" "$X/Contents/MacOS"
swiftc -O -swift-version 5 -parse-as-library -application-extension -module-name TwakeSpikeFP -target "$target" -I gen gen/twake_fpcore.swift Ext.swift \
  "$T/libtwake_fpcore.a" -framework Security -framework CoreFoundation -liconv -framework FileProvider -Xlinker -e -Xlinker _NSExtensionMain \
  -o "$X/Contents/MacOS/TwakeSpikeFP"
swiftc -O -swift-version 5 -module-name TwakeSpike -target "$target" host/main.swift -framework FileProvider -o "$APP/Contents/MacOS/TwakeSpike"

plist() { printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>%s</dict></plist>\n' "$1"; }
common="<key>CFBundleShortVersionString</key><string>0.1</string><key>CFBundleVersion</key><string>1</string><key>CFBundleInfoDictionaryVersion</key><string>6.0</string><key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array><key>LSMinimumSystemVersion</key><string>13.0</string><key>SpikeGroup</key><string>$GROUP</string><key>SpikePage</key><string>$PAGE</string>"
doc=""; groups=""
if [ -n "$GROUP" ]; then
  doc="<key>NSExtensionFileProviderDocumentGroup</key><string>$GROUP</string>"
  groups="<key>com.apple.security.application-groups</key><array><string>$GROUP</string></array>"
fi
plist "$common<key>CFBundleIdentifier</key><string>$BID</string><key>CFBundleName</key><string>Twake Spike $V</string><key>CFBundleDisplayName</key><string>Twake Spike $V</string><key>CFBundleExecutable</key><string>TwakeSpike</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>" > "$APP/Contents/Info.plist"
plist "$common<key>CFBundleIdentifier</key><string>$BID.fileprovider</string><key>CFBundleName</key><string>TwakeSpikeFP</string><key>CFBundleDisplayName</key><string>Twake Spike $V</string><key>CFBundleExecutable</key><string>TwakeSpikeFP</string><key>CFBundlePackageType</key><string>XPC!</string><key>NSExtension</key><dict><key>NSExtensionPointIdentifier</key><string>com.apple.fileprovider-nonui</string><key>NSExtensionPrincipalClass</key><string>TwakeExtension</string><key>NSExtensionFileProviderSupportsEnumeration</key><true/>$doc</dict>" > "$X/Contents/Info.plist"
plist "<key>com.apple.security.app-sandbox</key><true/><key>com.apple.security.network.client</key><true/>$groups" > "$O/ext.entitlements"
plist "$groups" > "$O/host.entitlements"
plutil -lint -s "$APP/Contents/Info.plist" "$X/Contents/Info.plist" "$O/ext.entitlements" "$O/host.entitlements"
codesign --force --sign "$ID" ${opt[@]+"${opt[@]}"} --timestamp=none --entitlements "$O/ext.entitlements" "$X"
codesign --force --sign "$ID" ${opt[@]+"${opt[@]}"} --timestamp=none --entitlements "$O/host.entitlements" "$APP"
codesign --verify --strict --deep "$APP"

D="$HOME/Applications/Twake Spike $V.app"
mkdir -p "$HOME/Applications"; rm -rf "$D"; ditto "$APP" "$D"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f -R -trusted "$D"
echo "installed: $D"
