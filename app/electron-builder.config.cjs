// electron-builder configuration of Twake Desktop NG.
// - Linux (deb, rpm, AppImage): run by `bin/build linux` inside the tdesk-build:22.04 container (see
//   infra/build/Dockerfile), after `pnpm build` and `cargo build`.
// - Windows (NSIS, per-user): run by the CI job `windows-packages` (windows runner, .github/workflows/ci.yml),
//   after `pnpm build` and `cargo build -p twake-vfs-windows`. See docs/environnement/paquets-windows.md.
// - macOS (dmg, zip): run by `bin/build macos` on a Mac, after `pnpm build` and `macos/build.sh --package`.
//   See macos/README.md.
// Inputs (environment):
//   TDESK_TWAKE_SYNC     path of the twake-sync binary to ship (Linux builds)
//   TDESK_TWAKE_VFS      path of twake-vfs.exe to ship (Windows builds)
//   TDESK_MACOS_CONTENTS folder « Contents » made by macos/build.sh --package (macOS builds)
//   TDESK_UPDATE_CONFIG  optional JSON file {feed, token?} copied to resources/update.json (src/main/updater.ts)
// The version comes from the command line (-c.extraMetadata.version=…), not from package.json.
const fs = require('node:fs');
const path = require('node:path');

const here = (...p) => path.join(__dirname, ...p);
const twakeSync = process.env.TDESK_TWAKE_SYNC;
const twakeVfs = process.env.TDESK_TWAKE_VFS;
const macContents = process.env.TDESK_MACOS_CONTENTS;
const service = macContents ? path.join(macContents, 'Helpers/Twake Drive.app') : twakeVfs || twakeSync;
if (!service || !fs.existsSync(service)) {
  throw new Error('TDESK_TWAKE_SYNC (Linux) or TDESK_TWAKE_VFS (Windows) must point to the service binary, TDESK_MACOS_CONTENTS to what macos/build.sh --package made');
}
const updateConfig = process.env.TDESK_UPDATE_CONFIG;
const unit = here('packaging/linux/twake-sync.service');
// One instance per account (ADR 034); twake-sync.service (one account, before ADR 034) shipped one more version.
const template = here('packaging/linux/twake-sync@.service');
const electronVersion = require(here('node_modules/electron/package.json')).version;
// x2t-wasm (offline Office editing, app/README-office.md), fetched by scripts/fetch-x2t.mjs: shipped in
// resources/x2t when present (bin/build always fetches it).
const x2tVersion = fs.readFileSync(here('src/office/x2t.ts'), 'utf8').match(/version: '([^']+)'/)[1];
const x2t = here('vendor/x2t', x2tVersion);
// Free font pack of the offline Office editor (src/office/fonts.ts), fetched by scripts/fetch-fonts.mjs: shipped in
// resources/fonts when present (bin/build builds or fetches it). Its NOTICE.md lists the fonts and their licences.
const fontsVersion = fs.readFileSync(here('src/office/fonts.ts'), 'utf8').match(/version: '([^']+)'/)[1];
const fonts = here('vendor/fonts', fontsVersion);

// Nautilus extension (emblems, "Toujours conserver" / "Libérer de l'espace", app/README.md) and its emblems:
// system-wide, loaded by python3-nautilus (recommended) for every user.
const emblems = fs.readdirSync(here('linux/icons/emblems')).filter(f => f.endsWith('.svg'));
const fpmFiles = [
  `${unit}=/usr/lib/systemd/user/twake-sync.service`,
  `${template}=/usr/lib/systemd/user/twake-sync@.service`,
  `${here('linux/nautilus/twake_desktop_ng.py')}=/usr/share/nautilus-python/extensions/twake_desktop_ng.py`,
  ...emblems.map(f => `${here('linux/icons/emblems', f)}=/usr/share/icons/hicolor/scalable/emblems/${f}`),
];

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'app.twake.desktop.ng', // distinct from cozy-desktop ("Twake Desktop", io.cozy.desktop)
  productName: 'Twake Desktop NG',
  executableName: 'twake-desktop-ng',
  copyright: 'Copyright © 2026 Linagora',
  directories: { output: 'release', buildResources: 'packaging' },
  // The Electron binary already fetched by `node node_modules/electron/install.js` (for the platform the build runs
  // on, which is always the target platform: Windows installers are built on a Windows runner, since building NSIS on
  // Linux needs wine — electron-builder runs the generated uninstaller to extract it).
  electronDist: here('node_modules/electron/dist'),
  electronVersion,
  // Main, preload and renderer are bundled (esbuild, vite): no node_modules in the package.
  files: ['package.json', 'dist/**', '!dist/**/*.map', '!dist/icons/**', '!dist/main/mock-service.cjs', '!dist/main/service-client.cjs'],
  // package.json stays a dev manifest: metadata needed by the deb/rpm targets and the desktop integration.
  extraMetadata: {
    homepage: 'https://github.com/Benibur/twake-desktop-ng',
    author: { name: 'Linagora', email: 'twake-desktop@linagora.com' },
    // Wayland app_id / X11 WM_CLASS = name of the .desktop file: windows are grouped under its icon.
    desktopName: 'twake-desktop-ng.desktop',
    // Windows: the per-user install directory is named after the package (%LOCALAPPDATA%\Programs\twake-desktop-ng),
    // and so is the updater's cache. Linux packages keep their explicit names (deb/rpm packageName, executableName).
    ...(twakeVfs ? { name: 'twake-desktop-ng' } : {}),
  },
  npmRebuild: false,
  nodeGypRebuild: false,
  asar: true,
  extraResources: [
    ...(macContents ? [] : twakeVfs ? [{ from: twakeVfs, to: 'bin/twake-vfs.exe' }]
      : [{ from: twakeSync, to: 'bin/twake-sync' }, { from: unit, to: 'systemd/twake-sync.service' }, { from: template, to: 'systemd/twake-sync@.service' }]),
    ...(updateConfig ? [{ from: updateConfig, to: 'update.json' }] : []),
    ...(fs.existsSync(path.join(x2t, 'x2t.wasm')) ? [{ from: x2t, to: 'x2t' }] : []),
    ...(fs.existsSync(path.join(fonts, 'sdkjs/common/AllFonts.js')) ? [{ from: fonts, to: 'fonts' }] : []),
  ],
  artifactName: 'twake-desktop-ng-${version}-${arch}.${ext}',
  // Update metadata (test-linux.yml) for the token-protected feed (docs/decisions/015). The app sets the
  // feed URL itself at run time (channel chosen in the preferences); this entry only names the files.
  publish: [{ provider: 'generic', url: 'https://updates.tdesk.dev.sonadresse.com/test', channel: 'test' }],
  linux: {
    target: ['deb', 'rpm', 'AppImage'],
    category: 'Network',
    icon: 'dist/icons',
    synopsis: 'Votre Twake Drive dans le gestionnaire de fichiers',
    // "Ouvrir avec Twake Desktop NG" for Office documents (embedded editor, app/README-office.md).
    mimeTypes: [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    description: 'Twake Desktop NG : le Twake Drive dans le gestionnaire de fichiers (fichiers à la demande, '
      + 'hors ligne, synchronisation), avec le service twake-sync (FUSE 3).',
    maintainer: 'Linagora <twake-desktop@linagora.com>',
    vendor: 'Linagora',
    desktop: {
      entry: {
        Name: 'Twake Desktop NG',
        GenericName: 'Synchronisation Twake Drive',
        Comment: 'Votre Twake Drive dans le gestionnaire de fichiers',
        Keywords: 'Twake;Drive;sync;synchronisation;cloud;',
        StartupWMClass: 'twake-desktop-ng',
      },
    },
  },
  deb: {
    packageName: 'twake-desktop-ng',
    // electron-builder's defaults + FUSE 3 (ADR 006: required, no fallback).
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'fuse3'],
    recommends: ['libappindicator3-1', 'gnome-keyring', 'python3-nautilus'],
    afterInstall: 'packaging/linux/after-install.tpl',
    afterRemove: 'packaging/linux/after-remove.tpl',
    fpm: fpmFiles,
  },
  rpm: {
    packageName: 'twake-desktop-ng',
    depends: ['gtk3', 'libnotify', 'nss', 'libXScrnSaver', '(libXtst or libXtst6)', 'xdg-utils', 'at-spi2-core', '(libuuid or libuuid1)', 'libsecret', 'fuse3'],
    afterInstall: 'packaging/linux/after-install.tpl',
    afterRemove: 'packaging/linux/after-remove.tpl',
    // No /usr/lib/.build-id links: they would clash with any other Electron app packaged as rpm.
    fpm: ['--rpm-rpmbuild-define', '_build_id_links none', ...fpmFiles],
  },
  // AppImage: static type-2 runtime (mounts with fusermount3, no libfuse2, absent from Ubuntu 24.04+).
  toolsets: { appimage: '1.0.3' },
  // Windows: per-user NSIS installer (no administrator right, %LOCALAPPDATA%\Programs\twake-desktop-ng), silent
  // with /S. Not signed yet (ADR 012): SmartScreen warns when the installer is downloaded by a browser.
  // Update metadata: test.yml (channel "test", same feed as Linux, docs/decisions/017).
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'dist/icons/icon.ico',
    // Office documents open in the embedded editor (Ben, 2026-12-15; Linux: linux.mimeTypes). The NSIS installer
    // registers one ProgID per extension in HKCU\Software\Classes (`name`: registry key, `description`: file type
    // shown by Explorer); the command is `twake-desktop-ng.exe "%1"`, read by main.ts (filesToOpen), also through
    // `second-instance` when the app already runs. installer.nsh translates the verb and cleans up on uninstall.
    fileAssociations: [
      { ext: 'docx', name: 'TwakeDesktopNG.docx', description: 'Document Word', role: 'Editor',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      { ext: 'xlsx', name: 'TwakeDesktopNG.xlsx', description: 'Classeur Excel', role: 'Editor',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      { ext: 'pptx', name: 'TwakeDesktopNG.pptx', description: 'Présentation PowerPoint', role: 'Editor',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
    ],
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    allowElevation: false,
    runAfterFinish: true,
    deleteAppDataOnUninstall: false,
    shortcutName: 'Twake Desktop NG',
    uninstallDisplayName: 'Twake Desktop NG',
    artifactName: 'twake-desktop-ng-${version}-setup-${arch}.${ext}',
    // Stops twake-vfs.exe before files are replaced; removes the Run key and the sync root on a real uninstall.
    include: 'packaging/windows/installer.nsh',
  },
  // macOS (ADR 037): « Twake Drive.app » (service, supervisor, Finder extension) is built and signed by macos/build.sh and
  // taken in as it is: electron-builder signs around it. The certificate comes from the command line (bin/build macos).
  // No update by itself before the Developer ID signature (ADR 012).
  extraFiles: macContents ? [{ from: macContents, to: '.' }] : [],
  mac: {
    target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
    executableName: 'Twake Desktop NG', // also the name of the .app: what the Finder shows
    icon: 'dist/icons/icon.icns',
    category: 'public.app-category.productivity',
    minimumSystemVersion: '15.0',
    // The app speaks French only: what macOS adds to its menus and dialogs does too.
    extendInfo: {
      CFBundleDevelopmentRegion: 'fr', CFBundleLocalizations: ['fr'],
      // macOS asks the user only when they forbid the background activity: the service then acts in the name of the app.
      NSFileProviderDomainUsageDescription: 'Twake Desktop NG ouvre les fichiers de votre Twake Drive dans le Finder.',
    },
    signIgnore: ['/Contents/Helpers/'],
    entitlements: macContents && path.join(macContents, '../electron.entitlements'),
    entitlementsInherit: macContents && path.join(macContents, '../electron-helpers.entitlements'),
    notarize: false,
  },
};
