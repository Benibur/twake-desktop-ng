// Automatic updates (electron-updater, "generic" provider) from the Twake Desktop NG test feed
// (docs/decisions/015). The feed is outside the SSO but protected by a bearer token sent in a header;
// without a token the updater stays off (the server denies by default anyway).
//
// Settings, first match wins:
//   feed URL : TDESK_UPDATE_FEED, then "feed" of <resources>/update.json (written by bin/build)
//   token    : TDESK_UPDATE_TOKEN, then <userData>/update-token (one line, mode 600), then "token" of update.json
//   channel  : the app setting updateChannel ("test" | "stable") -> <feed>/<channel>/<channel>-linux.yml
//              (Windows: <channel>.yml, NSIS installer)
// Linux: the AppImage replaces itself (downloaded in the background, installed when the app quits, or
// right away on a click on the notification). deb/rpm: electron-updater downloads the package and installs
// it with pkexec when the user clicks the notification (administrator password asked by the system).
import { app, nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { autoUpdater } from 'electron-updater';
import type { AppUpdater } from 'electron-updater';
import { iconPng } from './icons';
import { notify } from './notify';

export interface UpdateSettings { feed: string; token: string | null; channel: string }

type Log = (event: string, data?: Record<string, unknown>) => void;

function readJson(file: string): Record<string, unknown> {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function readToken(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

export function updateSettings(userData: string, channel: string, env = process.env, resources = process.resourcesPath): UpdateSettings | null {
  const embedded = resources ? readJson(path.join(resources, 'update.json')) : {};
  const feed = env.TDESK_UPDATE_FEED || (typeof embedded.feed === 'string' ? embedded.feed : '');
  if (!feed) return null;
  const token = env.TDESK_UPDATE_TOKEN || readToken(path.join(userData, 'update-token'))
    || (typeof embedded.token === 'string' && embedded.token ? embedded.token : null);
  return { feed: feed.replace(/\/+$/, ''), token, channel: channel === 'stable' ? 'stable' : 'test' };
}

/** Kind of installation: "AppImage", "deb", "rpm", "nsis" or null (unpacked / dev). */
export function packageKind(env = process.env, resources = process.resourcesPath, platform = process.platform): string | null {
  if (env.APPIMAGE) return 'AppImage';
  // Windows: the NSIS installer writes app-update.yml next to the resources (electron-builder, publish config).
  if (platform === 'win32') return fs.existsSync(path.join(resources, 'app-update.yml')) ? 'nsis' : null;
  try { return fs.readFileSync(path.join(resources, 'package-type'), 'utf8').trim() || null; } catch { return null; }
}

/** Feed, token, channel and install policy of an updater (the app's autoUpdater, or one built by the tests). */
export function configureUpdater(u: AppUpdater, settings: UpdateSettings, kind: string, log: Log): void {
  u.logger = {
    info: (m: unknown) => log('updater', { level: 'info', msg: String(m) }),
    warn: (m: unknown) => log('updater', { level: 'warn', msg: String(m) }),
    error: (m: unknown) => log('updater', { level: 'error', msg: String(m) }),
    debug: () => {},
  };
  u.setFeedURL({ provider: 'generic', url: `${settings.feed}/${settings.channel}`, channel: settings.channel });
  u.channel = settings.channel;
  u.allowDowngrade = false; // setting the channel turns it on
  u.requestHeaders = { Authorization: `Bearer ${settings.token}` };
  u.autoDownload = true;
  // AppImage, NSIS (per-user, no admin): silent replacement at quit. deb/rpm: the install asks for the admin
  // password: only on a click. NSIS builds are not signed yet (ADR 012): electron-updater only checks the
  // signature when the build declares a publisherName, which ours does not; the SHA-512 of test.yml is checked.
  u.autoInstallOnAppQuit = kind === 'AppImage' || kind === 'nsis';
}

export function startUpdater(opts: { userData: string; channel: string; log: Log; enabled: boolean; closeWindows: () => Promise<boolean> | null }): void {
  const { log } = opts;
  // The windows close first: the AppImage starts its new version at once, which gives up if this one still runs.
  const install = async (version: string, trigger: string, silent: boolean) => {
    if (await opts.closeWindows() === false) return;
    log('update-install', { version, trigger });
    autoUpdater.quitAndInstall(silent, true);
  };
  if (!opts.enabled || !app.isPackaged) { log('update-disabled', { reason: app.isPackaged ? 'test mode' : 'not packaged' }); return; }
  if (process.platform !== 'linux' && process.platform !== 'win32') { log('update-disabled', { reason: 'linux and windows only for now' }); return; }
  const settings = updateSettings(opts.userData, opts.channel);
  const kind = packageKind();
  if (!settings) { log('update-disabled', { reason: 'no feed configured' }); return; }
  if (!settings.token) { log('update-disabled', { reason: 'no feed token', feed: settings.feed }); return; }
  if (!kind) { log('update-disabled', { reason: 'unknown package kind' }); return; }

  configureUpdater(autoUpdater, settings, kind, log);
  log('update-enabled', { feed: settings.feed, channel: settings.channel, kind, version: app.getVersion() });

  autoUpdater.on('update-available', info => log('update-available', { version: info.version }));
  autoUpdater.on('update-not-available', info => log('update-not-available', { latest: info.version }));
  autoUpdater.on('error', e => log('update-error', { error: String(e?.message ?? e) }));
  autoUpdater.on('update-downloaded', info => {
    log('update-downloaded', { version: info.version, kind });
    // Test hook (bin/deploy-vms): install and relaunch at once.
    if (process.env.TDESK_UPDATE_RESTART === '1') { void install(info.version, 'env', true); return; }
    notify({
      title: `Twake Desktop NG ${info.version} est prête`,
      body: kind === 'AppImage' || kind === 'nsis' ? 'Elle sera installée à la fermeture. Cliquez pour redémarrer maintenant.'
        : 'Cliquez pour l’installer (mot de passe administrateur demandé).',
      icon: nativeImage.createFromBuffer(iconPng(64)),
    }, { click: () => void install(info.version, 'notification', false) });
  });

  const check = () => { autoUpdater.checkForUpdates().catch(e => log('update-error', { error: String(e?.message ?? e) })); };
  const intervalS = Number(process.env.TDESK_UPDATE_INTERVAL_S) || 4 * 3600;
  setTimeout(check, Number(process.env.TDESK_UPDATE_DELAY_S ?? 10) * 1000);
  setInterval(check, intervalS * 1000).unref();
}
