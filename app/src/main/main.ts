// Twake Desktop NG — Electron main process: tray, windows, service client, OAuth wizard.
// The UI computes nothing about the sync: it subscribes to the service and forwards its events.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, screen, session, shell, Tray, WebContentsView } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ServiceClient, RpcError } from '../service/client';
import { SocketTransport } from '../service/transport';
import { defaultSocketPath, METHODS } from '../service/contract';
import type { ActivityEntry, Conflict, MethodName, SearchHit, ServiceEvent, SyncStatus } from '../service/contract';
import { hitsOfServerSearch } from '../shared/remote-search';
import { MockService, serveMock } from '../service/mock/server';
import type { ScenarioName } from '../service/mock/scenarios';
import { IPC } from '../shared/ipc';
import type { AppsList, Bounds, PrefsTab, RpcReply, TwakeApp, UiAction, UiConfig, UiState, ViewName, WizardEvent, WizardStage } from '../shared/ipc';
import { deviceName, driveMoveNotice, statusView } from '../shared/present';
import { buildLinuxMenu, buildPanelContextMenu, tooltip } from '../shared/trayMenu';
import type { TrayAction, TrayItem } from '../shared/trayMenu';
import { AccountStore, binaryRunner } from './account';
import { ConfigStore } from './config';
import { findSyncBinary, ServiceManager } from './service';
import type { ManagedService, ServiceMode } from './service';
import { WindowsServiceManager } from './service-windows';
import { setSyncService } from '../office/mount';
import { iconPng } from './icons';
import { authorizeUrl, checkAddress, exchangeCode, makePkce, parseCallback, REDIRECT_URI, registerClient, revokeClient } from './oauth';
import type { OAuthClient } from './oauth';
import { AutoLogin } from './autologin';
import { slugOfUrl, spaceHosts } from '../apps/hosts';
import { diskInfo, filesToOpen, hasTrayHost, launchRaised, netCheck, OFFICE_EXT, setLaunchAtLogin, systemChecks } from './system';
import { OfficeManager, registerOfficeSchemes } from '../office';
import { APPS_PARTITION, AppWindows } from '../apps/windows';
import { startUpdater } from './updater';
import { Launcher } from './launcher';

// ---------------------------------------------------------------- options
const argv = process.argv.slice(1);
const flag = (name: string) => argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const TEST = process.env.TDESK_TEST === '1';
const SERVICE = flag('service') ?? process.env.TDESK_SERVICE ?? `socket:${defaultSocketPath(os.homedir())}`;
const TRAY_MODE: 'menu' | 'panel' = (flag('tray-mode') ?? process.env.TDESK_TRAY_MODE ?? (process.platform === 'linux' ? 'menu' : 'panel')) === 'panel' ? 'panel' : 'menu';
const OPEN = flag('open') ?? process.env.TDESK_OPEN;
// `--launcher`: show the launcher (GNOME custom shortcut under Wayland, src/main/launcher.ts). Single instance: also
// in tests when TDESK_SINGLE_INSTANCE=1 (second launch with --launcher).
const LAUNCHER_ARG = argv.includes('--launcher');
const SINGLE_INSTANCE = !TEST || process.env.TDESK_SINGLE_INSTANCE === '1';
if (process.env.TDESK_USER_DATA) app.setPath('userData', process.env.TDESK_USER_DATA);
if (process.env.TDESK_PASSWORD_STORE) app.commandLine.appendSwitch('password-store', process.env.TDESK_PASSWORD_STORE);
// GNOME on Wayland refuses focus to a window opened from the tray menu (no xdg-activation token for a click
// made in the shell): Mutter stacks it *below* the focused window, so "Afficher toute l'activité…" or
// "Préférences" seemed to do nothing. Under XWayland the window manager raises it (ADR 019). Opt out with
// --ozone-platform=wayland or TDESK_OZONE=wayland. The platform must be given on the command line:
// app.commandLine.appendSwitch() comes too late for the browser process (it stays on Wayland while its GPU
// process switches to X11: no window at all, seen in the VM), so the app starts itself again with the flag.
const RELAUNCH_X11 = process.platform === 'linux' && !!process.env.DISPLAY && (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY)
  && !argv.some(a => a.startsWith('--ozone-platform')) && process.env.TDESK_OZONE !== 'wayland' && !TEST;
// Fast path of `--launcher` while the app runs: hand over to it at once (no X11 relaunch, no initialisation).
if (LAUNCHER_ARG && SINGLE_INSTANCE) {
  if (!app.requestSingleInstanceLock()) app.exit(0);
  else app.releaseSingleInstanceLock();
}
if (RELAUNCH_X11) {
  // AppImage: start the image again (its mount point goes away with this process).
  app.relaunch({ execPath: process.env.APPIMAGE || process.execPath, args: [...argv, '--ozone-platform=x11'] });
  app.exit(0);
}
app.setName('Twake Desktop NG');
registerOfficeSchemes(); // privileged oo:// scheme of the embedded office editor (before 'ready')

const USER_DATA = app.getPath('userData');
fs.mkdirSync(USER_DATA, { recursive: true, mode: 0o700 });
fs.chmodSync(USER_DATA, 0o700);
const LOG_DIR = path.join(USER_DATA, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG = path.join(LOG_DIR, 'app.jsonl');
function log(event: string, data: Record<string, unknown> = {}) {
  fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), component: 'ui', event, ...data }) + '\n');
}

const config = new ConfigStore(USER_DATA);
// The sync service binary: it also stores the OAuth account in the OS secret store
// (`twake-sync account save`), where the service reads it (one schema, core/README.md).
const SYNC_BIN = findSyncBinary(flag('sync-bin') ?? process.env.TDESK_SYNC_BIN, process.resourcesPath);
const secrets = new AccountStore(SYNC_BIN ? binaryRunner(SYNC_BIN) : async () => ({ code: 127, stdout: '', stderr: 'twake-sync introuvable (paquet incomplet ?)' }));
// The app installs and starts the real service, unless another service was chosen explicitly
// (mock, or a socket started by a test).
const MANAGED = !flag('service') && !process.env.TDESK_SERVICE && (process.platform === 'linux' || process.platform === 'win32') && !!SYNC_BIN;
/** The service's own view of itself (Windows: pid, exe, root), null when it does not answer. */
const probeService = async () => {
  if (!client.connected) return null;
  const s = await Promise.race([client.call('status'), new Promise<null>(r => setTimeout(() => r(null), 3000))]);
  return s as { pid?: number; exe?: string; root?: string } | null;
};
const serviceManager: ManagedService | undefined = !SYNC_BIN ? undefined
  : process.platform === 'win32' ? new WindowsServiceManager({ bin: SYNC_BIN, userData: USER_DATA, log, probe: probeService })
  : new ServiceManager({
    bin: SYNC_BIN, userData: USER_DATA, log,
    mode: (process.env.TDESK_SERVICE_MODE as ServiceMode | undefined) || undefined,
  });
if (TEST && process.env.TDESK_TEST_ACCOUNT && !config.get().account) config.set({ account: JSON.parse(process.env.TDESK_TEST_ACCOUNT) });

/** The stored account with its tokens (OS secret store; tests without a secret store: the e2e token file). */
async function loadAccountSecrets() {
  let sec = await secrets.load().catch(() => null);
  if (!sec && TEST && process.env.TDESK_TEST_TOKEN_FILE) {
    try { sec = JSON.parse(fs.readFileSync(process.env.TDESK_TEST_TOKEN_FILE, 'utf8')); } catch { /* none */ }
  }
  return sec;
}
// Automatic sign-in of the Twake applications (ADR 025): single-use session codes minted with the device token.
const autoLogin = new AutoLogin({ instance: () => config.get().account?.url ?? null, loadToken: loadAccountSecrets, log });
autoLogin.onChange(() => broadcastState());
// ---------------------------------------------------------------- office editor (lot 7, src/office)
let office: OfficeManager | undefined;
let appWindows: AppWindows | undefined;
function officeAccount() {
  if (TEST && process.env.TDESK_TEST_TOKEN_FILE) {
    try { const t = JSON.parse(fs.readFileSync(process.env.TDESK_TEST_TOKEN_FILE, 'utf8')); return { instance: t.instance, accessToken: t.access_token }; } catch { return null; }
  }
  return officeAccountCache;
}
/** The office module reads the account synchronously: keep an in-memory copy of the stored account,
 *  refreshed from the OS secret store (where twake-sync also writes refreshed tokens). */
let officeAccountCache: { instance: string; accessToken: string } | null = null;
async function refreshOfficeAccount() {
  try {
    const acc = config.get().account, sec = await secrets?.load();
    officeAccountCache = acc && sec ? { instance: acc.url, accessToken: sec.access_token } : null;
  } catch (e) { log('office-account-refresh-failed', { error: String(e) }); }
}
setInterval(() => { void refreshOfficeAccount(); }, 60_000).unref();
function openOffice(file: string) {
  office?.open({ path: path.resolve(file) }).catch(e => { log('office-open-failed', { file, error: String(e) }); dialog.showErrorBox('Twake Desktop NG', `Impossible d'ouvrir « ${path.basename(file)} » : ${(e as Error).message}`); });
}

// ---------------------------------------------------------------- service
let mock: MockService | undefined;
let mockServer: { close: () => Promise<void> } | undefined;
const MOCK_SOCKET = path.join(USER_DATA, 'run', 'mock-service.sock');
const socketPath = SERVICE.startsWith('mock') ? MOCK_SOCKET : SERVICE.replace(/^socket:/, '');
const client = new ServiceClient(new SocketTransport(socketPath));
// The office editor asks the service for the server id of a file (item.info), locks it while it is edited locally
// (edit.begin/end) and keeps recently edited documents fresh in the cache (ADR 016). TDESK_ITEM_INFO_RPC=0: extended
// attributes only (tests of the fallback).
if (process.env.TDESK_ITEM_INFO_RPC !== '0') {
  setSyncService({ call: (method, params) => client.call(method as MethodName, params as never) as Promise<unknown> });
}

async function startMock() {
  if (!SERVICE.startsWith('mock')) return;
  const scenario = (SERVICE.split(':')[1] || 'up_to_date') as ScenarioName;
  mock ??= new MockService({ scenario, animate: process.env.TDESK_MOCK_ANIMATE === '1' });
  mockServer = await serveMock(MOCK_SOCKET, mock);
  log('mock-service', { socket: MOCK_SOCKET, scenario });
}

const hub = {
  status: null as SyncStatus | null,
  connected: false,
  conflicts: [] as Conflict[],
  activity: [] as ActivityEntry[],
};

async function refreshFromService() {
  try {
    const [status, activity, conflicts] = await Promise.all([client.call('status'), client.call('activity', { limit: 50 }), client.call('conflicts.list')]);
    hub.status = status; hub.activity = activity; hub.conflicts = conflicts;
    appWindows?.setServiceOffline(!!status.offline);
    broadcastState();
  } catch (e) { log('service-refresh-failed', { error: String(e) }); }
}

client.on('connection', connected => {
  hub.connected = connected;
  log('service-connection', { connected, transport: client.transport.describe() });
  if (connected) void refreshFromService(); else broadcastState();
});

let lastConflictCount = -1;
client.on('event', (ev: ServiceEvent) => {
  if (ev.type === 'status') {
    const prev = hub.status;
    hub.status = ev.status;
    appWindows?.setServiceOffline(!!ev.status.offline);
    if (!prev || prev.conflicts !== ev.status.conflicts) void client.call('conflicts.list').then(c => { hub.conflicts = c; broadcastState(); }).catch(() => {});
  } else if (ev.type === 'activity') {
    hub.activity = [ev.entry, ...hub.activity.filter(a => a.id !== ev.entry.id)].slice(0, 50);
    if (ev.entry.kind === 'conflict') notifyConflict(ev.entry);
    else if (ev.entry.kind === 'moved_to_drive') notifyDriveMove(ev.entry);
  } else if (ev.type === 'conflicts') {
    hub.conflicts = ev.conflicts;
  }
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.event, ev);
  broadcastState();
});

function notifyConflict(entry: ActivityEntry) {
  if (!Notification.isSupported()) return;
  const name = (entry.data.path ?? '').split('/').pop();
  const n = new Notification({
    title: `Conflit sur « ${name} »`,
    body: `${entry.data.by ? `${entry.data.by} l'a modifié en même temps que vous.` : 'Modifié à deux endroits.'} Vos deux versions sont conservées.`,
    icon: nativeImage.createFromBuffer(iconPng(64, 'conflict')),
  });
  n.on('click', () => openView('conflict'));
  n.show();
  log('notification', { kind: 'conflict', path: entry.data.path });
}

/** Move into a shared drive of another instance (C.2): who gets access, history left behind. */
function notifyDriveMove(entry: ActivityEntry) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ ...driveMoveNotice(entry), icon: nativeImage.createFromBuffer(iconPng(64, 'ok')) });
  n.on('click', () => openView('activity'));
  n.show();
  log('notification', { kind: 'moved_to_drive', path: entry.data.path, drive: entry.data.drive });
}

async function restartService() {
  if (mock) {
    await mockServer?.close().catch(() => {});
    await startMock();
  } else if (MANAGED && serviceManager) {
    await serviceManager.restart(config.get().mountPoint).catch(e => log('service-error', { error: String(e) }));
  } else if (process.platform === 'linux') {
    execFile('systemctl', ['--user', 'start', 'twake-sync.service'], () => {});
  }
  log('restart-service');
}

/** Installs / starts the real service for the configured mount point (after the wizard's
 *  authorization, at app start when an account exists). */
let installedMountPoint: string | undefined;
async function ensureService(): Promise<{ ok: boolean; mode?: string; error?: string }> {
  if (!MANAGED || !serviceManager || !config.get().account) return { ok: true };
  const mp = config.get().mountPoint;
  try {
    const r = await serviceManager.install(mp);
    installedMountPoint = mp;
    log('service-ready', { mode: r.mode, detail: r.detail, mountPoint: mp });
    return { ok: true, mode: r.mode };
  } catch (e) {
    log('service-error', { error: String(e) });
    return { ok: false, error: (e as Error).message };
  }
}

async function waitConnected(ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (!client.connected && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 200));
  return client.connected;
}

// ---------------------------------------------------------------- state broadcast
function uiState(args: Record<string, string> = {}): UiState {
  return {
    status: hub.status, connected: hub.connected, conflicts: hub.conflicts, config: config.get(), platform: process.platform,
    trayMode: TRAY_MODE, appVersion: app.getVersion(), serviceDescription: client.transport.describe(),
    keyringBackend: secrets.backend(), hostname: os.hostname(), args, autoLogin: autoLogin.state(),
  };
}

let stateTimer: NodeJS.Timeout | undefined;
function broadcastState() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    const s = uiState();
    const partial: Partial<UiState> = { status: s.status, connected: s.connected, conflicts: s.conflicts, config: s.config, keyringBackend: s.keyringBackend, autoLogin: s.autoLogin };
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.state, partial);
    updateTray();
  }, 50);
}

// ---------------------------------------------------------------- windows
const windows = new Map<ViewName, BrowserWindow>();
const windowArgs = new Map<number, Record<string, string>>();
const SIZES: Record<ViewName, { width: number; height: number; title: string }> = {
  main: { width: 560, height: 720, title: 'Twake Desktop NG' },
  wizard: { width: 800, height: 580, title: 'Bienvenue dans Twake Desktop NG' },
  panel: { width: 380, height: 600, title: 'Twake Desktop NG' },
  activity: { width: 440, height: 620, title: 'Activité — Twake Desktop NG' },
  preferences: { width: 900, height: 660, title: 'Préférences — Twake Desktop NG' },
  conflict: { width: 800, height: 700, title: 'Résoudre un conflit — Twake Desktop NG' },
  launcher: { width: 840, height: 600, title: 'Lanceur — Twake Desktop NG' },
};

function rendererUrl(view: ViewName): { url?: string; file?: string; query: Record<string, string> } {
  const query = { view };
  if (process.env.VITE_DEV_SERVER_URL) return { url: `${process.env.VITE_DEV_SERVER_URL}?view=${view}`, query };
  return { file: path.join(__dirname, '..', 'renderer', 'index.html'), query };
}

function openView(view: ViewName, args: Record<string, string> = {}): BrowserWindow {
  if (view === 'launcher' && launcher) { launcher.show('open'); return launcher.win!; }
  const existing = windows.get(view);
  if (existing && !existing.isDestroyed()) {
    windowArgs.set(existing.webContents.id, args);
    existing.webContents.send(IPC.state, { args });
    if (view === 'panel') positionPanel(existing);
    present(existing);
    return existing;
  }
  const size = SIZES[view];
  const panel = view === 'panel';
  const w = new BrowserWindow({
    width: size.width, height: size.height, title: size.title, show: false,
    resizable: !panel && view !== 'wizard', frame: !panel, skipTaskbar: panel, alwaysOnTop: panel,
    icon: nativeImage.createFromBuffer(iconPng(64)), autoHideMenuBar: true, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  w.setMenu(null);
  windows.set(view, w);
  windowArgs.set(w.webContents.id, args);
  const target = rendererUrl(view);
  if (target.url) void w.loadURL(target.url); else void w.loadFile(target.file!, { query: target.query });
  w.once('ready-to-show', () => { if (panel) positionPanel(w); w.show(); if (!panel) present(w); });
  if (panel && !TEST) w.on('blur', () => w.hide());
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) void openUrl(url); return { action: 'deny' }; });
  w.on('closed', () => { windows.delete(view); if (view === 'wizard') closeAuthView(); });
  log('window-open', { view, args });
  return w;
}

/** Brings a window to the front, even when another application has the focus (tray menu click, second
 *  launch from the app grid). On Linux (X11/XWayland) a short "always on top" makes the window manager
 *  raise it where a plain focus request may be refused. */
function present(w: BrowserWindow) {
  if (w.isMinimized()) w.restore();
  w.show(); w.focus();
  if (process.platform === 'linux' && !TEST) {
    w.setAlwaysOnTop(true); w.moveTop();
    setTimeout(() => { if (!w.isDestroyed()) { w.setAlwaysOnTop(false); w.focus(); } }, 400);
  }
}

/** Main window ("Synchronisation et activité": sync state, activity, preferences); the wizard while not connected. */
function openMain(): BrowserWindow {
  return openView(config.get().account ? 'main' : 'wizard');
}

/** « Accueil » of Twake Desktop NG (P37): the Home application of the space in its window, opened signed in (session
 *  codes, ADR 025), read-only offline from its kept copies. "Ouvrir Twake" in the tray menu, activation of the app
 *  (start by the user, second launch without arguments, dock click on macOS). The wizard while not connected. */
function openHome(): void {
  if (!config.get().account || !appWindows) { openView(config.get().account ? 'main' : 'wizard'); return; }
  log('open-home');
  openApp('home');
}

function positionPanel(w: BrowserWindow) {
  const b = tray?.getBounds();
  const [pw, ph] = w.getSize();
  const display = b && b.width ? screen.getDisplayNearestPoint({ x: b.x, y: b.y }) : screen.getPrimaryDisplay();
  const wa = display.workArea;
  let x: number, y: number;
  if (b && b.width) {
    x = Math.round(b.x + b.width / 2 - pw / 2);
    // Taskbar at the bottom (Windows): above the icon; menu bar at the top (macOS): below it.
    y = b.y > wa.y + wa.height / 2 ? b.y - ph - 4 : b.y + b.height + 4;
  } else {
    // Linux (no tray geometry over StatusNotifierItem): top-right corner of the work area.
    x = wa.x + wa.width - pw - 8; y = wa.y + 8;
  }
  x = Math.min(Math.max(x, wa.x + 4), wa.x + wa.width - pw - 4);
  y = Math.min(Math.max(y, wa.y + 4), wa.y + wa.height - ph - 4);
  w.setPosition(x, y);
}

// ---------------------------------------------------------------- tray
let tray: Tray | undefined;
let lastMenu: TrayItem[] = [];

function trayInput() {
  return { status: hub.status, connected: hub.connected, activity: hub.activity, onboarding: !config.get().account };
}

function toElectronMenu(items: TrayItem[]): MenuItemConstructorOptions[] {
  return items.map(i => i.separator ? { type: 'separator' as const } : {
    label: i.label, enabled: i.enabled ?? true,
    submenu: i.submenu ? toElectronMenu(i.submenu) : undefined,
    click: i.action ? () => void trayAction(i.action!) : undefined,
  });
}

function updateTray() {
  if (!tray) return;
  const input = trayInput();
  const kind = input.onboarding ? 'ok' : statusView(hub.status, hub.connected, hub.conflicts).kind;
  tray.setImage(nativeImage.createFromBuffer(iconPng(process.platform === 'darwin' ? 18 : 22, kind)));
  tray.setToolTip(tooltip(input));
  lastMenu = TRAY_MODE === 'menu' ? buildLinuxMenu(input) : buildPanelContextMenu(input);
  const menu = Menu.buildFromTemplate(toElectronMenu(lastMenu));
  if (TRAY_MODE === 'menu') tray.setContextMenu(menu);
  else if (process.platform === 'linux') tray.setContextMenu(menu); // SNI needs a menu to show the icon
  else trayContextMenu = menu;
}
let trayContextMenu: Menu | undefined;

function createTray() {
  tray = new Tray(nativeImage.createFromBuffer(iconPng(22)));
  if (TRAY_MODE === 'panel') {
    tray.on('click', () => togglePanel());
    tray.on('right-click', () => { if (trayContextMenu) tray!.popUpContextMenu(trayContextMenu); });
  }
  updateTray();
  log('tray-created', { mode: TRAY_MODE });
}

function togglePanel() {
  const w = windows.get('panel');
  if (w && !w.isDestroyed() && w.isVisible()) { w.hide(); return; }
  openView('panel');
}

async function trayAction(a: TrayAction) {
  log('tray-action', { action: a });
  switch (a) {
    case 'home': return openHome();
    case 'main': return openMain();
    case 'search': return launcher?.show('tray');
    case 'open-drive': return uiAction({ type: 'open-drive' });
    case 'apps': return uiAction({ type: 'apps' });
    case 'activity': return openView('activity');
    case 'conflicts': return openView('conflict');
    case 'pause': return client.call('pause').catch(e => log('rpc-error', { method: 'pause', error: String(e) }));
    case 'resume': return client.call('resume').catch(e => log('rpc-error', { method: 'resume', error: String(e) }));
    case 'prefs': return openView('preferences');
    case 'panel': return openView('panel');
    case 'wizard': return openView('wizard');
    case 'restart-service': return restartService();
    case 'quit': return app.quit();
  }
}

// ---------------------------------------------------------------- actions
function appUrl(slug: string): string | undefined {
  const acc = config.get().account;
  if (!acc) return undefined;
  const u = new URL(acc.url);
  const [first, ...rest] = u.hostname.split('.');
  return `${u.protocol}//${first}-${slug}.${rest.join('.')}${u.port ? `:${u.port}` : ''}/`;
}

async function uiAction(a: UiAction, sender?: Electron.WebContents): Promise<unknown> {
  log('ui-action', { type: a.type });
  switch (a.type) {
    case 'open-drive': {
      const mp = config.get().mountPoint;
      if (fs.existsSync(mp)) return openFolder(mp);
      const url = appUrl('drive');
      return url ? openUrl(url) : undefined;
    }
    // The home application rather than the space's root address: the session code is read by the applications.
    case 'apps': case 'open-twake': { const url = appUrl('home'); return url ? openUrl(url) : undefined; }
    case 'open-prefs': return void openView('preferences', a.tab ? { tab: a.tab } : {});
    case 'open-conflicts': return void openView('conflict', a.id !== undefined ? { id: String(a.id) } : {});
    case 'open-activity': return void openView('activity');
    case 'open-main': return void openMain();
    // « Accueil » of the Windows/macOS panel (P54): same as « Ouvrir Twake » of the tray menu.
    case 'open-home': return void openHome();
    // Twake applications in their own windows (lot 8, src/apps).
    case 'open-app': return void openApp(a.slug);
    case 'open-launcher': return void launcher?.show(a.source ?? 'main');
    case 'reauthorize': return void openView('wizard', { mode: 'reauth' });
    case 'close': return BrowserWindow.fromWebContents(sender!)?.close();
    case 'restart-service': return restartService();
    case 'open-logs': return openFolder(LOG_DIR);
    case 'diagnostic': {
      const file = path.join(LOG_DIR, `diagnostic-${Date.now()}.json`);
      const s = uiState();
      fs.writeFileSync(file, JSON.stringify({ app: s.appVersion, electron: process.versions.electron, platform: process.platform, release: os.release(),
        service: s.serviceDescription, connected: s.connected, status: s.status, keyring: s.keyringBackend, config: { ...s.config, account: s.config.account ? { url: s.config.account.url } : null } }, null, 2), { mode: 0o600 });
      shell.showItemInFolder(file);
      return file;
    }
    case 'open-path': {
      const p = path.join(config.get().mountPoint, a.path);
      if (OFFICE_EXT.test(p) && office) return openOffice(p);
      return fs.existsSync(p) ? shell.openPath(p) : undefined;
    }
    case 'open-url': return /^https:\/\//.test(a.url) ? openUrl(a.url) : undefined;
    case 'logout': return logout();
    case 'quit': return app.quit();
  }
}

/** Folder in the file manager / URL in the browser, brought to the front (system.ts, launchRaised). */
async function openFolder(p: string) {
  const raised = !TEST && await launchRaised(p, 'folder');
  log('open-folder', { via: raised ? 'gtk-launch' : 'shell' });
  return raised ? '' : shell.openPath(p);
}
async function openUrl(u: string) {
  // A Twake application of the space opens already signed in (ADR 025): fresh single-use session code, only in the
  // address given to the browser (never logged; the host only is).
  const signed = isTwakeAppUrl(u) ? await autoLogin.signedUrl(u) : null;
  const target = signed ?? u;
  if (TEST && signed) {
    // Tests: the browser is simulated (the e2e opens the address itself, as a browser would).
    testExternal.push(target);
    log('open-url', { host: new URL(u).host, via: 'test', signed: true });
    return undefined;
  }
  const raised = !TEST && await launchRaised(target, 'url');
  log('open-url', { host: new URL(u).host, via: raised ? 'gtk-launch' : 'shell', signed: !!signed });
  return raised ? undefined : shell.openExternal(target);
}
/** Addresses given to the simulated browser (tests only, in memory). */
const testExternal: string[] = [];
/** An application of the connected space (`https://alice-drive.twake.app/…`), not the space's own pages. */
function isTwakeAppUrl(u: string): boolean {
  const acc = config.get().account;
  if (!acc) return false;
  return !!slugOfUrl(spaceHosts(acc.url), u);
}

/** Opens a Twake application in its window. An install made before ADR 025 (token without the full scope) is
 *  offered, once, the authorization that lets the applications open without signing in again. */
function openApp(slug: string, url?: string) {
  appWindows?.open(slug, url);
  if (autoLogin.state() !== 'needs-reauth' || config.get().autoLoginOffered) return;
  config.set({ autoLoginOffered: true });
  log('autologin-offered');
  if (TEST) return; // no modal dialog in the tests (Preferences › Compte is checked instead)
  void dialog.showMessageBox({
    type: 'question', title: 'Twake Desktop NG', buttons: ['Autoriser…', 'Plus tard'], defaultId: 0, cancelId: 1,
    message: 'Ouvrir vos applications Twake sans vous reconnecter ?',
    detail: 'Autorisez une fois de plus Twake Desktop NG sur votre espace Twake (un code à 6 chiffres vous sera envoyé par e-mail) : '
      + 'vos applications s\'ouvriront ensuite déjà connectées, ici et dans le navigateur. La synchronisation continue pendant ce temps. '
      + 'Vous pourrez aussi le faire plus tard dans Préférences › Compte.',
  }).then(r => { if (r.response === 0) openView('wizard', { mode: 'reauth' }); });
}

async function logout() {
  const acc = config.get().account;
  // The service stops first: it must not refresh the token being revoked.
  if (MANAGED && serviceManager) await serviceManager.uninstall().catch(e => log('service-error', { error: String(e) }));
  const sec = await secrets.load().catch(e => { log('secrets-error', { error: String(e) }); return null; });
  if (acc && sec) {
    try { await revokeClient(acc.url, sec.client_id, sec.registration_access_token); log('oauth-revoked', { url: acc.url }); }
    catch (e) { log('oauth-revoke-failed', { error: String(e) }); }
  }
  await secrets.clear().catch(e => log('secrets-error', { error: String(e) }));
  // Web session of the application windows (kept since the wizard, ADR 018): ended on the server with the application
  // token of a Twake page (P47), then the partition is emptied.
  const webSession = await appWindows?.signOut().catch(e => { log('apps-signout-error', { error: String(e) }); return 'error'; });
  appsCache = undefined;
  fs.rmSync(APPS_LIST_FILE, { force: true });
  config.set({ account: null });
  for (const [v, w] of windows) if (v !== 'wizard') w.close();
  updateTray();
  openView('wizard');
  return { webSession };
}

// ---------------------------------------------------------------- OAuth (wizard step 2)
let authView: WebContentsView | undefined;
let authFlow: { url: string; client: OAuthClient; state: string; verifier: string; sender: Electron.WebContents; reauth: boolean } | undefined;

function sendWizard(ev: WizardEvent) {
  const w = windows.get('wizard');
  if (w && !w.isDestroyed()) w.webContents.send(IPC.wizEvent, ev);
}

function closeAuthView() {
  const w = windows.get('wizard');
  if (authView) {
    if (w && !w.isDestroyed()) w.contentView.removeChildView(authView);
    authView.webContents.close();
    authView = undefined;
  }
  authFlow = undefined;
}

async function startAuth(url: string, bounds: Bounds, sender: Electron.WebContents, reauth = false) {
  closeAuthView();
  let oauthClient: OAuthClient;
  if (reauth) {
    // Re-authorization of this device with the full scope (ADR 025): same OAuth client (same entry in the account's
    // connected devices), new tokens. The current ones keep working meanwhile: the sync is never interrupted.
    const sec = await secrets.load();
    if (!sec || sec.instance !== url) throw new Error('Compte introuvable dans le coffre de secrets du système.');
    oauthClient = { client_id: sec.client_id, client_secret: sec.client_secret, registration_access_token: sec.registration_access_token, client_name: config.get().account?.deviceName ?? deviceName(os.hostname()) };
  } else {
    oauthClient = await registerClient(url, deviceName(os.hostname()), app.getVersion());
    log('oauth-registered', { url, client_id: oauthClient.client_id });
  }
  const pkce = makePkce();
  const state = crypto.randomBytes(16).toString('hex');
  authFlow = { url, client: oauthClient, state, verifier: pkce.verifier, sender, reauth };
  // The login page runs in the persistent partition of the Twake application windows (ADR 018, S1): the Twake web
  // session cookie ("remember me") opens the applications without a second login. The OAuth token of the device
  // obtained here never reaches those pages (OS secret store, ADR 015).
  const ses = session.fromPartition(APPS_PARTITION);
  ses.webRequest.onBeforeRequest({ urls: [`${new URL(REDIRECT_URI).origin}/*`] }, (details, cb) => {
    cb({ cancel: true });
    if (!authFlow) return;
    const res = parseCallback(details.url, authFlow.state);
    if (res) void finishAuth(res);
  });
  authView = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true } });
  const w = windows.get('wizard')!;
  w.contentView.addChildView(authView);
  authView.setBounds(bounds);
  authView.webContents.on('did-navigate', (_e, u) => sendWizard({ type: 'auth-url', url: u }));
  // Which page of the space is shown: the wizard explains the e-mail code step (ADR 025).
  authView.webContents.on('did-finish-load', () => void authStage());
  const target = authorizeUrl(url, oauthClient.client_id, state, pkce.challenge);
  sendWizard({ type: 'auth-url', url: target });
  await authView.webContents.loadURL(target);
}

/** Page shown by the embedded view: login, e-mail code of the full-scope confirmation (cozy-stack's
 *  `confirm_flagship` page), consent. Read in an isolated world (nothing is exposed to the page). */
async function authStage() {
  const wc = authView?.webContents;
  if (!wc || wc.isDestroyed()) return;
  const stage = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `document.getElementById('confirm-flagship-form') ? 'email-code'
    : document.getElementById('login-form') || document.getElementById('password') ? 'login'
    : document.querySelector('form[action*="/auth/authorize"]') ? 'consent' : 'other'` }]).catch(() => 'other') as WizardStage;
  log('oauth-stage', { stage });
  sendWizard({ type: 'auth-stage', stage });
}

async function finishAuth(res: { code: string } | { error: string }) {
  const flow = authFlow!;
  closeAuthView();
  if ('error' in res) { sendWizard({ type: 'auth-error', message: res.error }); log('oauth-error', { error: res.error }); return; }
  if (flow.reauth) return finishReauth(flow, res.code);
  try {
    const tokens = await exchangeCode(flow.url, flow.client, res.code, flow.verifier);
    await secrets.save({
      instance: flow.url,
      client_id: flow.client.client_id, client_secret: flow.client.client_secret,
      registration_access_token: flow.client.registration_access_token,
      access_token: tokens.access_token, refresh_token: tokens.refresh_token, scope: tokens.scope,
    });
    const check = await checkAddress(flow.url);
    const account = { url: flow.url, name: check.name, clientId: flow.client.client_id, deviceName: flow.client.client_name };
    config.set({ account });
    log('oauth-done', { url: flow.url, client_id: flow.client.client_id, scope: tokens.scope, keyring: secrets.backend() });
    await autoLogin.refresh();
    sendWizard({ type: 'auth-done', account });
    // The web session of the wizard's login page opens Drive and Home: prefetched for offline use right away (P56).
    if (!TEST) setTimeout(() => void appWindows?.prefetchApps('login'), 5000).unref();
    updateTray();
  } catch (e) {
    log('oauth-error', { error: String(e) });
    sendWizard({ type: 'auth-error', message: (e as Error).message });
  }
}

/** End of a re-authorization (ADR 025): the new tokens replace the old ones in the secret store, same client. The sync
 *  service takes them at its next refused request (it reads the store before refreshing, ADR 015). On any error the
 *  old tokens stay: nothing changes for the sync. */
async function finishReauth(flow: NonNullable<typeof authFlow>, code: string) {
  try {
    const tokens = await exchangeCode(flow.url, flow.client, code, flow.verifier);
    const old = await secrets.load();
    if (!old || old.client_id !== flow.client.client_id) throw new Error('Le compte enregistré a changé pendant l\'autorisation.');
    await secrets.save({ ...old, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? old.refresh_token, scope: tokens.scope });
    log('oauth-reauthorized', { url: flow.url, client_id: flow.client.client_id, scope: tokens.scope });
    await autoLogin.refresh();
    sendWizard({ type: 'auth-done', account: config.get().account! });
  } catch (e) {
    log('oauth-error', { error: String(e), reauth: true });
    sendWizard({ type: 'auth-error', message: (e as Error).message });
  }
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle(IPC.rpc, async (_e, method: MethodName, params: unknown): Promise<RpcReply<unknown>> => {
    if (!METHODS.includes(method)) return { ok: false, error: { code: -32601, message: `method not allowed: ${method}` } };
    try { return { ok: true, result: await client.call(method, params as never) }; }
    catch (e) { return { ok: false, error: { code: e instanceof RpcError ? e.code : undefined, message: (e as Error).message } }; }
  });
  ipcMain.handle(IPC.getState, e => uiState(windowArgs.get(e.sender.id)));
  ipcMain.handle(IPC.setConfig, (_e, patch: Partial<UiConfig>) => {
    const c = config.set(patch);
    if ('launchAtLogin' in patch) applyLaunchAtLogin(c.launchAtLogin);
    broadcastState();
    return c;
  });
  ipcMain.handle(IPC.action, (e, a: UiAction) => uiAction(a, e.sender));
  ipcMain.handle(IPC.disk, () => diskInfo(config.get().mountPoint));
  ipcMain.handle(IPC.net, () => netCheck(config.get().account?.url));
  ipcMain.handle(IPC.apps, () => listApps());
  ipcMain.handle(IPC.wizCheck, (_e, addr: string) => checkAddress(addr));
  ipcMain.handle(IPC.wizStartAuth, async (e, url: string, bounds: Bounds, reauth?: boolean) => {
    try { await startAuth(url, bounds, e.sender, !!reauth); }
    catch (err) { log('oauth-error', { error: String(err) }); sendWizard({ type: 'auth-error', message: (err as Error).message }); }
  });
  ipcMain.handle(IPC.wizBounds, (_e, b: Bounds) => authView?.setBounds(b));
  ipcMain.handle(IPC.wizCancel, () => closeAuthView());
  ipcMain.handle(IPC.wizChecks, () => systemChecks());
  ipcMain.handle(IPC.wizFolder, async (e, current: string) => {
    const w = BrowserWindow.fromWebContents(e.sender)!;
    const r = await dialog.showOpenDialog(w, { defaultPath: current, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  // Step 3 -> 4: the service starts on the chosen mount point (step 4 lists its tree).
  ipcMain.handle(IPC.wizStartService, async (_e, mountPoint: string) => {
    config.set({ mountPoint });
    return ensureService();
  });
  ipcMain.handle(IPC.wizFinish, async (_e, c: { mountPoint: string; offlineMode: UiConfig['offlineMode']; pinned: string[]; launchAtLogin: boolean }) => {
    config.set({ mountPoint: c.mountPoint, offlineMode: c.offlineMode, launchAtLogin: c.launchAtLogin });
    applyLaunchAtLogin(c.launchAtLogin);
    if (MANAGED && installedMountPoint !== c.mountPoint) await ensureService();
    // The first start does the initial sync of the tree before opening its socket.
    if (MANAGED && !(await waitConnected(180000))) log('service-not-connected');
    // "Tout garder hors ligne" = pin the Drive root; otherwise pin the chosen folders.
    const targets = c.offlineMode === 'keep_all' ? ['/'] : c.pinned;
    for (const p of targets) await client.call('pin', { path: p }).catch(e => log('rpc-error', { method: 'pin', path: p, error: String(e) }));
    log('wizard-finished', { offlineMode: c.offlineMode, pinned: targets });
    void offerGnomeShortcut('wizard'); // GNOME under Wayland: the launcher's shortcut (P42)
    updateTray();
  });
}

function applyLaunchAtLogin(enabled: boolean) {
  if (TEST) return; // never touch the session of the machine running the tests
  try { setLaunchAtLogin(enabled, launchCommand(), o => app.setLoginItemSettings(o)); } catch (e) { log('autostart-failed', { error: String(e) }); }
}

/** Command line that starts this app: the AppImage file, the packaged executable, or (development) Electron
 *  with the app directory. */
function launchCommand(): string[] {
  if (process.env.APPIMAGE) return [process.env.APPIMAGE];
  return app.isPackaged ? [process.execPath] : [process.execPath, '--no-sandbox', app.getAppPath()];
}

// ---------------------------------------------------------------- Twake apps (launcher of the main window)
let appsCache: { at: number; url: string; list: TwakeApp[] } | undefined;
/** Last list of applications, kept for the launcher and the window titles while offline. */
const APPS_LIST_FILE = path.join(USER_DATA, 'apps.json');
try { const c = JSON.parse(fs.readFileSync(APPS_LIST_FILE, 'utf8')); if (c && Array.isArray(c.list)) appsCache = { ...c, at: 0 }; } catch { /* none yet */ }
/** French names for the applications whose manifest name is English. */
const APP_NAMES_FR: Record<string, string> = { home: 'Accueil', settings: 'Paramètres', store: 'Store', contacts: 'Contacts', photos: 'Photos', passwords: 'Mots de passe', banks: 'Banques', notes: 'Notes' };
function appName(slug: string): string {
  if (slug === 'drive') return 'Twake Drive';
  return appsCache?.list.find(a => a.slug === slug)?.name ?? APP_NAMES_FR[slug] ?? slug.charAt(0).toUpperCase() + slug.slice(1);
}
/** A request to the space with the device's OAuth token (scope of the wizard), for the main process only (the Drive
 *  window's prefetch: `/apps/drive`, its package). An expired token is read again once from the secret store (the
 *  sync service refreshes it). */
async function deviceFetch(p: string, init: RequestInit = {}): Promise<Response> {
  const acc = config.get().account;
  if (!acc) throw new Error('no account');
  let sec = await secrets.load().catch(() => null);
  if (!sec && TEST && process.env.TDESK_TEST_TOKEN_FILE) sec = JSON.parse(fs.readFileSync(process.env.TDESK_TEST_TOKEN_FILE, 'utf8'));
  if (!sec) throw new Error('account not found in the secret store');
  const go = (token: string) => fetch(`${acc.url}${p}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}`, Accept: 'application/vnd.api+json' }, signal: init.signal ?? AbortSignal.timeout(30_000) });
  let r = await go(sec.access_token);
  if (r.status === 401) { await new Promise(res => setTimeout(res, 1500)); sec = (await secrets.load().catch(() => null)) ?? sec; r = await go(sec.access_token); }
  return r;
}

/** The platform's search (ADR 028 F6, launcher online): `POST /files/search`, files found by their text; null when
 *  it cannot answer (offline, search not configured on the platform: 503, older platform: 404, no right: 403). Short
 *  timeout: the local results are already shown, these only add to them. */
async function remoteSearch(q: string): Promise<SearchHit[] | null> {
  // Tests: the platform's answer read from a file (the test stack has no server-side search).
  if (TEST && process.env.TDESK_TEST_REMOTE_SEARCH) return hitsOfServerSearch(JSON.parse(fs.readFileSync(process.env.TDESK_TEST_REMOTE_SEARCH, 'utf8')));
  if (hub.status?.offline) return null;
  try {
    const r = await deviceFetch('/files/search?page%5Blimit%5D=20', { method: 'POST', body: JSON.stringify({ q }), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) { log('launcher-remote-search', { status: r.status }); return null; }
    const hits = hitsOfServerSearch(await r.json());
    log('launcher-remote-search', { status: r.status, count: hits.length, content: hits.filter(h => h.match === 'content').length });
    return hits;
  } catch (e) { log('launcher-remote-search', { error: String((e as Error).message ?? e).slice(0, 120) }); return null; }
}

/** Installed web apps of the space (GET /apps/, scope io.cozy.apps:GET), icons inlined as data URLs. All of them
 *  (Ben, 2026-12-15), except "onboarding" (technical: first-run flow of the space) and apps being installed. */
async function listApps(): Promise<AppsList> {
  const acc = config.get().account;
  if (!acc) return { apps: [] };
  if (appsCache && appsCache.url === acc.url && Date.now() - appsCache.at < 10 * 60_000) return { apps: appsCache.list };
  const kept = appsCache && appsCache.url === acc.url ? appsCache.list : [];
  try {
    const get = async (p: string, token: string) => fetch(`${acc.url}${p}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(8000) });
    let sec = await secrets.load().catch(() => null);
    // Tests without a secret store: the token file of the e2e (same seam as the office account).
    if (!sec && TEST && process.env.TDESK_TEST_TOKEN_FILE) sec = JSON.parse(fs.readFileSync(process.env.TDESK_TEST_TOKEN_FILE, 'utf8'));
    if (!sec) return { apps: kept, error: 'compte introuvable dans le coffre' };
    let r = await get('/apps/', sec.access_token);
    if (r.status === 401) { await new Promise(res => setTimeout(res, 1500)); sec = (await secrets.load()) ?? sec; r = await get('/apps/', sec.access_token); }
    if (!r.ok) return { apps: kept, error: `HTTP ${r.status}` };
    const body = await r.json() as { data?: { attributes: { slug: string; name: string; name_prefix?: string; state?: string }; links?: { icon?: string } }[] };
    const hidden = new Set(['onboarding']);
    const items = (body.data ?? []).filter(d => d.attributes.state !== 'installing' && !hidden.has(d.attributes.slug));
    const list = await Promise.all(items.map(async d => {
      const a = d.attributes;
      const name = APP_NAMES_FR[a.slug] ?? a.name.replace(/^(Cozy|Twake)\s+/i, '');
      let icon: string | undefined;
      if (d.links?.icon) {
        try {
          const ir = await get(d.links.icon, sec!.access_token);
          const type = ir.headers.get('content-type') ?? 'image/svg+xml';
          if (ir.ok && /^image\//.test(type)) icon = `data:${type.split(';')[0]};base64,${Buffer.from(await ir.arrayBuffer()).toString('base64')}`;
        } catch { /* no icon: initial letter */ }
      }
      return { slug: a.slug, name, url: appUrl(a.slug) ?? acc.url, icon };
    }));
    // Drive first, the home application last ("Accueil" = Twake web), the others by name.
    const order = (x: TwakeApp) => (x.slug === 'drive' ? 0 : x.slug === 'home' ? 2 : 1);
    list.sort((x, y) => order(x) - order(y) || x.name.localeCompare(y.name, 'fr'));
    appsCache = { at: Date.now(), url: acc.url, list };
    try { fs.writeFileSync(APPS_LIST_FILE, JSON.stringify({ url: acc.url, list }), { mode: 0o600 }); } catch { /* read-only disk */ }
    log('apps-listed', { count: list.length });
    return { apps: list };
  } catch (e) {
    log('apps-error', { error: String(e) });
    return { apps: kept, error: (e as Error).message };
  }
}

// ---------------------------------------------------------------- launcher (global shortcut, src/main/launcher.ts)
let launcher: Launcher | undefined;
function startLauncher() {
  launcher = new Launcher({
    userData: USER_DATA, preload: path.join(__dirname, 'preload.cjs'), test: TEST, log: (event, data) => log(event, { component: 'launcher', ...data }),
    load: w => { const t = rendererUrl('launcher'); if (t.url) void w.loadURL(t.url); else void w.loadFile(t.file!, { query: t.query }); },
    config: () => config.get(), setConfig: patch => { config.set(patch); broadcastState(); },
    mountPoint: () => process.env.TDESK_MOUNT_POINT || config.get().mountPoint,
    openFolder, openOffice, openUrl: u => void openUrl(u), openApp: (slug, url) => appWindows?.open(slug, url),
    openView: (v, args) => void openView(v, args), uiAction: a => uiAction(a), appUrl, launchCommand,
    templates: path.join(__dirname, '..', 'templates'), icon: nativeImage.createFromBuffer(iconPng(64)),
    remoteSearch,
  });
  launcher.register();
  // GNOME under Wayland (P42): an install made before gets the offer of the GNOME shortcut once, at its first start
  // (a new install gets it at the end of the wizard).
  void launcher.applyShortcut().then(() => { if (config.get().account) void offerGnomeShortcut('start'); });
  // Created hidden once the app is up (a renderer kept ready: shown in a few milliseconds).
  if (LAUNCHER_ARG || TEST) launcher.create(); else setTimeout(() => launcher?.create(), 3000).unref();
}
async function offerGnomeShortcut(reason: 'wizard' | 'start') {
  const result = await launcher?.offerGnome(reason).catch(e => `error: ${String(e)}`);
  log('launcher-gnome-offer', { reason, result });
}

// ---------------------------------------------------------------- lifecycle
if (SINGLE_INSTANCE && !RELAUNCH_X11 && !app.requestSingleInstanceLock()) app.quit();
// Launching the app again (app grid, dock, file manager) opens the « Accueil » (Home window, P37).
app.on('second-instance', (_e, args) => {
  if (args.includes('--launcher')) { log('second-instance', { launcher: true }); return void launcher?.toggle('cli'); }
  const files = filesToOpen(args.slice(1));
  if (files.length) { files.forEach(openOffice); return; }
  if (args.includes('--hidden')) return; // autostart entry while already running
  // `--open=<view>` (e.g. panel) is forwarded like at first start; it used to open the main window.
  const open = args.find(a => a.startsWith('--open='))?.slice('--open='.length);
  log('second-instance', open ? { open } : {});
  if (open && Object.hasOwn(SIZES, open)) return void openView(open as ViewName);
  openHome();
});
// macOS: click on the Dock icon (also when windows are open: the Home window comes to the front). macOS also sends
// 'activate' at launch: ignored for a moment after the start (a session autostart with --hidden opens nothing).
let readyAt = 0;
app.on('activate', () => {
  if (!readyAt || Date.now() - readyAt < 3000 || RELAUNCH_X11) return;
  log('activate');
  openHome();
});
app.on('window-all-closed', () => { /* keep running in the tray */ });
// SIGTERM (end of the session, systemctl, pkill) and Ctrl+C: quit like "Quitter" does. Electron's own handling
// ended in a SIGTRAP crash under X11 (Ubuntu's crash report dialog at the next login, seen in the VM).
if (process.platform !== 'win32' && !RELAUNCH_X11) {
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { log('signal', { signal: sig }); app.quit(); });
}

app.whenReady().then(async () => {
  if (RELAUNCH_X11) return; // this process is exiting (see RELAUNCH_X11)
  readyAt = Date.now();
  log('start', { electron: process.versions.electron, version: app.getVersion(), service: SERVICE, trayMode: TRAY_MODE, syncBin: SYNC_BIN, managed: MANAGED });
  registerIpc();
  await refreshOfficeAccount();
  office = new OfficeManager({
    userData: USER_DATA, appRoot: path.join(__dirname, '..', '..'), distMain: __dirname, account: officeAccount,
    mountPoint: () => process.env.TDESK_MOUNT_POINT || config.get().mountPoint, collaborative: () => config.get().officeCollaborative !== false,
    userName: () => config.get().account?.name || os.userInfo().username, icon: iconPng(64),
    log: (event, data) => log(event, { component: 'office', ...data }), test: TEST,
  });
  await office.start().catch(e => log('office-start-failed', { error: String(e) }));
  appWindows = new AppWindows({
    accountUrl: () => config.get().account?.url ?? null, userData: USER_DATA, distMain: __dirname,
    rpc: (method, params) => client.call(method, params as never), serviceConnected: () => client.connected, apiFetch: deviceFetch,
    mountPoint: () => process.env.TDESK_MOUNT_POINT || config.get().mountPoint,
    openOffice: t => { office?.open(t).catch(e => { log('office-open-failed', { id: t.id, error: String(e) }); dialog.showErrorBox('Twake Desktop NG', `Impossible d'ouvrir le document : ${(e as Error).message}`); }); },
    openExternal: u => void openUrl(u), openMain: () => void openMain(), appName,
    sessionUrl: u => autoLogin.signedUrl(u),
    icon: nativeImage.createFromBuffer(iconPng(64)), log: (event, data) => log(event, { component: 'apps', ...data }), test: TEST,
  });
  // The interception is in place before any page of the partition loads (wizard login page included).
  appWindows.install();
  void listApps(); // window titles and the launcher, kept for offline use
  // Drive and the Home application (« Accueil », P56) usable offline even if never opened online here: prefetched in
  // the background (lot 8), a while after the start, then every 6 hours (one light request per application when its
  // version did not change).
  if (!TEST) {
    setTimeout(() => void appWindows?.prefetchApps('start'), 20_000).unref();
    setInterval(() => void appWindows?.prefetchApps('periodic'), 6 * 3600_000).unref();
  }
  const openedFiles = filesToOpen(argv);
  openedFiles.forEach(openOffice);
  await startMock();
  client.start();
  createTray();
  startLauncher();
  startUpdater({ userData: USER_DATA, channel: config.get().updateChannel, log, enabled: !TEST });
  const acc = config.get().account;
  void secrets.describe().then(() => broadcastState()).catch(() => {});
  void autoLogin.refresh();
  if (acc && MANAGED) void ensureService();
  if (acc && config.get().launchAtLogin) applyLaunchAtLogin(true); // keeps the autostart command current
  if (OPEN) openView(OPEN as ViewName, OPEN === 'preferences' && flag('tab') ? { tab: flag('tab') as PrefsTab } : {});
  else if (!acc) openView('wizard');
  else if (openedFiles.length) { /* "Ouvrir avec Twake Desktop NG": only the editor */ }
  else if (LAUNCHER_ARG) launcher!.show('cli');
  else if (!argv.includes('--hidden') && !TEST) openHome(); // started by the user (not the session autostart): « Accueil »
  else if (process.platform === 'linux' && !(await hasTrayHost())) {
    // Pure GNOME without the AppIndicator extension: no tray icon, show the main window anyway.
    openMain();
  }
  if (TEST) {
    (globalThis as Record<string, unknown>).__tdesk = {
      openView: (v: ViewName, args?: Record<string, string>) => { openView(v, args); return true; },
      trayMenu: () => lastMenu,
      trayAction: (a: TrayAction) => trayAction(a),
      mock: (method: string, params?: Record<string, unknown>) => mock?.handle(method, params),
      state: () => uiState(),
      // Public view of the stored account (no secret) and where it is stored.
      storedAccount: () => secrets.describe(),
      serviceState: () => serviceManager?.state() ?? 'no binary',
      stopMock: () => mockServer?.close(),
      // Proves the stored token works: lists the Drive root with it (status code only).
      verifyAccount: async () => {
        const acc = config.get().account, sec = await secrets.load();
        if (!acc || !sec) return { ok: false, reason: 'no account' };
        const r = await fetch(`${acc.url}/files/io.cozy.files.root-dir`, { headers: { Authorization: `Bearer ${sec.access_token}`, Accept: 'application/vnd.api+json' } });
        return { ok: r.ok, status: r.status, scope: sec.scope, backend: secrets.backend() };
      },
      // Files of userData containing the access or refresh token (must be none).
      filesWithToken: async () => {
        const sec = await secrets.load();
        if (!sec) return null;
        const found: string[] = [];
        const walk = (d: string) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.isFile()) {
              const s = fs.readFileSync(p, 'latin1');
              if (s.includes(sec.access_token) || (sec.refresh_token && s.includes(sec.refresh_token))) found.push(p);
            }
          }
        };
        walk(USER_DATA);
        return found;
      },
      userData: USER_DATA,
      office: office?.testHooks(),
      apps: appWindows?.testHooks(),
      openApp: (slug: string, url?: string) => { openApp(slug, url); return true; },
      // « Accueil » (P37) and « Déconnecter cet appareil » (P47: how the web session was ended).
      openHome: () => { openHome(); return true; },
      logout: () => logout(),
      // Automatic sign-in (ADR 025): state, addresses given to the simulated browser, open an address "in the browser".
      autoLogin: () => autoLogin.refresh(),
      externalOpened: () => [...testExternal],
      openUrl: async (u: string) => { await openUrl(u); return true; },
      listApps: () => listApps(),
      launcher: launcher?.testHooks(),
    };
  }
});

app.on('before-quit', () => { launcher?.dispose(); office?.dispose(); client.stop(); void mockServer?.close(); mock?.dispose(); log('quit'); });
