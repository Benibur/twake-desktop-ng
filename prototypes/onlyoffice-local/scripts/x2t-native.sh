#!/usr/bin/env bash
# Compare with the Document Server's NATIVE x2t (10.0.0, copied from the stack container into vendor/x2t-native)
# run in a throwaway container. Usage: scripts/x2t-native.sh <in> <out>  (paths relative to the prototype dir)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${DOCKER_HOST:-}" ] || . /etc/profile.d/devtools.sh
docker run --rm --network none -v "$PWD:/w" -w /w --entrypoint bash tdesk-e2e:22.04 -c '
  set -e; mkdir -p /tmp/x; cat > /tmp/x/params.xml <<XML
<?xml version="1.0" encoding="utf-8"?><TaskQueueDataConvert><m_sFileFrom>/w/'"$1"'</m_sFileFrom><m_sFileTo>/w/'"$2"'</m_sFileTo><m_sFontDir>/w/vendor/ds/fonts</m_sFontDir><m_sAllFontsPath>/w/vendor/x2t-native/AllFonts.js</m_sAllFontsPath><m_sTempDir>/tmp/x</m_sTempDir><m_bIsNoBase64>true</m_bIsNoBase64></TaskQueueDataConvert>
XML
  t=$(date +%s%N); LD_LIBRARY_PATH=/w/vendor/x2t-native /w/vendor/x2t-native/x2t /tmp/x/params.xml; echo "native x2t: $(( ($(date +%s%N)-t)/1000000 )) ms"'
