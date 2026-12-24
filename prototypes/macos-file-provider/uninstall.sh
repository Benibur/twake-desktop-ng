#!/bin/bash
# uninstall.sh <adhoc|dev>: erases the trial's data and accounts, then removes the app. What macOS keeps: the empty containers in ~/Library.
cd "$(dirname "$0")" || exit 1
V="${1:?adhoc|dev}"; D="$HOME/Applications/Twake Spike $V.app"
[ -d "$D" ] || { echo "not installed: $D"; exit 0; }
./run.sh "$V" clean 60
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$D"
rm -rf "$D" && echo "removed: $D"
