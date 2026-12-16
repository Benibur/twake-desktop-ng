#!/usr/bin/env bash
# Builds x2t (ONLYOFFICE's document converter, ONLYOFFICE/core) to WebAssembly. Runs INSIDE the
# tdesk-x2t-wasm image (infra/x2t-wasm/Dockerfile), started by `bin/build x2t`:
#   /src  this directory (read-only): versions.env, patches/, stubs/
#   /work Docker volume: downloads, sources, objects, stamps (incremental: a step whose stamp exists is skipped;
#         a change of build.sh, versions.env, patches/ or stubs/ restarts from a clean core checkout, deps kept)
#   /out  output: x2t.js, x2t.wasm, x2t.zip (+ .sha512), BUILD-INFO.txt
# Approach (third-party fetch scripts of ONLYOFFICE/core, emscripten flags, link line, main1 export) from
# CryptPad's onlyoffice-x2t-wasm v9.3.0+0, the last release built from ONLYOFFICE/core (AGPL-3.0).
set -euo pipefail
. /src/versions.env
JOBS="${JOBS:-10}"
W=/work
CORE=$W/core
BT=$W/build_tools
LIBDIR=$CORE/build/lib/linux_64
STAMPS=$W/stamps
mkdir -p "$W/dl" "$W/deps" "$W/obj" "$STAMPS" /out
# shellcheck disable=SC1091
. /emsdk/emsdk_env.sh >/dev/null 2>&1
export PRODUCT_VERSION="$X2T_PRODUCT_VERSION" BUILD_NUMBER="$X2T_BUILD_NUMBER"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=advice.detachedHead GIT_CONFIG_VALUE_0=false

log() { printf '\n== %s %s\n' "$(date +%H:%M:%S)" "$*"; }
done_() { [ -e "$STAMPS/$1" ]; }
mark() { touch "$STAMPS/$1"; }

# Shallow clone of a tag, checked against the pinned commit.
clone_pinned() { # url tag commit dir
  [ -d "$4/.git" ] && [ "$(git -C "$4" rev-parse HEAD)" = "$3" ] && return 0
  rm -rf "$4"
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$2" "$1" "$4"
  local got; got="$(git -C "$4" rev-parse HEAD)"
  [ "$got" = "$3" ] || { echo "$1 $2: expected $3, got $got" >&2; exit 1; }
}

# ---------------------------------------------------------------- inputs changed? -> clean core tree
inputs="$(cd /src && cat build.sh versions.env patches/* stubs/* | sha256sum | cut -c1-16)"
if [ "$(cat "$STAMPS/inputs" 2>/dev/null)" != "$inputs" ]; then
  log "inputs changed ($inputs): fresh core checkout"
  find "$STAMPS" -name 'lib-*' -delete; rm -f "$STAMPS"/core-* "$STAMPS"/x2t "$STAMPS"/fetch-*
  rm -rf "$CORE" "$W/obj"; mkdir -p "$W/obj"
fi

# ---------------------------------------------------------------- sources
if ! done_ core-src; then
  log "ONLYOFFICE/core $X2T_CORE_TAG, build_tools $X2T_BUILD_TOOLS_TAG"
  clone_pinned https://github.com/ONLYOFFICE/core.git "$X2T_CORE_TAG" "$X2T_CORE_COMMIT" "$CORE"
  clone_pinned https://github.com/ONLYOFFICE/build_tools.git "$X2T_BUILD_TOOLS_TAG" "$X2T_BUILD_TOOLS_COMMIT" "$BT"
  (cd "$CORE" && patch -p1 --no-backup-if-mismatch -s < /src/patches/core-wasm.patch)
  mkdir -p "$CORE/DesktopEditor/doctrenderer/wasm"
  cp /src/stubs/doctrenderer_wasm.cpp /src/stubs/doctrenderer_wasm.pro "$CORE/DesktopEditor/doctrenderer/wasm/"
  cat /src/stubs/wrap-main.cpp >> "$CORE/X2tConverter/src/main.cpp"
  echo "$inputs" > "$STAMPS/inputs"
  mark core-src
fi

# Third-party sources, fetched by ONLYOFFICE's own scripts (they pin their commits).
fetch() { # name dir script
  done_ "fetch-$1" && return 0
  log "fetch $1"
  (cd "$CORE/Common/3dParty/$2" && python3 "$3")
  mark "fetch-$1"
}
fetch libxml libxml fetch.py
fetch html html fetch.py
fetch md md fetch.py
fetch apple apple fetch.py
fetch harfbuzz harfbuzz make.py
fetch brotli brotli make.py
if ! done_ fetch-hyphen; then  # build_tools clones hyphen's master: pinned here
  log "fetch hyphen"
  rm -rf "$CORE/Common/3dParty/hyphen/hyphen"
  git clone -q https://github.com/hunspell/hyphen "$CORE/Common/3dParty/hyphen/hyphen"
  git -C "$CORE/Common/3dParty/hyphen/hyphen" -c advice.detachedHead=false checkout -q "$X2T_HYPHEN_COMMIT"
  mark fetch-hyphen
fi
# katana's flex scanner calls isatty(fileno()) (CryptPad)
sed -i -e 's/b->yy_is_interactive = file ? (isatty( fileno(file) ) > 0) : 0;/b->yy_is_interactive = 0;/' \
  "$CORE/Common/3dParty/html/katana-parser/src/katana.lex.c"

# ---------------------------------------------------------------- dependencies built with emscripten (kept)
if [ ! -e "$W/deps/boost/.done-$X2T_BOOST_VERSION" ]; then
  log "boost $X2T_BOOST_VERSION"
  f="$W/dl/boost-$X2T_BOOST_VERSION.tar.xz"
  [ -e "$f" ] || curl -fsSL -o "$f" "https://github.com/boostorg/boost/releases/download/boost-$X2T_BOOST_VERSION/boost-$X2T_BOOST_VERSION.tar.xz"
  echo "$X2T_BOOST_SHA256  $f" | sha256sum -c -
  rm -rf "$W/deps/boost" "$W/deps/boost-src" && mkdir -p "$W/deps/boost-src"
  tar -xJf "$f" -C "$W/deps/boost-src" --strip-components=1
  # Boost's cmake build of the libraries x2t needs, the others are header-only (CryptPad: emscripten's own
  # boost port misses symbols).
  (cd "$W/deps/boost-src" && CXXFLAGS=-fms-extensions emcmake cmake -B build -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_INSTALL_PREFIX="$W/deps/boost" \
      '-DBOOST_EXCLUDE_LIBRARIES=context;cobalt;coroutine;fiber;log;thread;wave;type_erasure;serialization;locale;contract;graph;iostreams;python;mpi;graph_parallel;stacktrace;test' >/dev/null \
    && cmake --build build -j"$JOBS" >/dev/null && cmake --install build >/dev/null)
  rm -rf "$W/deps/boost-src"
  touch "$W/deps/boost/.done-$X2T_BOOST_VERSION"
fi
# Header-only parts of the excluded serialization library, used by Apple/IWork (CryptPad).
if [ ! -d "$W/deps/boost/include/boost/archive/iterators" ]; then
  tar -xJf "$W/dl/boost-$X2T_BOOST_VERSION.tar.xz" -C "$W/deps/boost/include" --strip-components=4 \
    "boost-$X2T_BOOST_VERSION/libs/serialization/include/boost"
fi
if [ ! -e "$W/deps/openssl/.done-$X2T_OPENSSL_TAG-wasm" ]; then
  # OpenSSL (ooxmlsignature: signatures of OOXML documents), the version of build_tools' openssl.py, compiled
  # with emcc for a generic 32-bit target (CryptPad's build used gcc objects, i.e. only the headers).
  log "openssl $X2T_OPENSSL_TAG"
  clone_pinned https://github.com/openssl/openssl.git "$X2T_OPENSSL_TAG" "$X2T_OPENSSL_COMMIT" "$W/deps/openssl-src"
  rm -rf "$W/deps/openssl"
  (cd "$W/deps/openssl-src" && emconfigure ./Configure linux-generic32 enable-md2 no-shared no-asm no-threads \
      no-dso no-engine no-afalgeng no-tests --prefix="$W/deps/openssl" --openssldir="$W/deps/openssl" >/dev/null \
    && sed -i 's|^CROSS_COMPILE=.*|CROSS_COMPILE=|' Makefile \
    && emmake make -j"$JOBS" build_libs >/dev/null 2>&1 && emmake make install_dev >/dev/null)
  rm -rf "$W/deps/openssl-src"
  touch "$W/deps/openssl/.done-$X2T_OPENSSL_TAG-wasm"
fi
# Where ONLYOFFICE's project files look for them (boost.pri, openssl.pri).
mkdir -p "$CORE/Common/3dParty/boost/build" "$CORE/Common/3dParty/openssl/build"
ln -sfn "$W/deps/boost" "$CORE/Common/3dParty/boost/build/linux_64"
ln -sfn "$W/deps/openssl" "$CORE/Common/3dParty/openssl/build/linux_64"

# ---------------------------------------------------------------- core libraries (qmake + emmake)
CFLAGS_EM="-sUSE_ICU=1 -sUSE_BOOST_HEADERS=0 -Os"
# Objects: -Os, no -fPIC (qmake adds it to static libraries: PIC code is bigger and slower in wasm).
# Link: binaryen -Os, but without inlining big functions that have a single caller: with the default (no limit)
# the "inlining-optimizing" pass ran for more than 1 h 20 on one function without finishing; with a 200 limit the
# whole wasm-opt takes about 2 min.
LFLAGS_EM="-sUSE_ICU=1 -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=128kb -sASSERTIONS=0 -sUSE_CLOSURE_COMPILER=1 -sERROR_ON_UNDEFINED_SYMBOLS=0 -sBINARYEN_EXTRA_PASSES=--one-caller-inline-max-function-size=200"
qbuild() { # name project [extra-cflags] [extra-lflags]
  local name="$1" pro="$2" cflags="${3:-}" lflags="${4:-}"
  done_ "lib-$name" && return 0
  log "build $name ($pro)"
  mkdir -p "$W/obj/$name" && cd "$W/obj/$name"
  qmake -r \
    "QMAKE_CXXFLAGS_RELEASE -= -O2" "QMAKE_CXXFLAGS_RELEASE *= -Os" \
    "QMAKE_CFLAGS_RELEASE -= -O2" "QMAKE_CFLAGS_RELEASE *= -Os" \
    "QMAKE_CC=emcc" "QMAKE_CXX=em++" "QMAKE_LINK=em++" "QMAKE_LINK_C=emcc" \
    "QMAKE_AR=emar cqs" "QMAKE_RANLIB=emranlib" \
    "QMAKE_CFLAGS_STATIC_LIB=" "QMAKE_CXXFLAGS_STATIC_LIB=" \
    "QMAKE_CFLAGS+=$CFLAGS_EM $cflags" "QMAKE_CXXFLAGS+=$CFLAGS_EM $cflags" \
    "QMAKE_LFLAGS+=$LFLAGS_EM $CFLAGS_EM $lflags" \
    "DEFINES+=__linux__ HAVE_UNISTD_H _RWSTD_NO_SETRLIMIT" \
    "CONFIG+=x2t_wasm not_use_dynamic_libs staticlib disable_precompiled_header core_disable_all_warnings" \
    "$CORE/$pro" > qmake.log 2>&1 || { cat qmake.log; exit 1; }
  if [ -n "${KEEP_GOING:-}" ]; then  # porting to a new version: list every compile error, go on
    emmake make -k -j"$JOBS" -s > make.log 2>&1 || { grep -E -A3 ' error:' make.log | head -60; FAILED+=" $name"; }
    cd "$W"; return 0
  fi
  emmake make -j"$JOBS" -s > make.log 2>&1 || { grep -E -B2 -A6 ' error:|Error [0-9]' make.log | tail -80; exit 1; }
  cd "$W"
  mark "lib-$name"
}
FAILED=""
# Build a project with a .pri temporarily edited (CryptPad: avoids duplicate symbols between libraries).
with_sed() { # file sed-expr -- qbuild args
  local file="$CORE/$1" expr="$2"; shift 3
  cp "$file" "$file.orig"; sed -i -e "$expr" "$file"
  qbuild "$@" || { mv "$file.orig" "$file"; exit 1; }
  mv "$file.orig" "$file"
}
NOFT='s,$$FREETYPE_PATH/[^ ]*\.c,,'
qbuild UnicodeConverter UnicodeConverter/UnicodeConverter.pro
qbuild kernel Common/kernel.pro
qbuild StarMathConverter OdfFile/Reader/Converter/StarMath2OOXML/StarMath2OOXML.pro
with_sed Common/3dParty/html/css/CssCalculator.pri 's,$$PWD/src/[^ ]*\.cpp,,' -- \
  graphics DesktopEditor/graphics/pro/graphics.pro "-Wno-register"
qbuild network Common/Network/network.pro
qbuild ooxmlsignature DesktopEditor/xmlsec/src/ooxmlsignature.pro
qbuild TxtXmlFormatLib TxtFile/Projects/Linux/TxtXmlFormatLib.pro
qbuild BinDocument OOXML/Projects/Linux/BinDocument/BinDocument.pro
qbuild DocxFormatLib OOXML/Projects/Linux/DocxFormatLib/DocxFormatLib.pro
qbuild PPTXFormatLib OOXML/Projects/Linux/PPTXFormatLib/PPTXFormatLib.pro
qbuild XlsbFormatLib OOXML/Projects/Linux/XlsbFormatLib/XlsbFormatLib.pro
qbuild VbaFormatLib MsBinaryFile/Projects/VbaFormatLib/Linux/VbaFormatLib.pro
qbuild DocFormatLib MsBinaryFile/Projects/DocFormatLib/Linux/DocFormatLib.pro
qbuild PptFormatLib MsBinaryFile/Projects/PPTFormatLib/Linux/PPTFormatLib.pro
qbuild XlsFormatLib MsBinaryFile/Projects/XlsFormatLib/Linux/XlsFormatLib.pro
qbuild OdfFormatLib OdfFile/Projects/Linux/OdfFormatLib.pro
qbuild RtfFormatLib RtfFile/Projects/Linux/RtfFormatLib.pro
qbuild CompoundFileLib Common/cfcpp/cfcpp.pro
qbuild CryptoPPLib Common/3dParty/cryptopp/project/cryptopp.pro
with_sed DesktopEditor/graphics/pro/freetype.pri "$NOFT" -- PdfFile PdfFile/PdfFile.pro
qbuild OFDFile OFDFile/OFDFile.pro
qbuild doctrenderer DesktopEditor/doctrenderer/wasm/doctrenderer_wasm.pro
with_sed DesktopEditor/graphics/pro/freetype.pri "$NOFT" -- HtmlFile2 HtmlFile2/HtmlFile2.pro
qbuild EpubFile EpubFile/CEpubFile.pro
qbuild XpsFile XpsFile/XpsFile.pro
qbuild DjVuFile DjVuFile/DjVuFile.pro
qbuild IWorkFile Apple/IWork.pro
qbuild HWPFile HwpFile/HWPFile.pro
qbuild DocxRenderer DocxRenderer/DocxRenderer.pro

[ -z "$FAILED" ] || { echo "failed:$FAILED"; exit 1; }

# ---------------------------------------------------------------- x2t
qbuild x2t X2tConverter/build/Qt/X2tConverter.pro "" \
  "-L$LIBDIR -looxmlsignature -L$W/deps/openssl/lib -lssl -lcrypto -L$W/deps/boost/lib --pre-js /src/stubs/pre-js.js -sEXPORTED_RUNTIME_METHODS=ccall,FS -sEXPORTED_FUNCTIONS=_main1"

log "package"
B="$CORE/build/bin/linux_64"
rm -rf /out/* && cp "$B/x2t" /out/x2t.js && cp "$B/x2t.wasm" /out/x2t.wasm
cd /out
brotli -f -k x2t.wasm x2t.js
zip -q -X x2t.zip x2t.wasm x2t.wasm.br x2t.js x2t.js.br
sha512sum x2t.zip > x2t.zip.sha512
{
  echo "x2t-wasm $X2T_VERSION"
  echo "ONLYOFFICE/core $X2T_CORE_TAG ($X2T_CORE_COMMIT), build_tools $X2T_BUILD_TOOLS_TAG ($X2T_BUILD_TOOLS_COMMIT)"
  echo "emsdk $(emcc --version | head -1)"
  echo "boost $X2T_BOOST_VERSION, openssl $X2T_OPENSSL_TAG, hyphen $X2T_HYPHEN_COMMIT"
  echo "inputs sha256/16: $inputs"
  echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "AGPL-3.0-only (ONLYOFFICE/core, Ascensio System SIA), built by Twake Desktop NG (infra/x2t-wasm)"
  ls -l x2t.js x2t.wasm x2t.zip | awk '{print $5, $9}'
} > BUILD-INFO.txt
cat BUILD-INFO.txt
