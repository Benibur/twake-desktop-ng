#!/usr/bin/env bash
# Fetch the third-party assets of the spike into vendor/ (git-ignored, ~1.3 GB):
#   vendor/ds/          editors (web-apps, sdkjs, fonts, 2 dictionaries) copied READ-ONLY from the test stack's
#                       Document Server container (same build as online: 10.0.0-169)
#   vendor/ds-min/      hard-linked pruned copy (no help, mobile, embed, pdf/visio editors, monaco, plugins)
#   vendor/x2t-native/  the DS native x2t (comparison only, never shipped)
#   vendor/dl/x2t/      CryptPad's x2t WebAssembly build (release v9.3.2+4)
#   vendor/src/         reference sources: CryptPad (sparse); with WITH_SRC=1 also onlyoffice-x2t-wasm, onlyoffice-editor
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${DOCKER_HOST:-}" ] || . /etc/profile.d/devtools.sh
DSC="${DSC:-tdesk-stack-onlyoffice-1}"
DSROOT=/var/www/onlyoffice/documentserver
mkdir -p vendor/ds vendor/dl/x2t vendor/src vendor/x2t-native

echo "== editors from $DSC ($(docker exec "$DSC" dpkg-query -W -f '${Version}' onlyoffice-documentserver))"
docker exec "$DSC" tar -C $DSROOT -cf - --exclude='*.gz' --exclude='*.br' web-apps sdkjs fonts sdkjs-plugins LICENSE.txt 3rd-Party.txt | tar -C vendor/ds -xf -
mkdir -p vendor/ds/dictionaries
docker exec "$DSC" tar -C $DSROOT/dictionaries -cf - fr_FR en_US | tar -C vendor/ds/dictionaries -xf -
docker exec "$DSC" tar -C $DSROOT/server/FileConverter/bin -cf - . | tar -C vendor/x2t-native -xf -
find vendor/ds -type d ! -perm -u+w -exec chmod u+w {} +

echo "== pruned copy (hard links)"
rm -rf vendor/ds-min && cp -al vendor/ds vendor/ds-min
( cd vendor/ds-min && rm -rf web-apps/apps/*/main/resources/help web-apps/apps/common/main/resources/help \
    web-apps/apps/*/mobile web-apps/apps/*/embed web-apps/apps/*/forms web-apps/apps/pdfeditor web-apps/apps/visioeditor \
    sdkjs/pdf sdkjs/visio sdkjs/*/sdk-all.bin sdkjs/*/sdk-all.cache web-apps/vendor/monaco sdkjs/common/serviceworker sdkjs-plugins )

echo "== x2t-wasm (CryptPad)"
( cd vendor/dl && gh release download v9.3.2+4 -R cryptpad/onlyoffice-x2t-wasm -D . --clobber && sha512sum -c x2t.zip.sha512 && cd x2t && unzip -oq ../x2t.zip )

echo "== reference sources"
cd vendor/src
[ -d cryptpad ] || { git clone -q --depth 1 --filter=blob:none --sparse https://github.com/cryptpad/cryptpad.git && git -C cryptpad sparse-checkout set www/common/onlyoffice; }
# Big clones (~1 GB and ~1.5 GB), only for reading CryptPad's patches: opt-in with WITH_SRC=1.
if [ "${WITH_SRC:-0}" = 1 ]; then
  [ -d onlyoffice-x2t-wasm ] || git clone -q --depth 1 https://github.com/cryptpad/onlyoffice-x2t-wasm.git
  [ -d onlyoffice-editor ] || git clone -q --depth 1 https://github.com/cryptpad/onlyoffice-editor.git
fi
cd ../..
du -sh vendor/* 2>/dev/null
