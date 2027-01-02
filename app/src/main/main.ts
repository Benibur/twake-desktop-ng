// Twake Desktop NG — Electron main process: tray, windows, service client, OAuth wizard.
// The UI computes nothing about the sync: it subscribes to the service and forwards its events.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, screen, session, shell, Tray, WebContentsView } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RpcError } from '../service/client';
import { METHODS } from '../service/contract';
import type { ActivityEntry, Conflict, FilesQueryEntry, MethodName, SearchHit, SearchNamesResult, SearchQueryResult, ServiceEvent, SyncStatus } from '../service/contract';
import { hitsOfServerSearch } from '../shared/remote-search';
import { IPC } from '../shared/ipc';
import type { AccountConfig, AccountView, AppsList, Bounds, PrefsTab, RpcReply, TwakeApp, UiAction, UiConfig, UiState, ViewName, WizardEvent, WizardStage } from '../shared/ipc';
import { deviceName, driveMoveNotice, statusView } from '../shared/present';
import { buildLinuxMenu, buildPanelContextMenu, mostImportant, tooltip } from '../shared/trayMenu';
import type { TrayAction, TrayItem } from '../shared/trayMenu';
import { AccountStore, binaryRunner } from './account';
import { ConfigStore } from './config';
import { findSyncBinary } from './service';
import type { ServiceMode } from './service';
import { MacAgent, macInstallation, macOpener, macShow } from './service-macos';
import { askForNotifications, cannotOpen, DockIcon, EXTENSION_SETTINGS, inApplications, macMenu, menuBarIcon, tellWhatIsLeft, TrashNotice } from './desktop-macos';
import { AccountRuntime } from './account-runtime';
import { accountIdOf, accountOfPath, accountOfUrl, accountPaths, defaultLabel, defaultMountPoint, folderConflict, labelConflict, newAccount, sameSpace } from './accounts';
import { setSyncService } from '../office/mount';
import { iconPng } from './icons';
import { AppIcons } from './app-icons';
import { isX11, WindowClasses } from './window-class';
import { appWindowId, isAccountWindowId } from '../shared/app-ids';
import { authorizeUrl, checkAddress, exchangeCode, makePkce, parseCallback, REDIRECT_URI, registerClient, revokeClient } from './oauth';
import type { OAuthClient } from './oauth';
import { diskInfo, filesToOpen, hasTrayHost, launchRaised, netCheck, OFFICE_EXT, setLaunchAtLogin, systemChecks } from './system';
import { OfficeManager, registerOfficeSchemes } from '../office';
import { AppWindows } from '../apps/windows';
import { itemUrl, spaceHosts } from '../apps/hosts';
import { notificationJustClicked, notify } from './notify';
import { startUpdater } from './updater';
import { Launcher } from './launcher';
import { claimInstance, instanceSocketPath } from './instance';
import type { InstanceGuard } from './instance';

// ---------------------------------------------------------------- options
const argv = process.argv.slice(1);
const flag = (name: string) => argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const TEST = process.env.TDESK_TEST === '1';
// Explicit service (`mock:<scenario>`, `socket:<path>`): tests and development; the app then manages no service.
// Several accounts: TDESK_SERVICES = {"<account id>": "mock:…" | "socket:…"}; without an entry, a mock scenario applies
// to every account and a socket to the first account (historical slot) only.
const SERVICE = flag('service') ?? process.env.TDESK_SERVICE;
const SERVICES: Record<string, string> = (() => { try { return JSON.parse(process.env.TDESK_SERVICES || '{}'); } catch { return {}; } })();
const TRAY_MODE: 'menu' | 'panel' = (flag('tray-mode') ?? process.env.TDESK_TRAY_MODE ?? (process.platform === 'linux' ? 'menu' : 'panel')) === 'panel' ? 'panel' : 'menu';
const OPEN = flag('open') ?? process.env.TDESK_OPEN;
// `--app=<slug>` [`--account=<id>`]: opens a Twake application's window (relaunch command of a window pinned to the
// Windows taskbar, src/main/app-icons.ts).
const OPEN_APP = appArg(argv);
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
// Single instance: on Linux our own guard (src/main/instance.ts, Electron's lock lost the running instance there), set
// up below once the data folder is known; elsewhere Electron's lock.
const OWN_GUARD = SINGLE_INSTANCE && process.platform === 'linux';
// Fast path of `--launcher` while the app runs: hand over to it at once (no initialisation).
if (LAUNCHER_ARG && SINGLE_INSTANCE && !OWN_GUARD) {
  if (!app.requestSingleInstanceLock()) app.exit(0);
  else app.releaseSingleInstanceLock();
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

// Linux: the running instance gets the command line of every later launch (handled like 'second-instance' below); a
// later launch hands its command line over and exits, before any initialisation and before the X11 relaunch.
const instance: Promise<InstanceGuard> = OWN_GUARD
  ? claimInstance(instanceSocketPath(USER_DATA), process.argv, args => void app.whenReady().then(() => onSecondInstance(args)), { log })
  : Promise.resolve({ role: 'primary', note: null, release: () => {} });
void instance.then(guard => {
  if (guard.role === 'forwarded') {
    if (guard.note) log('instance-forward-failed', { note: guard.note });
    app.exit(0);
    return;
  }
  if (guard.note) log('instance-unguarded', { note: guard.note });
  if (RELAUNCH_X11) {
    // The relaunched process claims the instance again.
    guard.release();
    // AppImage: start the image again (its mount point goes away with this process).
    app.relaunch({ execPath: process.env.APPIMAGE || process.execPath, args: [...argv, '--ozone-platform=x11'] });
    app.exit(0);
    return;
  }
  process.on('exit', () => guard.release());
});

const config = new ConfigStore(USER_DATA);
/** What differs on macOS, packaged or not (ADR 037); what depends on its supervisor: `mac`. */
const MACOS = process.platform === 'darwin';
/** macOS package: the service comes with the Finder extension, in « Twake Drive.app ». */
const MAC_PACKAGE = MACOS ? macInstallation(process.resourcesPath) : null;
// The sync service binary: it also stores the OAuth accounts in the OS secret store
// (`twake-sync --instance <space> account save`), where each account's service reads its own (core/README.md).
const SYNC_BIN = findSyncBinary(flag('sync-bin') ?? process.env.TDESK_SYNC_BIN ?? (MAC_PACKAGE ? path.join(MAC_PACKAGE.programs, 'twake-vfs-macos') : undefined), process.resourcesPath);
const runner = SYNC_BIN ? binaryRunner(SYNC_BIN) : async () => ({ code: 127, stdout: '', stderr: 'twake-sync introuvable (paquet incomplet ?)' });
// The app installs and starts the real services, unless another service was chosen explicitly
// (mock, or a socket started by a test).
const MANAGED = !SERVICE && !Object.keys(SERVICES).length && (process.platform === 'linux' || process.platform === 'win32' || !!MAC_PACKAGE) && !!SYNC_BIN;
/** Several accounts (ADR 034): Linux, macOS and the tests; the Windows service follows with the windows stream. */
const MULTI_SUPPORTED = process.platform !== 'win32' || !MANAGED;
/** The first version for macOS leaves the documents to the applications of the Mac (ADR 037). */
const OFFICE = !MACOS;
const HOME = os.homedir();
// Tests: accounts given by the e2e (no wizard). TDESK_TEST_ACCOUNT: one account (historical slot);
// TDESK_TEST_ACCOUNTS: several ([{url, name, deviceName, label?, mountPoint?}]).
if (TEST && !config.accounts().length) {
  const given = [
    ...(process.env.TDESK_TEST_ACCOUNT ? [JSON.parse(process.env.TDESK_TEST_ACCOUNT)] : []),
    ...(process.env.TDESK_TEST_ACCOUNTS ? JSON.parse(process.env.TDESK_TEST_ACCOUNTS) : []),
  ] as { url: string; name?: string; clientId?: string; deviceName: string; label?: string; mountPoint?: string }[];
  for (const g of given) config.putAccount(newAccount({ ...g, mountPoint: g.mountPoint ?? (config.accounts().length ? undefined : config.get().mountPoint) }, config.accounts(), HOME));
}
/** Tests without a secret store: the e2e token file of an account (TDESK_TEST_TOKEN_FILES: {"<id>": path}). */
function testTokenFile(a: AccountConfig): string | undefined {
  if (!TEST) return undefined;
  try { const m = JSON.parse(process.env.TDESK_TEST_TOKEN_FILES || '{}') as Record<string, string>; if (m[a.id]) return m[a.id]; } catch { /* none */ }
  return a.legacy ? process.env.TDESK_TEST_TOKEN_FILE : undefined;
}

// ---------------------------------------------------------------- accounts (ADR 034)
const runtimes = new Map<string, AccountRuntime>();
/** Accounts in their order, the primary one first. */
const accountList = () => config.accounts().map(a => runtimes.get(a.id)).filter((r): r is AccountRuntime => !!r);
const primary = (): AccountRuntime | undefined => accountList()[0];
const multi = () => runtimes.size > 1;
const rt = (id?: string | null): AccountRuntime | undefined => (id && id !== 'all' ? runtimes.get(id) : undefined) ?? primary();
/** « Twake Drive — Perso » when there are several accounts. */
const withLabel = (text: string, r?: AccountRuntime) => (multi() && r ? `${text} — ${r.config.label}` : text);

function specOf(a: AccountConfig): string | undefined {
  if (SERVICES[a.id]) return SERVICES[a.id];
  if (SERVICE?.startsWith('mock')) return SERVICE;
  return a.legacy ? SERVICE : undefined;
}

/** macOS: the supervisor that runs the services of all the accounts (service-macos.ts). */
const mac = MANAGED && MAC_PACKAGE ? {
  installation: MAC_PACKAGE,
  agent: new MacAgent({
    installation: MAC_PACKAGE, version: app.getVersion(), stateFile: path.join(USER_DATA, 'agent.json'), log,
    answers: () => accountList().some(r => r.hub.connected),
    loginItem: {
      status: () => app.getLoginItemSettings({ type: 'agentService', serviceName: MAC_PACKAGE.agent }).status,
      set: on => app.setLoginItemSettings({ openAtLogin: on, type: 'agentService', serviceName: MAC_PACKAGE.agent }),
    },
  }),
} : undefined;
/** The account whose Twake Drive folder holds this path. */
const ownerOf = (p: string) => accountOfPath(p, accountList().map(r => ({ r, mountPoint: r.config.mountPoint })))?.r;
/** Opens the folders and the files of the user. */
const opener = mac ? macOpener(p => ownerOf(p)?.client, shell, cannotOpen) : shell;
const trashNotice = new TrashNotice({
  given: () => !!config.get().trashExplained,
  shown: () => { config.set({ trashExplained: true }); log('notification', { kind: 'trash_emptied' }); },
});

function createRuntime(a: AccountConfig): AccountRuntime {
  const r = new AccountRuntime(a, {
    userData: USER_DATA, home: HOME, syncBin: SYNC_BIN, managed: MANAGED, mac, serviceSpec: specOf(a),
    serviceMode: (process.env.TDESK_SERVICE_MODE as ServiceMode | undefined) || undefined, test: TEST,
    testTokenFile: testTokenFile(a), animateMock: process.env.TDESK_MOCK_ANIMATE === '1', log,
    changed: x => {
      x.appWindows?.setServiceOffline(!!x.hub.status?.offline);
      trashNotice.look(x.hub.activity, () => openView('activity', { account: x.id }));
      broadcastState();
    },
    event: (x, ev) => onServiceEvent(x, ev),
    placed: (x, mountPoint) => { const c = config.patchAccount(x.id, { mountPoint }); if (c) x.update(c); },
  });
  runtimes.set(a.id, r);
  return r;
}

/** Starts an account: its service client (and service), its application windows. */
async function startRuntime(r: AccountRuntime) {
  attachAppWindows(r);
  await r.start();
  if (MANAGED) void r.ensureService();
  void r.listApps();
  writeMountsIndex();
}

/** `~/.local/share/twake-desktop/mounts.json`: folder → socket of its service, for the Nautilus extension (no
 *  secret; ADR 034). */
function writeMountsIndex() {
  if (process.platform !== 'linux' || TEST && !process.env.TDESK_WRITE_MOUNTS) return;
  const file = path.join(HOME, '.local', 'share', 'twake-desktop', 'mounts.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(accountList().map(r => ({ id: r.id, label: r.config.label, mount: r.config.mountPoint, socket: r.paths.socket })), null, 2));
  } catch (e) { log('mounts-index-failed', { error: String(e) }); }
}

// ---------------------------------------------------------------- office editor (lot 7, src/office)
let office: OfficeManager | undefined;
/** The account of the office editor: the account of the document's folder (Q10) when known, else the primary one.
 *  (The editor reads the account synchronously: in-memory copy of the stored token, refreshed every minute.) */
let officeRt: AccountRuntime | undefined;
function officeAccount() {
  const r = officeRt ?? primary();
  if (!r) return null;
  if (TEST && r.config.legacy && process.env.TDESK_TEST_TOKEN_FILE) {
    try { const t = JSON.parse(fs.readFileSync(process.env.TDESK_TEST_TOKEN_FILE, 'utf8')); return { instance: t.instance, accessToken: t.access_token }; } catch { return null; }
  }
  return r.officeToken;
}
if (OFFICE) setInterval(() => { for (const r of runtimes.values()) void r.refreshOfficeToken(); }, 60_000).unref();
/** The office editor talks to the service of the document's account (item.info, edit locks, ADR 016). */
function useOfficeAccount(r: AccountRuntime | undefined) {
  officeRt = r ?? primary();
  // TDESK_ITEM_INFO_RPC=0: extended attributes only (tests of the fallback).
  if (process.env.TDESK_ITEM_INFO_RPC === '0') return;
  const c = officeRt?.client;
  setSyncService(c ? { call: (method, params) => c.call(method as MethodName, params as never) as Promise<unknown> } : null);
}
function openOffice(file: string) {
  const abs = path.resolve(file);
  if (!OFFICE) return void opener.openPath(abs);
  useOfficeAccount(ownerOf(abs));
  office?.open({ path: abs }).catch(e => { log('office-open-failed', { file, error: String(e) }); dialog.showErrorBox('Twake Desktop NG', `Impossible d'ouvrir « ${path.basename(file)} » : ${(e as Error).message}`); });
}

// ---------------------------------------------------------------- service events
function onServiceEvent(r: AccountRuntime, ev: ServiceEvent) {
  if (ev.type === 'activity') {
    if (ev.entry.kind === 'conflict') notifyConflict(r, ev.entry);
    else if (ev.entry.kind === 'moved_to_drive') notifyDriveMove(r, ev.entry);
  }
  // Windows of this account, and the merged views ('all').
  for (const w of BrowserWindow.getAllWindows()) {
    const acc = windowAccount(w.webContents.id);
    if (acc === r.id || acc === 'all' || (!acc && r === primary())) w.webContents.send(IPC.event, ev);
  }
}

function notifyConflict(r: AccountRuntime, entry: ActivityEntry) {
  const name = (entry.data.path ?? '').split('/').pop();
  const shown = notify({
    title: multi() ? `${r.config.label} — conflit sur « ${name} »` : `Conflit sur « ${name} »`,
    body: `${entry.data.by ? `${entry.data.by} l'a modifié en même temps que vous.` : 'Modifié à deux endroits.'} Vos deux versions sont conservées.`,
    icon: nativeImage.createFromBuffer(iconPng(64, 'conflict')),
  }, { click: () => openView('conflict', { account: r.id }) });
  if (shown) log('notification', { kind: 'conflict', account: r.id, path: entry.data.path });
}

/** Move into a shared drive of another instance (C.2): who gets access, history left behind. */
function notifyDriveMove(r: AccountRuntime, entry: ActivityEntry) {
  const notice = driveMoveNotice(entry);
  const shown = notify({ ...notice, title: multi() ? `${r.config.label} — ${notice.title}` : notice.title, icon: nativeImage.createFromBuffer(iconPng(64, 'ok')) },
    { click: () => openView('activity', { account: r.id }) });
  if (shown) log('notification', { kind: 'moved_to_drive', account: r.id, path: entry.data.path, drive: entry.data.drive });
}

async function restartService(r?: AccountRuntime) {
  const targets = r ? [r] : accountList();
  for (const x of targets) {
    if (x.service || specOf(x.config)?.startsWith('mock')) await x.restartService();
    else if (process.platform === 'linux') execFile('systemctl', ['--user', 'start', x.paths.unit], () => {});
  }
  log('restart-service', { accounts: targets.map(x => x.id) });
}

// ---------------------------------------------------------------- state broadcast
/** What a window shows (undefined: the Office editor, a Twake application). The launcher makes its own window. */
function viewOf(wcId: number): ViewName | undefined {
  return windowViews.get(wcId) ?? (launcher?.win && !launcher.win.isDestroyed() && launcher.win.webContents.id === wcId ? 'launcher' : undefined);
}

/** The account of a window: its `account` argument, else 'all' for the merged views (panel, activity, main window)
 *  when there are several accounts, else the primary account. */
function windowAccount(wcId: number): string | null {
  const args = windowArgs.get(wcId) ?? {};
  if (args.account && (args.account === 'all' ? multi() : runtimes.has(args.account))) return args.account;
  const view = viewOf(wcId);
  if (multi() && (view === 'panel' || view === 'activity' || view === 'main' || view === 'launcher')) return 'all';
  return primary()?.id ?? null;
}

function accountViews(): AccountView[] { return accountList().map((r, i) => r.view(i === 0)); }

/** The state of the merged views ('all'): the account whose state matters most gives the header; conflicts of all. */
function mergedHub() {
  const list = accountList();
  const top = mostImportant(list.map(r => ({ r, status: r.hub.status, connected: r.hub.connected })))?.account.r;
  return {
    status: top?.hub.status ?? null,
    connected: list.length > 0 && list.every(r => r.hub.connected),
    conflicts: list.flatMap(r => r.hub.conflicts.map(c => ({ ...c, account: r.id }))),
  };
}

/** Configuration seen by a window: the global settings, plus the fields of the window's account. */
function configFor(acc: string | null): UiConfig {
  const c = config.get();
  const r = acc === 'all' ? undefined : rt(acc);
  const a = r?.config;
  return {
    ...c,
    account: a ? { url: a.url, name: a.name, clientId: a.clientId, deviceName: a.deviceName } : null,
    mountPoint: a?.mountPoint ?? (c.accounts.length ? '' : defaultMountPoint(HOME, '', true)),
    offlineMode: a?.offlineMode ?? c.offlineMode,
    autoLoginOffered: a?.autoLoginOffered,
  };
}

function uiState(args: Record<string, string> = {}, wcId?: number): UiState {
  const acc = wcId !== undefined ? windowAccount(wcId) : (args.account ?? primary()?.id ?? null);
  const r = acc === 'all' ? undefined : rt(acc);
  const h = acc === 'all' ? mergedHub() : { status: r?.hub.status ?? null, connected: r?.hub.connected ?? false, conflicts: r?.hub.conflicts ?? [] };
  return {
    status: h.status, connected: h.connected, conflicts: h.conflicts, config: configFor(acc), platform: process.platform,
    trayMode: TRAY_MODE, appVersion: app.getVersion(), serviceDescription: r?.client.transport.describe() ?? (acc === 'all' ? 'plusieurs services' : ''),
    keyringBackend: (r ?? primary())?.secrets.backend() ?? 'unknown', hostname: os.hostname(), args, autoLogin: (r ?? primary())?.autoLogin.state() ?? 'unknown',
    accounts: accountViews(), accountId: acc,
  };
}

let stateTimer: NodeJS.Timeout | undefined;
function broadcastState() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    for (const w of BrowserWindow.getAllWindows()) {
      const id = w.webContents.id;
      if (!viewOf(id)) continue;
      const s = uiState(windowArgs.get(id) ?? {}, id);
      const partial: Partial<UiState> = { status: s.status, connected: s.connected, conflicts: s.conflicts, config: s.config, keyringBackend: s.keyringBackend, autoLogin: s.autoLogin, accounts: s.accounts, accountId: s.accountId, serviceDescription: s.serviceDescription };
      w.webContents.send(IPC.state, partial);
    }
    updateTray();
  }, 50);
}

// ---------------------------------------------------------------- windows
const windows = new Map<ViewName, BrowserWindow>();
const windowArgs = new Map<number, Record<string, string>>();
const windowViews = new Map<number, ViewName>();
const SIZES: Record<ViewName, { width: number; height: number; title: string }> = {
  main: { width: 560, height: 720, title: 'Twake Desktop NG' },
  // Its content, title bar not included: the sign-in page of the space shows whole, with its button.
  wizard: { width: 800, height: 700, title: 'Bienvenue dans Twake Desktop NG' },
  panel: { width: 380, height: 600, title: 'Twake Desktop NG' },
  activity: { width: 440, height: 620, title: 'Activité — Twake Desktop NG' },
  preferences: { width: 900, height: 660, title: 'Préférences — Twake Desktop NG' },
  conflict: { width: 800, height: 700, title: 'Résoudre un conflit — Twake Desktop NG' },
  launcher: { width: 840, height: 600, title: 'Lanceur — Twake Desktop NG' },
};

const dock = MACOS ? new DockIcon(app.dock!) : undefined;
/** macOS: one menu bar for all the windows, with the menus of the one that has the focus. */
function menuBar(own?: MenuItemConstructorOptions[]) {
  Menu.setApplicationMenu(Menu.buildFromTemplate(macMenu({ preferences: () => { if (runtimes.size) openView('preferences'); }, own })));
}

function rendererUrl(view: ViewName): { url?: string; file?: string; query: Record<string, string> } {
  const query = { view };
  if (process.env.VITE_DEV_SERVER_URL) return { url: `${process.env.VITE_DEV_SERVER_URL}?view=${view}`, query };
  return { file: path.join(__dirname, '..', 'renderer', 'index.html'), query };
}

function openView(view: ViewName, args: Record<string, string> = {}): BrowserWindow {
  if (view === 'launcher' && launcher) { launcher.show('open'); return launcher.win!; }
  const existing = windows.get(view);
  if (existing && !existing.isDestroyed()) {
    // An open window keeps its account unless another one is asked for.
    const prev = windowArgs.get(existing.webContents.id) ?? {};
    const next = { ...args, ...(args.account ? {} : prev.account ? { account: prev.account } : {}) };
    windowArgs.set(existing.webContents.id, next);
    const s = uiState(next, existing.webContents.id);
    existing.webContents.send(IPC.state, { args: next, status: s.status, connected: s.connected, conflicts: s.conflicts, config: s.config, accounts: s.accounts, accountId: s.accountId, autoLogin: s.autoLogin });
    if (view === 'panel') positionPanel(existing);
    present(existing);
    return existing;
  }
  const size = SIZES[view];
  const panel = view === 'panel', wizard = view === 'wizard';
  const w = new BrowserWindow({
    // The wizard cannot be made larger by hand: it takes what it needs, less on a small screen (40: title bar).
    width: size.width, height: wizard ? Math.min(size.height, screen.getPrimaryDisplay().workAreaSize.height - 40) : size.height,
    useContentSize: wizard, title: size.title, show: false,
    resizable: !panel && !wizard, frame: !panel, skipTaskbar: panel, alwaysOnTop: panel,
    // macOS: above the application in use, full screen included, without taking its place in the menu bar.
    ...(panel && MACOS ? { type: 'panel' } : {}),
    icon: nativeImage.createFromBuffer(iconPng(64)), autoHideMenuBar: true, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  w.setMenu(null);
  if (!panel) dock?.follow(w);
  windows.set(view, w);
  const wcId = w.webContents.id;
  windowArgs.set(wcId, args);
  windowViews.set(wcId, view);
  const target = rendererUrl(view);
  if (target.url) void w.loadURL(target.url); else void w.loadFile(target.file!, { query: target.query });
  w.once('ready-to-show', () => { if (panel) positionPanel(w); w.show(); if (!panel) present(w); });
  if (panel && !TEST) w.on('blur', () => { w.hide(); panelLeftAt = Date.now(); });
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) void openUrl(url); return { action: 'deny' }; });
  w.on('closed', () => { windows.delete(view); windowArgs.delete(wcId); windowViews.delete(wcId); if (view === 'wizard') closeAuthView(); });
  log('window-open', { view, args });
  return w;
}

/** Brings a window to the front, even when another application has the focus (tray menu click, second
 *  launch from the app grid). On Linux (X11/XWayland) a short "always on top" makes the window manager
 *  raise it where a plain focus request may be refused. */
function present(w: BrowserWindow) {
  if (w.isMinimized()) w.restore();
  if (MACOS && w !== windows.get('panel')) app.focus({ steal: true }); // the menu bar and the keyboard come with it
  w.show(); w.focus();
  if (process.platform === 'linux' && !TEST) {
    w.setAlwaysOnTop(true); w.moveTop();
    setTimeout(() => { if (!w.isDestroyed()) { w.setAlwaysOnTop(false); w.focus(); } }, 400);
  }
}

/** Main window ("Synchronisation et activité": sync state, activity, preferences); the wizard while not connected. */
function openMain(account?: string): BrowserWindow {
  return openView(runtimes.size ? 'main' : 'wizard', account ? { account } : {});
}

/** « Accueil » of Twake Desktop NG (P37): the Home application of the space in its window, opened signed in (session
 *  codes, ADR 025), read-only offline from its kept copies. "Ouvrir Twake" in the tray menu, activation of the app
 *  (start by the user, second launch without arguments, dock click on macOS): the primary account's (Q9). The wizard
 *  while not connected. */
function openHome(r = primary()): void {
  if (!r || !r.appWindows) { openView(runtimes.size ? 'main' : 'wizard'); return; }
  log('open-home', { account: r.id });
  openApp(r, 'home');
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

/** Several accounts and an action without one (« Dossiers… », « Twake web » of the merged views): a small menu of
 *  the accounts; one account: that one directly. */
function pickAccount(title: string, then: (r: AccountRuntime) => unknown, sender?: Electron.WebContents) {
  const list = accountList();
  if (list.length <= 1) { if (list[0]) void then(list[0]); return; }
  const menu = Menu.buildFromTemplate([
    { label: title, enabled: false }, { type: 'separator' },
    ...list.map(r => ({ label: `${r.config.label} — ${r.config.url.replace(/^https?:\/\//, '')}`, click: () => void then(r) })),
  ]);
  const win = sender ? BrowserWindow.fromWebContents(sender) ?? undefined : undefined;
  if (TEST) { lastPick = { title, accounts: list.map(r => r.id), then }; return; }
  menu.popup(win ? { window: win } : {});
}
/** Tests: the application windows of the last account removed (their partition is checked empty after sign-out). */
let lastAppWindows: AppWindows | undefined;
/** Tests: the last account menu shown (instead of a native popup). */
let lastPick: { title: string; accounts: string[]; then: (r: AccountRuntime) => unknown } | undefined;

// ---------------------------------------------------------------- tray
let tray: Tray | undefined;
let lastMenu: TrayItem[] = [];

function trayInput() {
  const p = primary();
  return {
    status: p?.hub.status ?? null, connected: p?.hub.connected ?? false, activity: p?.hub.activity ?? [], onboarding: !p, endsWithApp: mac?.agent.attached,
    accounts: multi() ? accountList().map(r => ({ id: r.id, label: r.config.label, folder: path.basename(r.config.mountPoint), status: r.hub.status, connected: r.hub.connected, activity: r.hub.activity })) : undefined,
  };
}

function toElectronMenu(items: TrayItem[]): MenuItemConstructorOptions[] {
  return items.map(i => i.separator ? { type: 'separator' as const } : {
    label: i.label, enabled: i.enabled ?? true,
    submenu: i.submenu ? toElectronMenu(i.submenu) : undefined,
    click: i.action ? () => void trayAction(i.action!, i.account) : undefined,
  });
}

function trayKind() {
  if (!runtimes.size) return 'ok';
  if (multi()) {
    const m = mergedHub();
    const top = mostImportant(accountList().map(r => ({ status: r.hub.status, connected: r.hub.connected })));
    return top?.view.kind === 'ok' && m.conflicts.length ? 'conflict' : top?.view.kind ?? 'ok';
  }
  const p = primary()!;
  return statusView(p.hub.status, p.hub.connected, p.hub.conflicts).kind;
}

const trayImage = (kind = trayKind()) => (MACOS ? menuBarIcon(kind) : nativeImage.createFromBuffer(iconPng(22, kind)));

function updateTray() {
  if (!tray) return;
  const input = trayInput();
  tray.setImage(trayImage());
  tray.setToolTip(tooltip(input));
  lastMenu = TRAY_MODE === 'menu' ? buildLinuxMenu(input) : buildPanelContextMenu(input);
  const menu = Menu.buildFromTemplate(toElectronMenu(lastMenu));
  if (TRAY_MODE === 'menu') tray.setContextMenu(menu);
  else if (process.platform === 'linux') tray.setContextMenu(menu); // SNI needs a menu to show the icon
  else trayContextMenu = menu;
}
let trayContextMenu: Menu | undefined;

function createTray() {
  tray = new Tray(trayImage('ok'));
  if (TRAY_MODE === 'panel') {
    tray.on('click', () => togglePanel());
    tray.on('right-click', () => { if (trayContextMenu) tray!.popUpContextMenu(trayContextMenu); });
  }
  updateTray();
  log('tray-created', { mode: TRAY_MODE });
}

/** When the panel was last hidden because it lost the focus. */
let panelLeftAt = 0;

function togglePanel() {
  const w = windows.get('panel');
  if (w && !w.isDestroyed() && w.isVisible()) { w.hide(); return; }
  // macOS: this click on the icon has just taken the focus from the open panel, which is what it asks for.
  if (MACOS && Date.now() - panelLeftAt < 300) return;
  openView('panel');
}

async function trayAction(a: TrayAction, account?: string) {
  log('tray-action', { action: a, ...(account ? { account } : {}) });
  const r = account ? runtimes.get(account) : undefined;
  const call = (x: AccountRuntime | undefined, m: 'pause' | 'resume') => Promise.all((x ? [x] : accountList()).map(y => y.client.call(m).catch(e => log('rpc-error', { method: m, account: y.id, error: String(e) }))));
  switch (a) {
    case 'home': return openHome(r ?? primary());
    case 'main': return openMain(account);
    case 'search': return launcher?.show('tray');
    case 'open-drive': return uiAction({ type: 'open-drive', account });
    case 'apps': return uiAction({ type: 'apps', account });
    case 'activity': return openView('activity', account ? { account } : {});
    case 'conflicts': return openView('conflict', account ? { account } : {});
    case 'pause': return call(r, 'pause');
    case 'resume': return call(r, 'resume');
    case 'prefs': return openView('preferences', account ? { account } : {});
    case 'panel': return openView('panel');
    case 'wizard': return openView('wizard');
    case 'add-account': return addAccount();
    case 'restart-service': return restartService(r);
    case 'quit': return app.quit();
  }
}

// ---------------------------------------------------------------- actions
/** The Twake Drive folder of an account, when it can be opened. macOS: as the service says (the folder is known before the
 *  user allows it, and an app that looks into it itself has to ask them). */
function folderOf(r: AccountRuntime): string | null {
  if (r.folder || mac) return r.folder?.enabled && r.folder.path ? r.folder.path : null;
  return fs.existsSync(r.config.mountPoint) ? r.config.mountPoint : null;
}

/** The account an action is for: the one named by the action, else the window's (none for 'all'), else the primary. */
function accountOfAction(a: UiAction, sender?: Electron.WebContents): { r?: AccountRuntime; all: boolean } {
  if (a.account) return { r: runtimes.get(a.account), all: false };
  const w = sender ? windowAccount(sender.id) : null;
  if (w === 'all') return { all: true };
  return { r: rt(w), all: false };
}

async function uiAction(a: UiAction, sender?: Electron.WebContents): Promise<unknown> {
  log('ui-action', { type: a.type, ...(a.account ? { account: a.account } : {}) });
  const { r, all } = accountOfAction(a, sender);
  const each = (title: string, fn: (x: AccountRuntime) => unknown) => (all ? pickAccount(title, fn, sender) : r ? fn(r) : undefined);
  switch (a.type) {
    case 'open-drive':
      return each('Ouvrir le dossier de…', x => {
        const folder = folderOf(x);
        if (folder) return openFolder(folder);
        if (x.folder?.path) return shell.openExternal(EXTENSION_SETTINGS); // macOS: there, not allowed yet
        return openUrl(x.appUrl('drive'));
      });
    case 'open-extension-settings': return shell.openExternal(EXTENSION_SETTINGS);
    // The home application rather than the space's root address: the session code is read by the applications.
    case 'apps': case 'open-twake': return each('Ouvrir Twake web de…', x => openUrl(x.appUrl('home')));
    case 'open-prefs': return void openView('preferences', { ...(a.tab ? { tab: a.tab } : {}), ...(r ? { account: r.id } : {}) });
    case 'open-conflicts': return void openView('conflict', { ...(a.id !== undefined ? { id: String(a.id) } : {}), ...(r ? { account: r.id } : {}) });
    case 'open-activity': return void openView('activity', r && !all ? { account: r.id } : {});
    case 'open-main': return void openMain(a.account);
    // « Accueil » of the Windows/macOS panel (P54): same as « Ouvrir Twake » of the tray menu (merged view: the
    // primary account's, Q6).
    case 'open-home': return void openHome(r ?? primary());
    // Twake applications in their own windows (lot 8, src/apps).
    case 'open-app': return r || primary() ? void openApp((r ?? primary())!, a.slug) : undefined;
    case 'open-launcher': return void launcher?.show(a.source ?? 'main');
    case 'reauthorize': return void openView('wizard', { mode: 'reauth', account: (r ?? primary())?.id ?? '' });
    case 'close': return BrowserWindow.fromWebContents(sender!)?.close();
    case 'restart-service': return restartService(all ? undefined : r);
    case 'open-logs': return openFolder(LOG_DIR);
    case 'diagnostic': {
      const file = path.join(LOG_DIR, `diagnostic-${Date.now()}.json`);
      const s = uiState();
      fs.writeFileSync(file, JSON.stringify({ app: s.appVersion, electron: process.versions.electron, platform: process.platform, release: os.release(),
        accounts: accountList().map(x => ({ id: x.id, url: x.config.url, legacy: x.config.legacy, service: x.client.transport.describe(), connected: x.hub.connected, status: x.hub.status })),
        keyring: s.keyringBackend, config: { ...s.config, account: null, accounts: s.config.accounts.map(x => ({ id: x.id, url: x.url, mountPoint: x.mountPoint })) } }, null, 2), { mode: 0o600 });
      opener.showItemInFolder(file);
      return file;
    }
    case 'open-path': {
      const x = r ?? primary();
      if (!x) return undefined;
      if (mac) return macShow(x.client, { path: a.path }, cannotOpen);
      const p = path.join(x.config.mountPoint, a.path);
      if (OFFICE_EXT.test(p) && office) return openOffice(p);
      return fs.existsSync(p) ? opener.openPath(p) : undefined;
    }
    case 'open-url': return /^https:\/\//.test(a.url) ? openUrl(a.url) : undefined;
    case 'logout': return r ? removeAccount(r, 'now') : undefined;
    case 'quit': return app.quit();
    case 'select-account': {
      if (!sender || (a.id !== 'all' && !runtimes.has(a.id))) return undefined;
      const args = { ...(windowArgs.get(sender.id) ?? {}), account: a.id };
      windowArgs.set(sender.id, args);
      broadcastState();
      return a.id;
    }
    case 'add-account': return addAccount();
    case 'remove-account': { const x = runtimes.get(a.id); return x ? removeAccount(x, a.when ?? 'now') : undefined; }
    case 'set-account': {
      const patch: Partial<AccountConfig> = {};
      if (a.label?.trim()) patch.label = a.label.trim().slice(0, 40);
      if (a.color && /^#[0-9a-f]{6}$/i.test(a.color)) patch.color = a.color;
      const x = runtimes.get(a.id);
      const renamed = !!x && patch.label !== undefined && patch.label !== x.config.label;
      // macOS: the folder bears the label in the Finder.
      const clash = renamed && MACOS && placeConflict(x, x.config.mountPoint, patch.label!);
      if (clash) return { error: clash };
      const c = config.patchAccount(a.id, patch);
      if (c) { x?.update(c); appWindowsRetitle(x); writeMountsIndex(); broadcastState(); }
      if (renamed && mac) void x.ensureService();
      return c;
    }
    case 'move-account': { config.moveAccount(a.id, a.to); for (const c of config.accounts()) runtimes.get(c.id)?.update(c); appWindowsRetitle(); writeMountsIndex(); broadcastState(); return config.accounts().map(c => c.id); }
  }
}

/** Why an account cannot have this folder and label, next to the others. macOS makes the folder, from the label. */
function placeConflict(r: AccountRuntime, mountPoint: string, label: string): string | null {
  const others = accountList().filter(x => x !== r).map(x => x.config);
  return MACOS ? labelConflict(label, others) : folderConflict(mountPoint, others);
}

/** Folder in the file manager / URL in the browser, brought to the front (system.ts, launchRaised). */
async function openFolder(p: string) {
  const raised = !TEST && await launchRaised(p, 'folder');
  log('open-folder', { via: raised ? 'gtk-launch' : 'shell' });
  return raised ? '' : opener.openPath(p);
}
async function openUrl(u: string) {
  // An application of a connected space opens already signed in (ADR 025), with a session code of THAT account:
  // fresh single-use code, only in the address given to the browser (never logged; the host only is).
  const owner = accountOfUrl(u, accountList().map(r => ({ r, url: r.config.url })))?.r;
  const signed = owner ? await owner.autoLogin.signedUrl(u) : null;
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

/** Opens a Twake application of an account in its window. An install made before ADR 025 (token without the full
 *  scope) is offered, once, the authorization that lets the applications open without signing in again. */
/** `--app=<slug>` and `--account=<id>` of a command line; null without `--app` or with an invalid slug. */
function appArg(args: string[]): { slug: string; account?: string } | null {
  const v = (n: string) => args.find(a => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const slug = v('app');
  return slug && /^[a-z0-9-]{1,64}$/.test(slug) ? { slug, account: v('account') } : null;
}

/** Opens the application of `--app` in its account (the primary account when unknown). */
function openAppArg(a: { slug: string; account?: string }) {
  const r = (a.account && runtimes.get(a.account)) || primary();
  if (!r) return void openView('wizard');
  log('open-app-arg', { slug: a.slug, account: r.id });
  openApp(r, a.slug);
}

function openApp(r: AccountRuntime, slug: string, url?: string) {
  r.appWindows?.open(slug, url);
  if (r.autoLogin.state() !== 'needs-reauth' || r.config.autoLoginOffered) return;
  const c = config.patchAccount(r.id, { autoLoginOffered: true });
  if (c) r.update(c);
  log('autologin-offered', { account: r.id });
  if (TEST) return; // no modal dialog in the tests (Preferences › Compte is checked instead)
  void dialog.showMessageBox({
    type: 'question', title: 'Twake Desktop NG', buttons: ['Autoriser…', 'Plus tard'], defaultId: 0, cancelId: 1,
    message: withLabel('Ouvrir vos applications Twake sans vous reconnecter ?', r),
    detail: 'Autorisez une fois de plus Twake Desktop NG sur votre espace Twake (un code à 6 chiffres vous sera envoyé par e-mail) : '
      + 'vos applications s\'ouvriront ensuite déjà connectées, ici et dans le navigateur. La synchronisation continue pendant ce temps. '
      + 'Vous pourrez aussi le faire plus tard dans Préférences › Comptes.',
  }).then(x => { if (x.response === 0) openView('wizard', { mode: 'reauth', account: r.id }); });
}

/** macOS: an entry of the menu of the Finder that takes a window (`fp.act`, core/crates/twake-vfs-macos/src/fs.rs). */
function fromFinder(address: string) {
  if (!URL.canParse(address)) return;
  const { pathname: action, searchParams } = new URL(address);
  const { account, conflict, id, type, dir, drive } = Object.fromEntries(searchParams);
  const r = runtimes.get(account);
  log('from-finder', { action, account: r?.id });
  if (!r) return;
  if (action === 'solve') openView('conflict', { account, ...(conflict ? { id: conflict } : {}) });
  else if (id) openApp(r, 'drive', itemUrl(spaceHosts(r.config.url), { id, type, dir, drive }, action === 'share'));
}

/** « Ajouter un compte… » (Q5): the wizard without the welcome and checks steps. */
function addAccount() {
  if (!MULTI_SUPPORTED) {
    void dialog.showMessageBox({ type: 'info', title: 'Twake Desktop NG', message: 'Plusieurs comptes : bientôt sous Windows', detail: 'Cette version ne permet qu\'un compte Twake sous Windows.' });
    return;
  }
  openView('wizard', { mode: 'add' });
}

/** Pending changes of an account, for the removal confirmation (Q5). */
async function pendingOf(r: AccountRuntime): Promise<number> {
  try { return (await r.client.call('status')).pending_ops ?? 0; } catch { return r.hub.status?.pending_ops ?? 0; }
}
const waitingRemoval = new Set<string>();
/** Accounts being removed: their application windows still end their web session (accountUrl). */
const removing = new Set<string>();

/** « Retirer ce compte » / « Déconnecter cet appareil » (Q5, Q16): `sent` waits for the pending changes first, then
 *  removes the account by itself and says so. */
async function removeAccount(r: AccountRuntime, when: 'now' | 'sent') {
  if (when === 'sent') {
    if (waitingRemoval.has(r.id)) return { waiting: true };
    waitingRemoval.add(r.id);
    log('account-removal-waiting', { account: r.id });
    void (async () => {
      while (runtimes.get(r.id) === r && (await pendingOf(r)) > 0) await new Promise(res => setTimeout(res, TEST ? 500 : 5000));
      waitingRemoval.delete(r.id);
      if (runtimes.get(r.id) !== r) return;
      const res = await removeAccount(r, 'now');
      notify({ title: 'Twake Desktop NG', body: `Modifications envoyées : le compte « ${r.config.label} » a été retiré de cet ordinateur.` });
      log('account-removed-after-send', { account: r.id, ...res });
    })();
    return { waiting: true };
  }
  const acc = r.config;
  // Local part first (service, secret store, configuration, files): an app closed during the network part (revocation,
  // end of the web session, up to ~20 s) must not leave the account half removed — e.g. a database of the old space
  // in the historical slot, which the service of the next account there would refuse.
  // The service stops first: it must not refresh the token being revoked.
  const left = await r.service?.uninstall().catch(e => log('service-error', { account: r.id, error: String(e) }));
  const sec = await r.secrets.load().catch(e => { log('secrets-error', { account: r.id, error: String(e) }); return null; });
  await r.secrets.clear().catch(e => log('secrets-error', { account: r.id, error: String(e) }));
  removing.add(r.id);
  await r.stop();
  runtimes.delete(r.id);
  if (!runtimes.size) lastAppWindows = r.appWindows;
  config.removeAccount(r.id);
  windowClasses.forget(id => isAccountWindowId(id, acc.legacy ? undefined : r.id));
  // Its database, cache and empty folder (ADR 034, Q5); the historical slot's directories hold other things too
  // (the accounts/ of the others): only its own files there.
  const local = MANAGED && process.platform === 'linux';
  if (local) {
    const p = r.paths;
    if (acc.legacy) {
      for (const f of ['twake.db', 'twake.db-wal', 'twake.db-shm', 'pending', 'index', 'twake-sync.sock']) fs.rmSync(path.join(p.dataDir, f), { recursive: true, force: true });
      for (const e of (() => { try { return fs.readdirSync(p.cacheDir); } catch { return []; } })()) if (e !== 'accounts') fs.rmSync(path.join(p.cacheDir, e), { recursive: true, force: true });
    } else {
      fs.rmSync(p.dataDir, { recursive: true, force: true });
      fs.rmSync(p.cacheDir, { recursive: true, force: true });
    }
    try { fs.rmdirSync(acc.mountPoint); } catch { /* not empty or already gone: left */ }
  }
  writeMountsIndex();
  appWindowsRetitle();
  log('account-removed', { account: r.id, legacy: acc.legacy });
  if (!runtimes.size) {
    for (const [v, w] of windows) if (v !== 'wizard') w.close();
    openView('wizard');
  } else {
    // Windows bound to this account go back to the primary account.
    for (const [id, args] of windowArgs) if (args.account === r.id) windowArgs.set(id, { ...args, account: primary()!.id });
  }
  broadcastState();
  if (left) {
    const window = windows.get('wizard') ?? windows.get('preferences');
    tellWhatIsLeft({ label: acc.label, folder: left, window, open: () => void opener.openPath(left) });
    log('files-left', { folder: left, told: window ? 'window' : 'notification' });
  }
  // Network part: the device is removed from the account's connected devices, then the web session of the
  // application windows (kept since the wizard, ADR 018) is ended on the server with the application token of a
  // Twake page (P47), and the partition emptied.
  if (sec) {
    try { await revokeClient(acc.url, sec.client_id, sec.registration_access_token); log('oauth-revoked', { url: acc.url }); }
    catch (e) { log('oauth-revoke-failed', { error: String(e) }); }
  }
  const webSession = await r.appWindows?.signOut().catch(e => { log('apps-signout-error', { error: String(e) }); return 'error'; });
  r.forgetApps();
  if ((local || mac) && !acc.legacy) fs.rmSync(r.paths.appsDir, { recursive: true, force: true });
  removing.delete(r.id);
  return { webSession };
}

/** A new account takes the historical slot, which no account holds: a database left there (removal interrupted by an
 *  older version, config.json lost) belongs to no account and its service would refuse the new space. Moved aside
 *  (`orphaned-<date>/`), never deleted: it may hold changes that were never sent. */
function setAsideOrphanedSlot(a: AccountConfig) {
  if (!MANAGED || process.platform !== 'linux') return;
  const dir = accountPaths(a, HOME, USER_DATA).dataDir;
  const names = ['twake.db', 'twake.db-wal', 'twake.db-shm', 'pending', 'index'].filter(f => fs.existsSync(path.join(dir, f)));
  if (!names.length) return;
  const aside = path.join(dir, `orphaned-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  try {
    fs.mkdirSync(aside, { recursive: true, mode: 0o700 });
    for (const f of names) fs.renameSync(path.join(dir, f), path.join(aside, f));
    fs.rmSync(path.join(dir, 'twake-sync.sock'), { force: true });
    log('legacy-slot-orphan-moved', { account: a.id, to: aside, files: names });
  } catch (e) { log('legacy-slot-orphan-failed', { error: String(e) }); }
}

// ---------------------------------------------------------------- application windows (lot 8, one set per account)
/** Linux: per-application window class and desktop entry (src/main/window-class.ts). */
const windowClasses = new WindowClasses({ x11: isX11(argv), log: (event, data) => log(event, { component: 'apps', ...data }) });
/** Office editor windows: the icon of the document's type (Drive's file-type icons, rendered to SVG at build time in
 *  dist/main/office-icons.json, scripts/build-main.mjs), drawn like the applications' icons, and one taskbar / dock
 *  group per type (Windows AppUserModelID, Linux class and hidden desktop entry `app.twake.desktop.ng.office-<ext>`):
 *  grouped with Twake Desktop NG, the documents showed its icon in GNOME's dock and Alt+Tab (Q4). */
let officeIcons: AppIcons | null = null;
let officeIconSources: Record<string, string> | null = null;
const OFFICE_TYPE_NAMES: Record<string, string> = { docx: 'Documents texte', xlsx: 'Tableurs', pptx: 'Présentations' };
async function officeDocIcon(name: string, win: BrowserWindow): Promise<boolean> {
  const ext = /\.(docx|xlsx|pptx)$/i.exec(name)?.[1].toLowerCase();
  if (!ext) return false;
  officeIconSources ??= (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'office-icons.json'), 'utf8')); } catch { return {}; } })();
  const svg = officeIconSources![ext];
  if (!svg) return false;
  officeIcons ??= new AppIcons(path.join(USER_DATA, 'icons'), (event, data) => log(event, { component: 'office', ...data }));
  const icon = await officeIcons.get(`office-${ext}`, `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
  if (!icon || win.isDestroyed()) return false;
  const id = appWindowId(`office-${ext}`);
  if (process.platform === 'win32') {
    win.setIcon(icon.ico);
    win.setAppDetails({ appId: id, appIconPath: icon.ico, appIconIndex: 0 });
  } else {
    win.setIcon(icon.image);
    if (process.platform === 'linux') void windowClasses.apply(win, { id, name: `${OFFICE_TYPE_NAMES[ext]} — Twake`, icon: icon.png, command: launchCommand() });
  }
  return true;
}

/** Command line opening an application of an account (`--app`, `--account`). */
const appCommand = (r: AccountRuntime, slug: string) => [...launchCommand(), `--app=${slug}`, ...(r.config.legacy ? [] : [`--account=${r.id}`])];

function attachAppWindows(r: AccountRuntime) {
  if (r.appWindows) return;
  const icons = new AppIcons(path.join(r.paths.appsDir, 'icons'), (event, data) => log(event, { component: 'apps', account: r.id, ...data }));
  r.appWindows = new AppWindows({
    accountUrl: () => (runtimes.has(r.id) || removing.has(r.id) ? r.config.url : null), userData: r.paths.appsDir, distMain: __dirname,
    partition: r.paths.partition, appIdSuffix: r.config.legacy ? undefined : r.id,
    rpc: (method, params) => r.client.call(method, params as never), serviceConnected: () => r.client.connected, apiFetch: (p, i) => r.deviceFetch(p, i),
    mountPoint: () => (MACOS ? null : (r.config.legacy && process.env.TDESK_MOUNT_POINT) || r.config.mountPoint),
    openOffice: !OFFICE ? undefined : t => { useOfficeAccount(r); office?.open(t).catch(e => { log('office-open-failed', { id: t.id, error: String(e) }); dialog.showErrorBox('Twake Desktop NG', `Impossible d'ouvrir le document : ${(e as Error).message}`); }); },
    opened: dock && ((w, menus) => {
      dock.follow(w);
      w.on('focus', () => menuBar(menus));
      w.on('blur', () => menuBar());
      w.once('closed', () => menuBar());
    }),
    openExternal: u => void openUrl(u), openMain: () => void openMain(r.id), appName: slug => withLabel(r.appName(slug), r),
    accountBand: () => (multi() && runtimes.get(r.id) ? {
      label: r.config.label, color: r.config.color, host: r.config.url.replace(/^https?:\/\//, ''),
      others: accountList().filter(x => x !== r).map(x => ({ id: x.id, label: x.config.label, color: x.config.color })),
    } : null),
    switchAccount: (slug, id) => { const x = runtimes.get(id); if (x) openApp(x, slug); },
    sessionUrl: u => r.autoLogin.signedUrl(u),
    icon: nativeImage.createFromBuffer(iconPng(64)), log: (event, data) => log(event, { component: 'apps', account: r.id, ...data }), test: TEST,
    appIcon: async slug => {
      // The list kept on disk first (offline start), the space otherwise.
      const source = r.appsCache?.list.find(a => a.slug === slug)?.icon ?? (await r.listApps()).apps.find(a => a.slug === slug)?.icon;
      return icons.get(slug, source);
    },
    relaunchArgs: slug => appCommand(r, slug),
    windowClass: (slug, win, id, icon) => void windowClasses.apply(win, { id, name: withLabel(r.appName(slug), r), icon: icon.png, command: appCommand(r, slug) }),
  });
  // The interception is in place before any page of the partition loads (wizard login page included).
  r.appWindows.install();
}
/** The accounts changed (label, colour, added, removed): titles (« Twake Drive — Perso ») and account bands of every
 *  account's windows (the bands list the other accounts). */
function appWindowsRetitle(_r?: AccountRuntime) { for (const x of runtimes.values()) x.appWindows?.retitle(); }

// ---------------------------------------------------------------- OAuth (wizard: first account, added account, re-authorization)
let authView: WebContentsView | undefined;
type AuthMode = 'first' | 'add' | 'reauth';
let authFlow: { url: string; client: OAuthClient; state: string; verifier: string; sender: Electron.WebContents; mode: AuthMode; account?: string; partition: string } | undefined;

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

/** The wizard's mode: its window argument (`add`, `reauth`), else `first`. */
function wizardMode(sender: Electron.WebContents, reauth: boolean): AuthMode {
  if (reauth) return 'reauth';
  return windowArgs.get(sender.id)?.mode === 'add' || runtimes.size > 0 ? 'add' : 'first';
}

async function startAuth(url: string, bounds: Bounds, sender: Electron.WebContents, reauth = false) {
  closeAuthView();
  const mode = wizardMode(sender, reauth);
  let oauthClient: OAuthClient;
  let partition: string;
  let account: string | undefined;
  if (mode === 'reauth') {
    // Re-authorization of this device with the full scope (ADR 025): same OAuth client (same entry in the account's
    // connected devices), new tokens. The current ones keep working meanwhile: the sync is never interrupted.
    const r = runtimes.get(windowArgs.get(sender.id)?.account ?? '') ?? accountList().find(x => sameSpace(x.config.url, url));
    const sec = await r?.secrets.load();
    if (!r || !sec || !sameSpace(sec.instance, url)) throw new Error('Compte introuvable dans le coffre de secrets du système.');
    oauthClient = { client_id: sec.client_id, client_secret: sec.client_secret, registration_access_token: sec.registration_access_token, client_name: r.config.deviceName ?? deviceName(os.hostname()) };
    partition = r.paths.partition;
    account = r.id;
  } else {
    // A space already connected on this computer is refused (Q5).
    const same = accountList().find(x => sameSpace(x.config.url, url));
    if (same) throw new Error(`Ce compte est déjà connecté sur cet ordinateur (« ${same.config.label} »). Indiquez l'adresse d'un autre espace.`);
    oauthClient = await registerClient(url, deviceName(os.hostname()), app.getVersion());
    log('oauth-registered', { url, client_id: oauthClient.client_id });
    // The login page runs in the partition of the NEW account (empty: never the web session of another account).
    const legacy = !config.accounts().some(a => a.legacy);
    partition = accountPaths({ id: accountIdOf(url), legacy }, HOME, USER_DATA).partition;
  }
  const pkce = makePkce();
  const state = crypto.randomBytes(16).toString('hex');
  authFlow = { url, client: oauthClient, state, verifier: pkce.verifier, sender, mode, account, partition };
  // The login page runs in the persistent partition of that account's application windows (ADR 018, S1): the Twake
  // web session cookie opens its applications without a second login. The OAuth token of the device obtained here
  // never reaches those pages (OS secret store, ADR 015).
  const ses = session.fromPartition(partition);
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
  if (flow.mode === 'reauth') return finishReauth(flow, res.code);
  try {
    const tokens = await exchangeCode(flow.url, flow.client, res.code, flow.verifier);
    // The account's own item of the secret store: the other accounts' items are left alone.
    const store = new AccountStore(runner, flow.url);
    await store.save({
      instance: flow.url,
      client_id: flow.client.client_id, client_secret: flow.client.client_secret,
      registration_access_token: flow.client.registration_access_token,
      access_token: tokens.access_token, refresh_token: tokens.refresh_token, scope: tokens.scope,
    });
    const check = await checkAddress(flow.url);
    const entry = newAccount({ url: flow.url, name: check.name, clientId: flow.client.client_id, deviceName: flow.client.client_name }, config.accounts(), HOME);
    if (entry.legacy) setAsideOrphanedSlot(entry);
    config.putAccount(entry);
    const r = createRuntime(entry);
    attachAppWindows(r);
    await r.start();
    windowArgs.set(flow.sender.id, { ...(windowArgs.get(flow.sender.id) ?? {}), account: entry.id });
    log('oauth-done', { url: flow.url, client_id: flow.client.client_id, scope: tokens.scope, keyring: store.backend(), account: entry.id, legacy: entry.legacy, mode: flow.mode });
    sendWizard({ type: 'auth-done', account: { url: entry.url, name: entry.name, clientId: entry.clientId, deviceName: entry.deviceName } });
    // The web session of the wizard's login page opens Drive and Home: prefetched for offline use right away (P56).
    if (!TEST) setTimeout(() => void r.appWindows?.prefetchApps('login'), 5000).unref();
    void r.listApps();
    writeMountsIndex();
    appWindowsRetitle();
    broadcastState();
  } catch (e) {
    log('oauth-error', { error: String(e) });
    sendWizard({ type: 'auth-error', message: (e as Error).message });
  }
}

/** End of a re-authorization (ADR 025): the new tokens replace the old ones in the account's item, same client. The
 *  sync service takes them at its next refused request (it reads the store before refreshing, ADR 015). On any error
 *  the old tokens stay: nothing changes for the sync. */
async function finishReauth(flow: NonNullable<typeof authFlow>, code: string) {
  try {
    const r = runtimes.get(flow.account ?? '');
    if (!r) throw new Error('Compte introuvable.');
    const tokens = await exchangeCode(flow.url, flow.client, code, flow.verifier);
    const old = await r.secrets.load();
    if (!old || old.client_id !== flow.client.client_id) throw new Error('Le compte enregistré a changé pendant l\'autorisation.');
    await r.secrets.save({ ...old, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? old.refresh_token, scope: tokens.scope });
    log('oauth-reauthorized', { url: flow.url, client_id: flow.client.client_id, scope: tokens.scope, account: r.id });
    await r.autoLogin.refresh();
    await r.refreshOfficeToken();
    const c = r.config;
    sendWizard({ type: 'auth-done', account: { url: c.url, name: c.name, clientId: c.clientId, deviceName: c.deviceName } });
  } catch (e) {
    log('oauth-error', { error: String(e), reauth: true });
    sendWizard({ type: 'auth-error', message: (e as Error).message });
  }
}

// ---------------------------------------------------------------- IPC
/** Read methods answered for every account at once in the merged views ('all'); entries carry their `account`. */
const MERGED: Partial<Record<MethodName, (lists: { r: AccountRuntime; v: unknown }[], params?: unknown) => unknown>> = {
  activity: lists => lists.flatMap(({ r, v }) => (v as ActivityEntry[]).map(e => ({ ...e, account: r.id }))).sort((a, b) => b.at - a.at).slice(0, 50),
  'conflicts.list': lists => lists.flatMap(({ r, v }) => (v as Conflict[]).map(c => ({ ...c, account: r.id }))),
  'ops.list': lists => lists.flatMap(({ r, v }) => (v as { account?: string }[]).map(o => ({ ...o, account: r.id }))),
  // Launcher (Q7): the names and texts of every account, best first; each hit carries its account.
  'search.names': (lists, params) => {
    const rs = lists.filter(x => x.v && typeof x.v === 'object' && 'items' in (x.v as object)) as { r: AccountRuntime; v: SearchNamesResult }[];
    const limit = (params as { limit?: number } | undefined)?.limit ?? 40;
    return {
      items: rs.flatMap(({ r, v }) => v.items.map(h => ({ ...h, account: r.id }))).sort((a, b) => b.score - a.score).slice(0, limit),
      total: rs.reduce((n, x) => n + x.v.total, 0), indexed: rs.reduce((n, x) => n + x.v.indexed, 0), took_ms: Math.max(0, ...rs.map(x => x.v.took_ms)),
    };
  },
  'search.query': (lists, params) => {
    const rs = lists.filter(x => x.v && typeof x.v === 'object' && 'items' in (x.v as object)) as { r: AccountRuntime; v: SearchQueryResult }[];
    const limit = (params as { limit?: number } | undefined)?.limit ?? 20;
    return {
      ...(rs[0]?.v ?? {}),
      items: rs.flatMap(({ r, v }) => v.items.map(h => ({ ...h, account: r.id }))).sort((a, b) => b.score - a.score).slice(0, limit),
      name_total: rs.reduce((n, x) => n + x.v.name_total, 0), content_hits: rs.reduce((n, x) => n + x.v.content_hits, 0), took_ms: Math.max(0, ...rs.map(x => x.v.took_ms)),
    };
  },
  'files.query': (lists, params) => {
    const limit = (params as { limit?: number } | undefined)?.limit ?? 20;
    return lists.flatMap(({ r, v }) => (Array.isArray(v) ? v as FilesQueryEntry[] : []).map(f => ({ ...f, account: r.id })))
      .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)).slice(0, limit);
  },
};

function registerIpc() {
  ipcMain.handle(IPC.rpc, async (e, method: MethodName, params: unknown, account?: string): Promise<RpcReply<unknown>> => {
    if (!METHODS.includes(method)) return { ok: false, error: { code: -32601, message: `method not allowed: ${method}` } };
    const acc = account ?? windowAccount(e.sender.id);
    try {
      if (acc === 'all' && MERGED[method]) {
        const lists = await Promise.all(accountList().map(async r => ({ r, v: await r.client.call(method, params as never).catch(() => []) })));
        return { ok: true, result: MERGED[method]!(lists, params) };
      }
      if (acc === 'all' && (method === 'pause' || method === 'resume')) {
        await Promise.all(accountList().map(r => r.client.call(method).catch(() => null)));
        return { ok: true, result: null };
      }
      const r = rt(acc);
      if (!r) return { ok: false, error: { message: 'aucun compte' } };
      return { ok: true, result: await r.client.call(method, params as never) };
    } catch (err) { return { ok: false, error: { code: err instanceof RpcError ? err.code : undefined, message: (err as Error).message } }; }
  });
  ipcMain.handle(IPC.getState, e => uiState(windowArgs.get(e.sender.id), e.sender.id));
  ipcMain.handle(IPC.setConfig, (e, patch: Partial<UiConfig>) => {
    // Fields of the window's account (folder, offline mode) go to that account.
    const acc = windowAccount(e.sender.id);
    const r = acc === 'all' ? undefined : rt(acc);
    const own: Partial<AccountConfig> = {};
    if (patch.mountPoint !== undefined && !MACOS) own.mountPoint = patch.mountPoint; // macOS chooses the folder (`placed`)
    if (patch.offlineMode !== undefined) own.offlineMode = patch.offlineMode;
    if (patch.autoLoginOffered !== undefined) own.autoLoginOffered = patch.autoLoginOffered;
    if (r && Object.keys(own).length) { const c = config.patchAccount(r.id, own); if (c) r.update(c); writeMountsIndex(); }
    const { mountPoint: _m, offlineMode: _o, autoLoginOffered: _x, ...global } = patch;
    const c = config.set(global);
    if ('launchAtLogin' in patch) applyLaunchAtLogin(c.launchAtLogin);
    broadcastState();
    return configFor(acc);
  });
  ipcMain.handle(IPC.action, (e, a: UiAction) => uiAction(a, e.sender));
  // Linux: the folder is a file system of our own, which does not tell its size; its contents are in the cache. A Mac: all is in the user's home.
  ipcMain.handle(IPC.disk, e => { const r = rt(windowAccount(e.sender.id)); return diskInfo((process.platform === 'linux' ? r?.paths.cacheDir : !MACOS && r?.config.mountPoint) || HOME); });
  ipcMain.handle(IPC.net, e => netCheck(rt(windowAccount(e.sender.id))?.config.url));
  ipcMain.handle(IPC.apps, e => listApps(windowAccount(e.sender.id)));
  ipcMain.handle(IPC.wizCheck, async (_e, addr: string) => {
    const r = await checkAddress(addr);
    const same = r.ok && r.url ? accountList().find(x => sameSpace(x.config.url, r.url!)) : undefined;
    return same ? { ok: false, error: `Ce compte est déjà connecté sur cet ordinateur (« ${same.config.label} »). Indiquez l'adresse d'un autre espace.` } : r;
  });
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
  // Step "Emplacement" (added account: "Libellé et dossier"): the account's label and folder, then its service starts
  // on that folder (the next step lists its tree).
  ipcMain.handle(IPC.wizStartService, async (e, mountPoint: string, label?: string) => {
    const r = rt(windowArgs.get(e.sender.id)?.account ?? primary()?.id);
    if (!r) return { ok: false, error: 'aucun compte' };
    const clash = placeConflict(r, mountPoint, label?.trim() || r.config.label);
    if (clash) return { ok: false, error: clash };
    const c = config.patchAccount(r.id, { ...(MACOS ? {} : { mountPoint }), ...(label?.trim() ? { label: label.trim().slice(0, 40) } : {}) });
    if (c) r.update(c);
    writeMountsIndex();
    broadcastState();
    return r.ensureService();
  });
  ipcMain.handle(IPC.wizAccount, e => {
    const r = rt(windowArgs.get(e.sender.id)?.account ?? primary()?.id);
    if (!r) return null;
    const others = accountList().filter(x => x !== r);
    return { id: r.id, label: r.config.label, color: r.config.color, mountPoint: r.config.mountPoint, first: others.length === 0, others: others.map(x => ({ label: x.config.label, url: x.config.url })), proposedLabel: defaultLabel(r.config.url, others.map(x => x.config.label)) };
  });
  ipcMain.handle(IPC.wizFinish, async (e, c: { mountPoint: string; offlineMode: UiConfig['offlineMode']; pinned: string[]; launchAtLogin: boolean }) => {
    const r = rt(windowArgs.get(e.sender.id)?.account ?? primary()?.id);
    if (!r) return;
    const ac = config.patchAccount(r.id, { ...(MACOS ? {} : { mountPoint: c.mountPoint }), offlineMode: c.offlineMode });
    if (ac) r.update(ac);
    config.set({ launchAtLogin: c.launchAtLogin });
    applyLaunchAtLogin(c.launchAtLogin);
    if (MANAGED && (MACOS ? !r.installedOn() : r.installedOn() !== c.mountPoint)) await r.ensureService();
    // The first start does the initial sync of the tree before opening its socket.
    if (MANAGED && !(await r.waitConnected(180000))) log('service-not-connected', { account: r.id });
    // "Tout garder hors ligne" = pin the Drive root; otherwise pin the chosen folders.
    const targets = c.offlineMode === 'keep_all' ? ['/'] : c.pinned;
    for (const p of targets) await r.client.call('pin', { path: p }).catch(err => log('rpc-error', { method: 'pin', path: p, error: String(err) }));
    log('wizard-finished', { account: r.id, offlineMode: c.offlineMode, pinned: targets });
    writeMountsIndex();
    if (runtimes.size === 1) void offerGnomeShortcut('wizard'); // GNOME under Wayland: the launcher's shortcut (P42)
    if (MACOS && !TEST) askForNotifications();
    broadcastState();
  });
}

function applyLaunchAtLogin(enabled: boolean) {
  if (TEST || (MACOS && !app.isPackaged)) return; // never touch the session of the machine running the tests
  try { setLaunchAtLogin(enabled, launchCommand(), o => app.setLoginItemSettings(o)); } catch (e) { log('autostart-failed', { error: String(e) }); }
}

/** Command line that starts this app: the AppImage file, the packaged executable, or (development) Electron
 *  with the app directory. */
function launchCommand(): string[] {
  if (process.env.APPIMAGE) return [process.env.APPIMAGE];
  return app.isPackaged ? [process.execPath] : [process.execPath, '--no-sandbox', app.getAppPath()];
}

// ---------------------------------------------------------------- Twake apps (launcher of the main window)
/** Installed web apps of the window's account ('all': of each account, labelled). */
async function listApps(acc: string | null): Promise<AppsList> {
  if (acc === 'all') {
    // One line per application, one chip per account that has it (Q15), the primary account's address first.
    const lists = await Promise.all(accountList().map(async r => ({ r, l: await r.listApps() })));
    const bySlug = new Map<string, TwakeApp>();
    for (const { r, l } of lists) {
      for (const x of l.apps) {
        const chip = { id: r.id, label: r.config.label, color: r.config.color };
        const known = bySlug.get(x.slug);
        if (known) known.accounts!.push(chip); else bySlug.set(x.slug, { ...x, accounts: [chip] });
      }
    }
    return { apps: [...bySlug.values()], error: lists.find(x => x.l.error)?.l.error };
  }
  const r = rt(acc);
  return r ? r.listApps() : { apps: [] };
}

/** The platform's search (ADR 028 F6, launcher online): `POST /files/search` of the primary account, files found by
 *  their text; null when it cannot answer (offline, search not configured on the platform: 503, older platform: 404,
 *  no right: 403). Short timeout: the local results are already shown, these only add to them. */
async function remoteSearch(q: string): Promise<SearchHit[] | null> {
  // Tests: the platform's answer read from a file (the test stack has no server-side search).
  if (TEST && process.env.TDESK_TEST_REMOTE_SEARCH) return hitsOfServerSearch(JSON.parse(fs.readFileSync(process.env.TDESK_TEST_REMOTE_SEARCH, 'utf8')));
  const r = primary();
  if (!r || r.hub.status?.offline) return null;
  try {
    const res = await r.deviceFetch('/files/search?page%5Blimit%5D=20', { method: 'POST', body: JSON.stringify({ q }), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!res.ok) { log('launcher-remote-search', { status: res.status }); return null; }
    const hits = hitsOfServerSearch(await res.json());
    log('launcher-remote-search', { status: res.status, count: hits.length, content: hits.filter(h => h.match === 'content').length });
    return hits;
  } catch (e) { log('launcher-remote-search', { error: String((e as Error).message ?? e).slice(0, 120) }); return null; }
}

// ---------------------------------------------------------------- launcher (global shortcut, src/main/launcher.ts)
let launcher: Launcher | undefined;
function startLauncher() {
  launcher = new Launcher({
    userData: USER_DATA, preload: path.join(__dirname, 'preload.cjs'), test: TEST, log: (event, data) => log(event, { component: 'launcher', ...data }),
    load: w => { const t = rendererUrl('launcher'); if (t.url) void w.loadURL(t.url); else void w.loadFile(t.file!, { query: t.query }); },
    config: () => configFor(primary()?.id ?? null), setConfig: patch => { config.set(patch); broadcastState(); },
    mountPoint: account => (account ? runtimes.get(account)?.config.mountPoint : undefined) || process.env.TDESK_MOUNT_POINT || primary()?.config.mountPoint || '',
    opener, openFolder, openOffice, openUrl: u => void openUrl(u),
    openApp: (slug, url, account) => { const r = (account && runtimes.get(account)) || primary(); if (r) openApp(r, slug, url); },
    openView: (v, args) => void openView(v, args), uiAction: a => uiAction(a), appUrl: (slug, account) => ((account && runtimes.get(account)) || primary())?.appUrl(slug), launchCommand,
    templates: path.join(__dirname, '..', 'templates'), icon: nativeImage.createFromBuffer(iconPng(64)),
    remoteSearch,
  });
  launcher.register();
  // GNOME under Wayland (P42): an install made before gets the offer of the GNOME shortcut once, at its first start
  // (a new install gets it at the end of the wizard).
  void launcher.applyShortcut().then(() => { if (runtimes.size) void offerGnomeShortcut('start'); });
  // Created hidden once the app is up (a renderer kept ready: shown in a few milliseconds).
  if (LAUNCHER_ARG || TEST) launcher.create(); else setTimeout(() => launcher?.create(), 3000).unref();
}
async function offerGnomeShortcut(reason: 'wizard' | 'start') {
  const result = await launcher?.offerGnome(reason).catch(e => `error: ${String(e)}`);
  log('launcher-gnome-offer', { reason, result });
}

// ---------------------------------------------------------------- lifecycle
if (SINGLE_INSTANCE && !OWN_GUARD && !app.requestSingleInstanceLock()) app.quit();
// Launching the app again (app grid, dock, file manager) opens the « Accueil » (Home window, P37).
app.on('second-instance', (_e, args) => onSecondInstance(args));
function onSecondInstance(args: string[]) {
  if (args.includes('--launcher')) { log('second-instance', { launcher: true }); return void launcher?.toggle('cli'); }
  const files = filesToOpen(args.slice(1));
  if (files.length) { files.forEach(openOffice); return; }
  if (args.includes('--hidden')) return; // autostart entry while already running
  const a = appArg(args);
  if (a) { log('second-instance', { app: a.slug }); return void openAppArg(a); }
  // `--open=<view>` (e.g. panel) is forwarded like at first start; it used to open the main window.
  const open = args.find(a => a.startsWith('--open='))?.slice('--open='.length);
  log('second-instance', open ? { open } : {});
  if (open && Object.hasOwn(SIZES, open)) return void openView(open as ViewName);
  openHome();
}
// macOS: click on the Dock icon (also when windows are open: the Home window comes to the front). macOS also sends
// 'activate' at launch: ignored for a moment after the start (a session autostart with --hidden opens nothing).
// While an account is being connected, the click only brings the wizard back.
let readyAt = 0;
app.on('activate', () => {
  if (!readyAt || Date.now() - readyAt < 3000 || RELAUNCH_X11 || notificationJustClicked()) return;
  log('activate');
  const wizard = windows.get('wizard');
  if (wizard) present(wizard); else openHome();
});
/** What the Finder has asked while the application was starting, null once the accounts are there to answer it. */
let askedAtStart: string[] | null = [];
app.on('open-url', (e, address) => {
  e.preventDefault();
  if (askedAtStart) askedAtStart.push(address); else fromFinder(address);
});
app.on('window-all-closed', () => { /* keep running in the tray */ });

app.whenReady().then(async () => {
  if (RELAUNCH_X11) return; // this process is exiting (see RELAUNCH_X11)
  if ((await instance).role === 'forwarded') return; // handed over to the running instance, exiting
  readyAt = Date.now();
  log('start', { electron: process.versions.electron, version: app.getVersion(), service: SERVICE ?? 'managed', trayMode: TRAY_MODE, syncBin: SYNC_BIN, managed: MANAGED, accounts: config.accounts().map(a => a.id) });
  // SIGTERM (end of the session, systemctl, pkill) and Ctrl+C: quit like "Quitter" does. Electron's own handling
  // ended in a SIGTRAP crash under X11 (Ubuntu's crash report dialog at the next login, seen in the VM). Not before
  // 'ready': Electron sets its own after this file is loaded, and it would replace this one. At the end of the session
  // nobody answers the question of a window (« Les dernières modifications… »): not longer than 10 s.
  if (process.platform !== 'win32') {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { log('signal', { signal: sig }); app.quit(); setTimeout(() => app.exit(), 10_000); });
  }
  if (dock) menuBar();
  if (mac && !TEST && !(await inApplications(log))) return;
  registerIpc();
  for (const a of config.accounts()) createRuntime(a);
  useOfficeAccount(primary());
  if (OFFICE) {
    office = new OfficeManager({
      userData: USER_DATA, appRoot: path.join(__dirname, '..', '..'), distMain: __dirname, account: officeAccount,
      mountPoint: () => process.env.TDESK_MOUNT_POINT || (officeRt ?? primary())?.config.mountPoint || '', collaborative: () => config.get().officeCollaborative !== false,
      userName: () => (officeRt ?? primary())?.config.name || os.userInfo().username, icon: iconPng(64), docIcon: officeDocIcon,
      log: (event, data) => log(event, { component: 'office', ...data }), test: TEST,
    });
    await office.start().catch(e => log('office-start-failed', { error: String(e) }));
  }
  for (const r of accountList()) attachAppWindows(r);
  // Drive and the Home application (« Accueil », P56) usable offline even if never opened online here: prefetched in
  // the background (lot 8), a while after the start, then every 6 hours (one light request per application when its
  // version did not change).
  if (!TEST) {
    setTimeout(() => { for (const r of accountList()) void r.appWindows?.prefetchApps('start'); }, 20_000).unref();
    setInterval(() => { for (const r of accountList()) void r.appWindows?.prefetchApps('periodic'); }, 6 * 3600_000).unref();
  }
  const openedFiles = filesToOpen(argv);
  for (const r of accountList()) await startRuntime(r);
  openedFiles.forEach(openOffice);
  const asked = askedAtStart!;
  askedAtStart = null;
  asked.forEach(fromFinder);
  createTray();
  startLauncher();
  startUpdater({ userData: USER_DATA, channel: config.get().updateChannel, log, enabled: !TEST, closeWindows: closeAppWindows });
  const p = primary();
  void p?.secrets.describe().then(() => broadcastState()).catch(() => {});
  // macOS keeps the login items of the installed app: the user can also remove it in System Settings.
  const login = MACOS && app.isPackaged && !TEST ? app.getLoginItemSettings() : undefined;
  if (!p) void mac?.agent.release(); // the last account was removed, and its end not seen
  else if (login) config.set({ launchAtLogin: login.openAtLogin }); // what the user has chosen in System Settings counts
  else if (config.get().launchAtLogin) applyLaunchAtLogin(true); // keeps the autostart command current
  if (OPEN) openView(OPEN as ViewName, OPEN === 'preferences' && flag('tab') ? { tab: flag('tab') as PrefsTab } : {});
  else if (!p) openView('wizard');
  else if (OPEN_APP) openAppArg(OPEN_APP);
  else if (openedFiles.length || asked.length) { /* "Ouvrir avec Twake Desktop NG", menu of the Finder: only what was asked */ }
  else if (LAUNCHER_ARG) launcher!.show('cli');
  else if (!argv.includes('--hidden') && !login?.wasOpenedAtLogin && !TEST) openHome(); // started by the user (not the session autostart): « Accueil »
  else if (process.platform === 'linux' && !(await hasTrayHost())) {
    // Pure GNOME without the AppIndicator extension: no tray icon, show the main window anyway.
    openMain();
  }
  dock?.settle();
  if (TEST) {
    const byId = (id?: string) => (id ? runtimes.get(id) : primary());
    (globalThis as Record<string, unknown>).__tdesk = {
      openView: (v: ViewName, args?: Record<string, string>) => { openView(v, args); return true; },
      trayMenu: () => lastMenu,
      trayAction: (a: TrayAction, account?: string) => trayAction(a, account),
      mock: (method: string, params?: Record<string, unknown>, account?: string) => byId(account)?.mockHandle(method, params),
      state: (account?: string) => uiState(account ? { account } : {}),
      // Several accounts (ADR 034): ids in order, their views, the last account menu shown (and choosing in it).
      accounts: () => accountViews(),
      accountConfigs: () => config.accounts(),
      lastPick: () => (lastPick ? { title: lastPick.title, accounts: lastPick.accounts } : null),
      pick: (id: string) => { const x = lastPick; const r = runtimes.get(id); lastPick = undefined; return x && r ? x.then(r) : null; },
      // Public view of the stored account (no secret) and where it is stored.
      storedAccount: (account?: string) => byId(account)?.secrets.describe() ?? null,
      // The item of a space in the OS secret store, whether or not an account uses it (removal checks).
      storedAccountAt: (url: string) => new AccountStore(runner, url).describe().catch(e => ({ error: String(e) })),
      serviceState: (account?: string) => byId(account)?.service?.state() ?? 'no binary',
      stopMock: (account?: string) => byId(account)?.stopMock(),
      // Proves the stored token works: lists the Drive root with it (status code only).
      verifyAccount: async (account?: string) => {
        const r = byId(account);
        const sec = await r?.secrets.load();
        if (!r || !sec) return { ok: false, reason: 'no account' };
        const res = await fetch(`${r.config.url}/files/io.cozy.files.root-dir`, { headers: { Authorization: `Bearer ${sec.access_token}`, Accept: 'application/vnd.api+json' } });
        return { ok: res.ok, status: res.status, scope: sec.scope, backend: r.secrets.backend() };
      },
      // Files of userData containing an access or refresh token of any account (must be none).
      filesWithToken: async () => {
        const secs = (await Promise.all(accountList().map(r => r.secrets.load().catch(() => null)))).filter((s): s is NonNullable<typeof s> => !!s);
        if (!secs.length) return null;
        const needles = secs.flatMap(s => [s.access_token, ...(s.refresh_token ? [s.refresh_token] : [])]);
        const found: string[] = [];
        const walk = (d: string) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.isFile()) {
              const s = fs.readFileSync(p, 'latin1');
              if (needles.some(n => s.includes(n))) found.push(p);
            }
          }
        };
        walk(USER_DATA);
        return found;
      },
      userData: USER_DATA,
      office: office?.testHooks(),
      // (a getter: the primary account may come later, from the wizard)
      get apps() { return (primary()?.appWindows ?? lastAppWindows)?.testHooks(); },
      appsOf: (account: string) => runtimes.get(account)?.appWindows?.testHooks(),
      openApp: (slug: string, url?: string, account?: string) => { const r = byId(account); if (r) openApp(r, slug, url); return !!r; },
      // « Accueil » (P37) and « Déconnecter cet appareil » (P47: how the web session was ended).
      openHome: (account?: string) => { openHome(byId(account)); return true; },
      logout: (account?: string) => { const r = byId(account); return r ? removeAccount(r, 'now') : null; },
      removeAccount: (account: string, when: 'now' | 'sent' = 'now') => { const r = runtimes.get(account); return r ? removeAccount(r, when) : null; },
      uiAction: (a: UiAction) => uiAction(a),
      // Automatic sign-in (ADR 025): state, addresses given to the simulated browser, open an address "in the browser".
      autoLogin: (account?: string) => byId(account)?.autoLogin.refresh(),
      externalOpened: () => [...testExternal],
      openUrl: async (u: string) => { await openUrl(u); return true; },
      listApps: (account?: string) => listApps(account ?? primary()?.id ?? null),
      launcher: launcher?.testHooks(),
    };
  }
});

/** The application windows close before the application quits or restarts: their pages may have something to send.
 *  Null: none is open. False: the user keeps one. */
function closeAppWindows(): Promise<boolean> | null {
  const closing = [...runtimes.values()].map(r => r.appWindows?.closeAll()).filter(x => !!x);
  return closing.length ? Promise.all(closing).then(closed => closed.every(Boolean)) : null;
}
app.on('before-quit', e => {
  const closing = closeAppWindows();
  if (closing) {
    e.preventDefault();
    void closing.then(closed => { if (closed) app.quit(); });
    return;
  }
  launcher?.dispose(); office?.dispose(); mac?.agent.stop(); for (const r of runtimes.values()) void r.stop(); log('quit');
});
