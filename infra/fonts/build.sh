#!/usr/bin/env bash
# Builds the font pack of the offline Office editor. Runs INSIDE the tdesk-fonts image (infra/fonts/Dockerfile),
# started by `bin/build fonts`:
#   /src      this directory (read-only): versions.env, fonts.list, licences/
#   /x2t.env  infra/x2t-wasm/versions.env (read-only): ONLYOFFICE/core and build_tools pins, shared with x2t
#   /work     Docker volume: downloads, sources, objects (incremental, stamps)
#   /out      output: twake-fonts.zip (+ .sha512), BUILD-INFO.txt, and the unpacked pack in pack/
# Steps: ICU 74.2 (as build_tools does on Linux), then ONLYOFFICE/core's UnicodeConverter, kernel, graphics and
# allfontsgen compiled natively with qmake (nothing patched), then allfontsgen run on the free fonts of fonts.list
# (never the system's: --use-system=false) -> AllFonts.js, font thumbnails, web font files, font_selection.bin.
set -euo pipefail
. /x2t.env
. /src/versions.env
JOBS="${JOBS:-10}"
W=/work
CORE=$W/core
BT=$W/build_tools
STAMPS=$W/stamps
mkdir -p "$W/dl" "$W/obj" "$STAMPS" /out
export PRODUCT_VERSION="$X2T_PRODUCT_VERSION" BUILD_NUMBER="$X2T_BUILD_NUMBER"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=advice.detachedHead GIT_CONFIG_VALUE_0=false

log() { printf '\n== %s %s\n' "$(date +%H:%M:%S)" "$*"; }
done_() { [ -e "$STAMPS/$1" ]; }
mark() { touch "$STAMPS/$1"; }
clone_pinned() { # url tag commit dir
  [ -d "$4/.git" ] && [ "$(git -C "$4" rev-parse HEAD)" = "$3" ] && return 0
  rm -rf "$4"
  git clone -q --depth 1 --branch "$2" "$1" "$4"
  local got; got="$(git -C "$4" rev-parse HEAD)"
  [ "$got" = "$3" ] || { echo "$1 $2: expected $3, got $got" >&2; exit 1; }
}

# ---------------------------------------------------------------- tool inputs changed? -> rebuild the tool
tool_inputs="$(printf '%s ' "$X2T_CORE_COMMIT" "$X2T_BUILD_TOOLS_COMMIT" "$FONTS_ICU_VERSION" | sha256sum | cut -c1-16)"
if [ "$(cat "$STAMPS/tool-inputs" 2>/dev/null)" != "$tool_inputs" ]; then
  log "allfontsgen inputs changed ($tool_inputs): fresh build"
  rm -f "${STAMPS:?}"/*; rm -rf "$CORE" "$W/obj" "$W/icu"; mkdir -p "$W/obj"
  echo "$tool_inputs" > "$STAMPS/tool-inputs"
fi

# ---------------------------------------------------------------- sources
if ! done_ core-src; then
  log "ONLYOFFICE/core $X2T_CORE_TAG, build_tools $X2T_BUILD_TOOLS_TAG"
  clone_pinned https://github.com/ONLYOFFICE/core.git "$X2T_CORE_TAG" "$X2T_CORE_COMMIT" "$CORE"
  clone_pinned https://github.com/ONLYOFFICE/build_tools.git "$X2T_BUILD_TOOLS_TAG" "$X2T_BUILD_TOOLS_COMMIT" "$BT"
  # The only change: graphics without HEIF images (libheif, x265, libde265 would be built for nothing:
  # allfontsgen only reads fonts and writes PNG thumbnails). Opt-in through CONFIG+=no_heif below.
  sed -i 's/^!build_xp {$/!build_xp:!no_heif {/' "$CORE/DesktopEditor/graphics/pro/raster.pri"
  grep -q '!build_xp:!no_heif' "$CORE/DesktopEditor/graphics/pro/raster.pri"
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
fetch harfbuzz harfbuzz make.py
fetch brotli brotli make.py
if ! done_ fetch-hyphen; then  # build_tools clones hyphen's master: pinned (infra/x2t-wasm/versions.env)
  log "fetch hyphen"
  rm -rf "$CORE/Common/3dParty/hyphen/hyphen"
  git clone -q https://github.com/hunspell/hyphen "$CORE/Common/3dParty/hyphen/hyphen"
  git -C "$CORE/Common/3dParty/hyphen/hyphen" checkout -q "$X2T_HYPHEN_COMMIT"
  mark fetch-hyphen
fi

# ---------------------------------------------------------------- ICU (build_tools/scripts/core_common/modules/icu.py)
ICU_OUT="$CORE/Common/3dParty/icu/linux_64/build"
ICU_MAJOR="${FONTS_ICU_VERSION%_*}"
if ! done_ icu; then
  log "ICU $FONTS_ICU_VERSION"
  f="$W/dl/icu4c-$FONTS_ICU_VERSION-src.tgz"
  [ -e "$f" ] || curl -fsSL -o "$f" "https://github.com/unicode-org/icu/releases/download/release-${FONTS_ICU_VERSION/_/-}/icu4c-$FONTS_ICU_VERSION-src.tgz"
  echo "$FONTS_ICU_SHA256  $f" | sha256sum -c -
  rm -rf "$W/icu" && mkdir -p "$W/icu/build" && tar -xzf "$f" -C "$W/icu"
  (cd "$W/icu/build" && ../icu/source/runConfigureICU Linux --prefix="$W/icu/install" >/dev/null \
    && make -j"$JOBS" >/dev/null 2>&1 && make install >/dev/null)
  mkdir -p "$ICU_OUT"
  cp "$W/icu/install/lib/libicuuc.so.${FONTS_ICU_VERSION/_/.}" "$ICU_OUT/libicuuc.so.$ICU_MAJOR"
  cp "$W/icu/install/lib/libicudata.so.${FONTS_ICU_VERSION/_/.}" "$ICU_OUT/libicudata.so.$ICU_MAJOR"
  rm -rf "$ICU_OUT/include" && cp -R "$W/icu/install/include" "$ICU_OUT/include"
  mark icu
fi

# ---------------------------------------------------------------- core libraries + allfontsgen (native)
qbuild() { # name project
  done_ "lib-$1" && return 0
  log "build $1 ($2)"
  mkdir -p "$W/obj/$1" && cd "$W/obj/$1"
  qmake -r "CONFIG+=release no_heif disable_precompiled_header core_disable_all_warnings" "$CORE/$2" > qmake.log 2>&1 \
    || { cat qmake.log; exit 1; }
  make -j"$JOBS" -s > make.log 2>&1 || { grep -v 'warning:' make.log | tail -40; exit 1; }
  cd "$W"
  mark "lib-$1"
}
qbuild UnicodeConverter UnicodeConverter/UnicodeConverter.pro
qbuild kernel Common/kernel.pro
qbuild graphics DesktopEditor/graphics/pro/graphics.pro
qbuild allfontsgen DesktopEditor/AllFontsGen/AllFontsGen.pro
TOOL="$CORE/build/bin/linux_64/allfontsgen"
[ -x "$TOOL" ] || TOOL="$(find "$CORE/build" -type f -name allfontsgen -perm -u+x | head -1)"
export LD_LIBRARY_PATH="$CORE/build/lib/linux_64:$ICU_OUT"

# ---------------------------------------------------------------- free fonts
log "ONLYOFFICE/core-fonts $FONTS_CORE_FONTS_TAG"
clone_pinned https://github.com/ONLYOFFICE/core-fonts.git "$FONTS_CORE_FONTS_TAG" "$FONTS_CORE_FONTS_COMMIT" "$W/core-fonts"
# Fixed input path (recorded by the server-side index, not shipped).
rm -rf /fonts && mkdir -p /fonts
entries() { sed -e 's/#.*//' /src/fonts.list | awk -F'|' 'NF >= 2 { gsub(/^ +| +$/, "", $1); gsub(/^ +| +$/, "", $2); gsub(/^ +| +$/, "", $3); print $1 "|" $2 "|" $3 }'; }
while IFS='|' read -r p _ _; do
  case "$p" in
    -*) rm -rf "/fonts/${p#-}" ;;
    *) [ -e "$W/core-fonts/$p" ] || { echo "fonts.list: $p not in core-fonts" >&2; exit 1; }
       mkdir -p "/fonts/$(dirname "$p")"; cp -R "$W/core-fonts/$p" "/fonts/$p" ;;
  esac
done < <(entries)
# Licence of each directory: its own file, else ours (licences/<dir>.txt).
while IFS='|' read -r p _ _; do
  case "$p" in -*) continue ;; esac
  if [ -f "/src/licences/$p.txt" ]; then cp "/src/licences/$p.txt" "/fonts/$p/LICENSE.txt"; fi
  compgen -G "/fonts/$p/[LlOoCc][IiFfOo][CcLlPp]*" >/dev/null || { echo "no licence file for $p (add infra/fonts/licences/$p.txt)" >&2; exit 1; }
done < <(entries)

log "allfontsgen"
P=/out/pack
rm -rf "$P" /tmp/server && mkdir -p "$P/fonts" "$P/sdkjs/common/Images" /tmp/server
# The server-side index (AllFonts.js + font_selection.bin for a native x2t) is not shipped: our x2t-wasm has no
# access to the font files (no NODEFS); only the editor's index, thumbnails and web font files are.
"$TOOL" --input=/fonts --use-system=false \
  --allfonts-web="$P/sdkjs/common/AllFonts.js" --allfonts=/tmp/server/AllFonts.js \
  --images="$P/sdkjs/common/Images" --selection=/tmp/server/font_selection.bin --output-web="$P/fonts"
# Licences (and READMEs) of each font directory; the font files themselves are fonts/NNN.
(cd /fonts && find . -type f ! -iname '*.ttf' ! -iname '*.otf' ! -iname '*.ttc' -exec install -D -m 644 {} "$P/licences/{}" \;)

# ---------------------------------------------------------------- notice, package
{
  echo "# Polices de l'éditeur Office hors ligne de Twake Desktop NG / Fonts of the offline Office editor"
  echo
  echo "Font pack $FONTS_VERSION. Only freely licensed fonts, taken from ONLYOFFICE/core-fonts $FONTS_CORE_FONTS_TAG"
  echo "($FONTS_CORE_FONTS_COMMIT, https://github.com/ONLYOFFICE/core-fonts). No Microsoft font is included: documents"
  echo "using Calibri, Cambria, Arial, Times New Roman or Courier New are displayed with metric-compatible substitutes"
  echo "(same character widths). Index (AllFonts.js, font_selection.bin, thumbnails) generated by ONLYOFFICE's allfontsgen"
  echo "($X2T_CORE_TAG, AGPL-3.0, built from source by infra/fonts/build.sh). The web font files fonts/NNN are these"
  echo "same fonts, renamed by allfontsgen; src/ holds the original files and each directory's licence (LICENSE*, OFL*)."
  echo
  echo "| Directory | Licence | Role | Families |"
  echo "|---|---|---|---|"
  while IFS='|' read -r p lic role; do
    case "$p" in -*) continue ;; esac
    fam="$(find "/fonts/$p" -type f \( -iname '*.ttf' -o -iname '*.otf' -o -iname '*.ttc' \) -exec fc-scan --format '%{family[0]}\n' {} \; | sort -u | paste -sd, - | sed 's/,/, /g')"
    echo "| $p | $lic | $role | $fam |"
  done < <(entries)
} > "$P/NOTICE.md"
nfiles="$(find "$P/fonts" -type f | wc -l)"
{
  echo "twake-fonts $FONTS_VERSION"
  echo "allfontsgen: ONLYOFFICE/core $X2T_CORE_TAG ($X2T_CORE_COMMIT), build_tools $X2T_BUILD_TOOLS_TAG, ICU $FONTS_ICU_VERSION"
  echo "fonts: ONLYOFFICE/core-fonts $FONTS_CORE_FONTS_TAG ($FONTS_CORE_FONTS_COMMIT), $nfiles web font files"
} > "$P/BUILD-INFO.txt"
cd "$P"
rm -f /out/twake-fonts.zip
# Reproducible archive: fixed order and timestamps.
find . -exec touch -h -d '2000-01-01T00:00:00Z' {} +
find . -type f | LC_ALL=C sort | zip -q -X -D /out/twake-fonts.zip -@
cd /out && sha512sum twake-fonts.zip > twake-fonts.zip.sha512
{ cat "$P/BUILD-INFO.txt"; echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ)"; cat twake-fonts.zip.sha512; } > /out/BUILD-INFO.txt
cat /out/BUILD-INFO.txt; du -sh "$P" /out/twake-fonts.zip
