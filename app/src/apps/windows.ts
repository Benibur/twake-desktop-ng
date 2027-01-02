// Twake applications in their own windows (lot 8, ADR 018, applications-pwa.md § 3 and § 5).
//  - One window per application of the space (`https://alice-drive.twake.app/`), all in ONE persistent partition
//    (APPS_PARTITION) shared with the wizard's login page: the Twake web session cookie opens every application
//    without a second login. The device's OAuth token (ADR 015, OS secret store) is never given to these pages.
//  - Links: same application → same window; another application of the space → its window; anything else → the
//    default browser. No bridge, no IPC in the pages.
//  - The partition's https requests are intercepted (`protocol.handle('https')`, no local server, port or
//    certificate). Error reports to errors.cozycloud.cc are dropped. Drive window: online, pass-through to the
//    server and copies of the useful answers; offline, answers built by DriveOffline (sync service + copies), and
//    create / upload / rename / move / trash done in the Twake Drive folder (the mount), sent later by the service
//    (other writes refused). Home window (« Accueil », P37, KEPT_APPS): online, copies of its files and of its reads of
//    the space; offline, those copies, read-only (app-offline.ts). WebSockets are not intercepted.
//  - An information band of Twake Desktop NG (separate view above the page, never injected in it) says when the
//    window is offline, when an action waits for the network, and when the network is back (Drive reloads itself,
//    after the service has sent the changes made offline).
//  - Closing a window, loading its page again or quitting asks the page first, as a browser does (`leave`): it has a
//    few seconds to send what was typed last, then the user decides.
//  - Drive window: style rules hide what Drive says of its own desktop client (« Installez Twake Drive pour
//    ordinateur », « Gagnez du temps ! », G.5).
//  - Office documents opened from Drive (`#/onlyoffice/<id>`) open in Twake Desktop NG's editor (src/office).
//  - Automatic sign-in (ADR 025): without a web session in the partition, the window opens the application with a
//    fresh single-use session code (`sessionUrl`, minted by the main process with the device token); a session lost
//    later (expired, ended from the account's settings) sends the page to the space's login page: that redirect is
//    replaced, once a minute at most, by the application address with a new code. The code is never logged nor kept.
//  - Signing out (P47): the web session is ended on the server from a Twake page (its application token), then the
//    partition and the copies are emptied.
import { BaseWindow, BrowserWindow, clipboard, dialog, Menu, nativeImage, net, session, WebContentsView } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { DocsIndex, ResponseCache } from './cache';
import { DriveOffline, fileSource, isWrite, mountFiles, worthKeeping } from './drive-offline';
import { KeptApp, keptPath } from './app-offline';
import type { Notice, OfflineService, PlainRequest, PlainResponse, ServiceItem, ServiceQuery, ServiceSearchHit, SharingResource, WriteAction } from './drive-offline';
import { APP_PACKAGE_MAX_BYTES, appFilesOf, contentTypeOf } from './prefetch';
import { appUrl, classifyNavigation, fileRouteOf, isBlockedHost, slugOfHost, slugOfUrl, spaceHosts } from './hosts';
import { loginRedirectTarget, stripSessionCode } from '../main/oauth';
import type { SpaceHosts } from './hosts';
import type { AppIconFiles } from '../main/app-icons';
import { appWindowId } from '../shared/app-ids';

export const APPS_PARTITION = 'persist:twake-apps';
const BAND_H = 40;
/** Band of the account (ADR 034, Q13 variant A), shown when there are several accounts. */
const ACC_H = 30;
const OFFICE_EXT = /\.(docx|xlsx|pptx)$/i;
/** Drive's banner promoting its desktop client (« Installez Twake Drive pour ordinateur… », link to the download
 *  page), hidden in our Drive window, online and offline (Ben, G.5). The banners container (CSS module class
 *  `banners-…`) is hidden too when it holds nothing else. Same for « Gagnez du temps ! Installez l'outil de
 *  synchronisation… », under a file that Drive cannot show. */
export const DRIVE_CSS = `div[class*="banners-"] > div:has([role="alert"] a[href*="download"]) { display: none !important; }
div[class*="banners-"]:not(:has(> div:not(:has([role="alert"] a[href*="download"])))) { display: none !important; }
[data-testid="no-viewer"] > div:has(> ul a[href*="download"]) { display: none !important; }`;
/** How long the Drive window waits, at network return, for the service to send the changes made offline. */
const SEND_WAIT_MS = 60_000;
/** How long a page has to send what was typed last, when its window closes or loads it again. */
const LEAVE_WAIT_MS = 4000;
const LEAVE = {
  close: { button: 'Fermer quand même', now: 'fermez la fenêtre' },
  reload: { button: 'Recharger quand même', now: 'rechargez la page' },
};
/** How long OnlyOffice is listened to before its page is asked again. */
const DOCUMENT_WAIT_MS = LEAVE_WAIT_MS / 2;
/** In the page of a document: ends once OnlyOffice says that everything is sent. */
const DOCUMENT_SENT = `new Promise(sent => addEventListener('message', e => {
  try { const m = JSON.parse(e.data); if (m.event === 'onDocumentStateChange' && m.data === false) sent(); } catch { /* not a message of the editor */ }
}, { signal: AbortSignal.timeout(${DOCUMENT_WAIT_MS}) }))`;
/** Applications kept read-only for offline use (P37: the Home application, « Accueil » of Twake Desktop NG): last
 *  answers seen online, served again offline, writes refused (app-offline.ts). */
export const KEPT_APPS = ['home'];
/** Applications prefetched in the background so that their first offline opening works (Drive, lot 8; Home, P56). */
export const PREFETCHED_APPS = ['drive', ...KEPT_APPS];
const ACTION_DONE: Record<WriteAction, string> = { mkdir: 'créé', upload: 'ajouté', update: 'remplacé', rename: 'renommé', move: 'déplacé', trash: 'mis à la corbeille' };

export interface AppWindowsDeps {
  accountUrl: () => string | null;
  /** Base directory of the copies (`apps-cache/`): userData, or the account's own directory (ADR 034). */
  userData: string;
  /** Session partition of this account's windows (ADR 034, Q9); default: APPS_PARTITION (first account). */
  partition?: string;
  /** Windows: suffix of the application ids, one group of windows per account in the taskbar (ADR 034). */
  appIdSuffix?: string;
  distMain: string;
  /** Sync service: JSON-RPC call (tree.list, item.info, status) and whether it answers. */
  rpc: (method: 'tree.list' | 'item.info' | 'status' | 'files.query' | 'sharings.list' | 'sharings.get' | 'search.query', params: Record<string, unknown>) => Promise<unknown>;
  /** Request to the space with the device's OAuth token (ADR 015), e.g. `/apps/drive`; never given to a page. */
  apiFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  serviceConnected: () => boolean;
  /** null (macOS): this app does not go into the folder, it would have to ask the user. */
  mountPoint: () => string | null;
  /** Opens a document in the office editor of Twake Desktop NG. Absent (macOS, first version): Drive keeps its own. */
  openOffice?: (t: { path?: string; id?: string }) => void;
  /** A window was made. macOS: its menus go to the menu bar, its icon to the Dock. */
  opened?: (w: BaseWindow, menus: MenuItemConstructorOptions[]) => void;
  openExternal: (url: string) => void;
  /** Automatic sign-in (ADR 025): `url` with a fresh session code, or null when none can be made (narrow token of an
   *  install made before ADR 025, offline…). Absent: never used. */
  sessionUrl?: (url: string) => Promise<string | null>;
  openMain: () => void;
  appName: (slug: string) => string;
  /** Several accounts (ADR 034, Q13 variant A): the account band under the title bar; null with one account. */
  accountBand?: () => AccountBandInfo | null;
  /** « Autre compte » of the band: the same application in another account. */
  switchAccount?: (slug: string, accountId: string) => void;
  icon?: Electron.NativeImage;
  /** Icon of the application (src/main/app-icons.ts), shown instead of `icon` once ready; null: none on the space. */
  appIcon?: (slug: string) => Promise<AppIconFiles | null>;
  /** Windows: command line opening the application (relaunch command of a window pinned to the taskbar). */
  relaunchArgs?: (slug: string) => string[];
  /** Linux: the window's own class and desktop entry (src/main/window-class.ts), once its icon is ready. */
  windowClass?: (slug: string, win: BaseWindow, id: string, icon: AppIconFiles) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  test: boolean;
}

export interface PrefetchResult {
  /** The Drive window can start offline (page kept). */
  done: boolean; version?: string; newVersion?: boolean; files?: number; bytes?: number; skipped?: number; pruned?: number;
  /** Hidden visit: 'ok', why it could not be done, or null (not needed). */
  visited?: string | null; ms?: number; error?: string;
}

export interface AccountBandInfo { label: string; color: string; host: string; others: { id: string; label: string; color: string }[] }

/** The account band: its own view (like the information band), never injected in the page. « Autre compte » links
 *  are navigations to `tdesk-account:<id>`, stopped by the window. */
const ACC_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;font:12.5px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden;color:#1d1d1f}
#b{display:flex;align-items:center;gap:8px;height:100%;padding:0 14px;box-sizing:border-box;border-bottom:1px solid rgba(0,0,0,.12)}
.a{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;color:#fff;font-weight:700;font-size:10px}
.h{color:#666}.sw{margin-left:auto;color:#666;display:inline-flex;gap:6px;align-items:center}
.sw a{display:inline-flex;gap:4px;align-items:center;color:inherit;text-decoration:none;padding:2px 6px;border-radius:99px}.sw a:hover{background:rgba(0,0,0,.06)}</style></head>
<body><div id="b"></div>
<script>window.render=function(s){var b=document.getElementById('b');b.textContent='';if(!s)return;
b.style.background='color-mix(in srgb,'+s.color+' 12%,#fff)';
function acc(l,c){var e=document.createElement('span');e.className='a';e.style.background=c;e.textContent=l.charAt(0).toUpperCase();return e;}
b.appendChild(acc(s.label,s.color));var n=document.createElement('b');n.textContent=s.label;b.appendChild(n);
var h=document.createElement('span');h.className='h';h.textContent=s.host;b.appendChild(h);
if(s.others.length){var w=document.createElement('span');w.className='sw';w.appendChild(document.createTextNode('Autre compte :'));
s.others.forEach(function(o){var a=document.createElement('a');a.href='tdesk-account:'+encodeURIComponent(o.id);a.appendChild(acc(o.label,o.color));a.appendChild(document.createTextNode(o.label));w.appendChild(a);});b.appendChild(w);}};</script></body></html>`;

type BandKind ='hidden' | 'offline' | 'notice' | 'saved' | 'online' | 'updated' | 'needs-network';
interface Band { kind: BandKind; text: string }

const BAND_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;font:14px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}
#b{display:flex;align-items:center;gap:10px;height:100%;padding:0 16px;box-sizing:border-box;border-bottom:1px solid rgba(0,0,0,.12)}
#b[data-k=offline],#b[data-k=needs-network]{background:#fff4e5;color:#663c00}#b[data-k=notice]{background:#fdecea;color:#611a15;font-weight:600}
#b[data-k=online],#b[data-k=updated]{background:#edf7ed;color:#1e4620}#b[data-k=saved]{background:#e8f1fe;color:#0b3d91}
i{flex:none;width:10px;height:10px;border-radius:50%;background:currentColor;opacity:.75}</style></head>
<body><div id="b" data-k="hidden"><i></i><span id="t"></span></div>
<script>window.render=function(s){document.getElementById('b').dataset.k=s.kind;document.getElementById('t').textContent=s.text;}</script></body></html>`;

/** `online`: the space answers, this application alone does not. `neverOpened`: no copy of its page to show offline. */
function needsNetworkPage(name: string, url: string, driveUrl: string | null, o: { online: boolean; neverOpened: boolean }) {
  const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  const why = o.online ? 'Votre espace Twake est joignable, mais pas cette application. La fenêtre se rechargera seule quand elle répondra.'
    : `${o.neverOpened ? 'Cette application n\'a pas encore été ouverte en ligne sur cet ordinateur.' : 'Vous êtes hors ligne.'} La fenêtre se rechargera seule au retour du réseau.`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(name)}</title>
<style>body{font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1d1d1f;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f6f7f9}
main{max-width:460px;text-align:center;padding:24px}h1{font-size:20px;margin:0 0 8px}p{color:#555}a{display:inline-block;margin:6px;padding:8px 16px;border-radius:8px;text-decoration:none;background:#297ef2;color:#fff}a.s{background:#e8edf5;color:#1d1d1f}</style></head>
<body><main data-testid="needs-network"><h1>${esc(name)} ${o.online ? 'ne répond pas' : 'a besoin du réseau'}</h1>
<p>${why}</p>
<a href="${esc(url)}">Réessayer</a>${driveUrl ? `<a class="s" href="${esc(driveUrl)}">Ouvrir Twake Drive${o.online ? '' : ' (disponible hors ligne)'}</a>` : ''}</main></body></html>`;
}

class AppWindow {
  readonly base: BaseWindow;
  readonly view: WebContentsView;
  readonly band: WebContentsView;
  bandState: Band = { kind: 'hidden', text: '' };
  /** Account band (several accounts only). */
  readonly accBand: WebContentsView;
  accState: AccountBandInfo | null = null;
  /** The page shows answers built offline (Drive) or the "needs the network" page: reload when the network is back. */
  servedOffline = false;
  showsNeedsNetwork = false;
  /** Next question to an application that does not answer (`askAgain`). */
  asking: NodeJS.Timeout | null = null;
  /** Changes were made offline in this window (Drive): at network return, reload once the service has sent them. */
  wroteOffline = false;
  /** Last time a lost web session was restored with a session code (at most once a minute: no loop). */
  lastRescue = 0;
  /** Icon shown: the application's own, or Twake Desktop NG's (none on the space, not drawn yet). */
  iconKind: 'app' | 'twake' = 'twake';
  private bandTimer: NodeJS.Timeout | null = null;
  /** The window is closing, or loading its page again: the page may need a moment for that. */
  leaving: Promise<boolean> | null = null;

  constructor(readonly slug: string, readonly home: string, private owner: AppWindows, private d: AppWindowsDeps) {
    const title = d.appName(slug);
    this.base = new BaseWindow({ width: 1280, height: 820, minWidth: 480, minHeight: 360, title, icon: d.icon, show: false, backgroundColor: '#ffffff' });
    const appId = appWindowId(slug, d.appIdSuffix);
    if (process.platform === 'win32') this.base.setAppDetails({ appId });
    void d.appIcon?.(slug).then(icon => { if (icon && !this.base.isDestroyed()) this.setAppIcon(icon, appId); });
    this.band = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true } });
    this.view = new WebContentsView({ webPreferences: {
      partition: d.partition ?? APPS_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false,
      // Drive and the applications kept offline: navigator.onLine forced to true (no bridge, see preload.ts).
      preload: slug === 'drive' || KEPT_APPS.includes(slug) ? path.join(d.distMain, 'apps-preload.cjs') : undefined,
    } });
    this.base.contentView.addChildView(this.view);
    this.base.contentView.addChildView(this.band);
    void this.band.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BAND_PAGE)}`);
    this.accBand = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true } });
    this.base.contentView.addChildView(this.accBand);
    void this.accBand.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(ACC_PAGE)}`);
    this.accBand.webContents.on('will-navigate', (e, url) => {
      e.preventDefault();
      if (url.startsWith('tdesk-account:')) d.switchAccount?.(slug, decodeURIComponent(url.slice('tdesk-account:'.length)));
    });
    this.accBand.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.accBand.webContents.on('did-finish-load', () => this.renderAccount());
    this.accState = d.accountBand?.() ?? null;
    this.layout();
    this.base.on('resize', () => this.layout());
    this.base.setMenu(Menu.buildFromTemplate(this.menus())); // no effect on macOS: one menu bar for the whole app (`opened`)
    this.base.setMenuBarVisibility(true);
    const wc = this.view.webContents;
    wc.on('page-title-updated', () => this.updateTitle());
    wc.on('did-navigate', () => this.updateTitle());
    wc.on('did-navigate-in-page', (_e, url) => {
      this.updateTitle();
      d.log('app-route', { slug, route: (url.split('#')[1] ?? '').split('/').slice(0, 2).join('/') });
      this.owner.checkOfficeRoute(this, url);
    });
    wc.on('will-navigate', e => this.owner.guardNavigation(this, e));
    // Web session lost: the application redirects to the space's login page (ADR 025).
    wc.on('will-redirect', e => { this.owner.restoreSession(this, e); });
    wc.setWindowOpenHandler(({ url }) => this.owner.windowOpen(this, url));
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3: aborted (replaced by another navigation)
      d.log('app-load-failed', { slug, code, desc, host: safeHost(url) });
      // Offline, or a connection error: net error codes -100 to -199 (refused, reset, name not resolved…), which
      // Electron turns into -9 (ERR_UNEXPECTED) for a request that went through our interception.
      if (this.owner.offline || code === -9 || (code <= -100 && code > -200)) void this.owner.noPage(this);
    });
    wc.on('did-finish-load', () => { if (!this.showsNeedsNetwork) this.owner.afterLoad(this); });
    if (slug === 'drive') wc.on('dom-ready', () => { if (/^https:/.test(wc.getURL())) void wc.insertCSS(DRIVE_CSS).catch(() => {}); });
    this.base.on('close', e => { e.preventDefault(); void this.leave('close'); });
    wc.once('destroyed', () => { if (!this.base.isDestroyed()) this.base.destroy(); });
    this.base.on('closed', () => { this.owner.forget(this); if (this.bandTimer) clearTimeout(this.bandTimer); if (!wc.isDestroyed()) wc.close(); if (!this.band.webContents.isDestroyed()) this.band.webContents.close(); if (!this.accBand.webContents.isDestroyed()) this.accBand.webContents.close(); });
  }

  get wc() { return this.view.webContents; }

  /** The application's icon on the window: title bar, taskbar, Alt+Tab. Windows: from the .ico (every size), and as
   *  the relaunch icon of the window's taskbar group (AppUserModelID per application), so that a pinned application
   *  keeps its icon and opens its window again. */
  private setAppIcon(icon: AppIconFiles, appId: string) {
    if (process.platform === 'win32') {
      this.base.setIcon(icon.ico);
      const args = this.d.relaunchArgs?.(this.slug);
      if (args) {
        const quote = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
        this.base.setAppDetails({ appId, appIconPath: icon.ico, appIconIndex: 0, relaunchCommand: args.map(quote).join(' '), relaunchDisplayName: this.d.appName(this.slug) });
      } else this.base.setAppDetails({ appId, appIconPath: icon.ico, appIconIndex: 0 });
    } else {
      this.base.setIcon(icon.image);
      if (process.platform === 'linux') this.d.windowClass?.(this.slug, this.base, appId, icon);
    }
    this.iconKind = 'app';
    this.d.log('app-window-icon', { slug: this.slug });
  }

  layout() {
    const { width, height } = this.base.getContentBounds();
    const ah = this.accState ? ACC_H : 0;
    const bh = this.bandState.kind === 'hidden' ? 0 : BAND_H;
    this.accBand.setBounds({ x: 0, y: 0, width, height: ah });
    this.band.setBounds({ x: 0, y: ah, width, height: bh });
    this.view.setBounds({ x: 0, y: ah + bh, width, height: Math.max(0, height - ah - bh) });
  }

  /** The account band follows the accounts (added, removed, label or colour changed). */
  refreshAccount() {
    this.accState = this.d.accountBand?.() ?? null;
    this.layout();
    this.renderAccount();
  }

  private renderAccount() {
    if (this.accBand.webContents.isDestroyed()) return;
    void this.accBand.webContents.executeJavaScript(`window.render && window.render(${JSON.stringify(this.accState)})`).catch(() => {});
  }

  setBand(b: Band, revertAfterMs = 0) {
    if (this.bandTimer) { clearTimeout(this.bandTimer); this.bandTimer = null; }
    this.bandState = b;
    this.layout();
    void this.band.webContents.executeJavaScript(`window.render && window.render(${JSON.stringify(b)})`).catch(() => {});
    if (revertAfterMs) {
      this.bandTimer = setTimeout(() => { this.bandTimer = null; this.setBand(this.owner.restingBand(this)); }, revertAfterMs);
      this.bandTimer.unref?.();
    }
  }

  updateTitle() {
    const host = safeHost(this.wc.getURL());
    const t = this.d.appName(this.slug);
    // The domain is always visible (security, mock-up): the page title cannot hide it.
    this.base.setTitle(host ? `${t} — ${host}` : t);
  }

  /** Offline, or online with an application that does not answer: `AppWindows.noPage` tells which. */
  showNeedsNetwork() {
    this.showsNeedsNetwork = true;
    const s = this.owner.space();
    const drive = s && this.slug !== 'drive' ? appUrl(s, 'drive') : null;
    const page = needsNetworkPage(this.d.appName(this.slug), this.home, drive, { online: !this.owner.offline, neverOpened: this.owner.neverOpened(this.slug) });
    void this.wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
    this.setBand(this.owner.restingBand(this));
  }

  menus(): MenuItemConstructorOptions[] {
    const wc = () => this.view.webContents;
    const mac = process.platform === 'darwin'; // ⌥← and ⌥→ move from word to word in a text field; « Fenêtre » is the app's
    const navigation: MenuItemConstructorOptions[] = [
      { label: 'Précédent', accelerator: mac ? 'Command+[' : 'Alt+Left', click: () => { if (wc().navigationHistory.canGoBack()) wc().navigationHistory.goBack(); } },
      { label: 'Suivant', accelerator: mac ? 'Command+]' : 'Alt+Right', click: () => { if (wc().navigationHistory.canGoForward()) wc().navigationHistory.goForward(); } },
      { label: 'Recharger', accelerator: 'CmdOrCtrl+R', click: () => void this.leave('reload') },
      { label: 'Accueil de l\'application', click: () => void this.load(this.home) },
    ];
    const address: MenuItemConstructorOptions[] = [
      { label: 'Ouvrir dans le navigateur', click: () => { const u = wc().getURL(); if (/^https:/.test(u)) this.d.openExternal(u); } },
      { label: 'Copier l\'adresse', click: () => clipboard.writeText(wc().getURL()) },
    ];
    if (mac) return [{ label: 'Navigation', submenu: [...navigation, { type: 'separator' }, ...address] }];
    return [
      { label: 'Navigation', submenu: navigation },
      { label: 'Fenêtre', submenu: [
        ...address,
        { type: 'separator' },
        { label: 'Twake Desktop NG', click: () => this.d.openMain() },
        { label: 'Fermer', accelerator: 'CmdOrCtrl+W', click: () => this.base.close() },
      ] },
    ];
  }

  /** Loads an address: the window leaves the "needs the network" page. */
  load(url: string) { this.showsNeedsNetwork = false; return this.wc.loadURL(url); }

  reload() { if (this.showsNeedsNetwork) void this.load(this.home); else this.wc.reload(); }

  front() {
    if (this.base.isMinimized()) this.base.restore();
    this.base.show(); this.base.focus();
  }

  /** Closes the window, or loads its page again, as a browser does: the page may refuse while it has something to send
   *  (what was typed last in OnlyOffice, what was written offline in Notes). It has a few seconds for that, then the user
   *  decides. False: they stay on the page. */
  leave(action: keyof typeof LEAVE): Promise<boolean> {
    return this.leaving ??= this.leaveOnceSent(action).finally(() => { this.leaving = null; });
  }

  private async leaveOnceSent(action: keyof typeof LEAVE): Promise<boolean> {
    const { wc } = this;
    const until = Date.now() + (this.owner.offline ? 0 : LEAVE_WAIT_MS);
    while (!await this.unload(action)) {
      if (Date.now() < until) {
        // OnlyOffice stops sending for a while each time it is asked, but says when it is done.
        const document = !wc.isDestroyed() && fileRouteOf(wc.getURL())?.kind === 'onlyoffice';
        await Promise.race([
          new Promise(r => setTimeout(r, document ? DOCUMENT_WAIT_MS : 300)),
          ...document ? [wc.executeJavaScriptInIsolatedWorld(1004, [{ code: DOCUMENT_SENT }]).catch(() => {})] : [],
        ]);
        continue;
      }
      const lost = await this.askToLose(action);
      this.d.log('app-changes-not-sent', { slug: this.slug, action, lost });
      return lost && this.unload(action, true);
    }
    return true;
  }

  private async askToLose(action: keyof typeof LEAVE): Promise<boolean> {
    const { button, now } = LEAVE[action];
    this.front();
    const { response } = await dialog.showMessageBox(this.base, { type: 'warning', buttons: ['Annuler', button], defaultId: 0, cancelId: 0,
      message: 'Les dernières modifications ne sont pas enregistrées',
      detail: `Elles n'ont pas pu être envoyées à Twake. Si vous ${now} maintenant, elles seront perdues.` });
    return response === 1;
  }

  /** Asks the page once. False: it refused, or did not answer. */
  private unload(action: keyof typeof LEAVE, force = false): Promise<boolean> {
    const { wc } = this;
    return new Promise(done => {
      if (wc.isDestroyed()) { done(true); return; }
      const end = (left: boolean) => {
        clearTimeout(silent);
        wc.off('destroyed', gone); wc.off('did-start-navigation', started); wc.off('will-prevent-unload', refused);
        done(left);
      };
      const silent = setTimeout(end, LEAVE_WAIT_MS, false);
      const gone = () => end(true);
      const started = (e: { isMainFrame: boolean; isSameDocument: boolean }) => { if (action === 'reload' && e.isMainFrame && !e.isSameDocument) end(true); };
      // (its refusal takes a few ms: a new request made meanwhile would be refused with this one)
      const refused = (e: Electron.Event) => { if (force) e.preventDefault(); else setTimeout(end, 100, false); };
      wc.on('destroyed', gone); wc.on('did-start-navigation', started); wc.on('will-prevent-unload', refused);
      if (action === 'close') wc.close({ waitForBeforeUnload: !force }); else this.reload();
    });
  }
}

/** Band of the Drive window offline, where this app does not go into the folder (macOS). */
const IN_FINDER = 'Hors ligne : ouvrez et modifiez vos fichiers dans le Finder. Vos modifications seront envoyées au retour du réseau.';

const safeHost = (u: string) => { try { return new URL(u).protocol === 'https:' ? new URL(u).host : ''; } catch { return ''; } };

export class AppWindows {
  readonly ses: Electron.Session;
  private wins = new Map<string, AppWindow>();
  private drive: DriveOffline | null = null;
  private driveKey = '';
  /** Applications kept read-only offline (KEPT_APPS), per slug, with the space they belong to. */
  private keptApps = new Map<string, { key: string; app: KeptApp }>();
  /** Network state: the service's `status.offline`, or a failed request to the space (no service answer). */
  private svcOffline = false;
  private netDown = false;
  private probeTimer: NodeJS.Timeout | null = null;
  readonly stats = { passed: 0, recorded: 0, blocked: 0, local: 0, officeOpened: 0, reloadsAfterReturn: 0, sessionsRestored: 0 };
  private installed = false;
  get partition(): string { return this.d.partition ?? APPS_PARTITION; }

  constructor(private d: AppWindowsDeps) {
    this.ses = session.fromPartition(this.partition);
  }

  get offline() { return this.svcOffline || this.netDown; }

  /** The account's label changed (ADR 034): titles of the open windows. */
  retitle() { for (const w of this.wins.values()) { w.updateTitle(); w.refreshAccount(); } }

  space(): SpaceHosts | null {
    const u = this.d.accountUrl();
    return u ? spaceHosts(u) : null;
  }

  /** Installs the https interception of the partition (after 'ready', once). An account removed, then connected again
   *  while the app runs, finds its partition with the interception of its former windows: replaced. */
  install() {
    if (this.installed) return;
    this.installed = true;
    if (this.ses.protocol.isProtocolHandled('https')) this.ses.protocol.unhandle('https');
    this.ses.protocol.handle('https', req => this.handle(req));
  }

  private driveOffline(s: SpaceHosts): DriveOffline {
    if (this.drive && this.driveKey === s.origin) return this.drive;
    const dir = path.join(this.d.userData, 'apps-cache', 'drive');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // One cache per space: another account must never see these copies.
    const marker = path.join(dir, 'space.txt');
    try { if (fs.readFileSync(marker, 'utf8') !== s.origin) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } } catch { /* new */ }
    fs.writeFileSync(marker, s.origin, { mode: 0o600 });
    this.driveKey = s.origin;
    this.drive = new DriveOffline({
      space: s, driveOrigin: appUrl(s, 'drive').replace(/\/$/, ''),
      cache: new ResponseCache(dir), docs: new DocsIndex(path.join(dir, 'docs.json')),
      service: this.offlineService(), notice: n => this.notice(n), log: this.d.log,
      ...(this.d.mountPoint() === null ? {} : {
        files: mountFiles(() => this.d.mountPoint() ?? ''),
        thumbnail: async (p, width) => {
          // PNG and JPEG decoders of Chromium (every OS); the content is read from the Twake Drive folder.
          const img = nativeImage.createFromBuffer(await fs.promises.readFile(p));
          if (img.isEmpty()) return null;
          return (img.getSize().width > width ? img.resize({ width, quality: 'good' }) : img).toJPEG(80);
        },
      }),
    });
    return this.drive;
  }

  /** Kept copies of an application of KEPT_APPS (one directory per application, emptied when the space changes). */
  keptApp(s: SpaceHosts, slug: string): KeptApp {
    const hit = this.keptApps.get(slug);
    if (hit && hit.key === s.origin) return hit.app;
    const dir = path.join(this.d.userData, 'apps-cache', slug);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // One cache per space: another account must never see these copies.
    const marker = path.join(dir, 'space.txt');
    try { if (fs.readFileSync(marker, 'utf8') !== s.origin) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } } catch { /* new */ }
    fs.writeFileSync(marker, s.origin, { mode: 0o600 });
    const app = new KeptApp({
      space: s, appOrigin: appUrl(s, slug).replace(/\/$/, ''), cache: new ResponseCache(dir), log: this.d.log,
      notice: () => this.wins.get(slug)?.setBand({ kind: 'notice', text: 'Hors ligne : cette action sera disponible au retour du réseau.' }, 8000),
    });
    this.keptApps.set(slug, { key: s.origin, app });
    return app;
  }

  /** Place of an item in the Twake Drive folder; null when this app does not go into it. */
  private placeOf(it: ServiceItem): string | null {
    const folder = this.d.mountPoint();
    return folder === null ? null : it.local_path || path.join(folder, ...it.path.split('/').filter(Boolean));
  }

  private offlineService(): OfflineService {
    const d = this.d;
    return {
      children: async dirId => {
        if (!d.serviceConnected()) return null;
        try { return await d.rpc('tree.list', { id: dirId, files: true }) as ServiceItem[]; } catch { return null; }
      },
      item: async q => {
        if (!d.serviceConnected()) return null;
        let it: ServiceItem | null;
        try { it = await d.rpc('item.info', q) as ServiceItem; } catch { return null; }
        if (it) it.local_path = this.placeOf(it);
        return it;
      },
      // Streamed from the Twake Drive folder (FUSE, Cloud Files), never read whole in memory.
      content: async it => {
        const p = this.placeOf(it);
        if (p === null) throw new Error('left to the Finder');
        return fileSource(p);
      },
      query: async (q: ServiceQuery) => {
        if (!d.serviceConnected()) return null;
        // A service without files.query (twake-vfs before it adds it): -32601, the kept answers are used.
        try { return await d.rpc('files.query', { ...q }) as ServiceItem[]; } catch { return null; }
      },
      // Sharings kept by the service (P6 b); a service without them (twake-vfs: -32601) or that never read them: the
      // kept answers are used.
      sharings: async filter => {
        if (!d.serviceConnected()) return null;
        try {
          const r = await d.rpc('sharings.list', { filter }) as { sharings: unknown[]; synced_at: number | null };
          return r.synced_at ? r.sharings as SharingResource[] : null;
        } catch { return null; }
      },
      sharing: async id => {
        if (!d.serviceConnected()) return null;
        try { return (await d.rpc('sharings.get', { id }) as { sharing: SharingResource }).sharing; } catch { return null; }
      },
      // The local full-text index (ADR 028); a service without it (-32601): Drive falls back on
      // its own search over the documents.
      search: async (q, limit, from = 0) => {
        if (!d.serviceConnected()) return null;
        try { return (await d.rpc('search.query', { q, limit, snippet_chars: 150, snippet_from: from }) as { items: ServiceSearchHit[] }).items; } catch { return null; }
      },
    };
  }

  // ------------------------------------------------------------ interception
  private async handle(req: GlobalRequest): Promise<GlobalResponse> {
    const u = new URL(req.url);
    if (isBlockedHost(u.host)) { this.stats.blocked++; return new Response(null, { status: 204 }); }
    const s = this.space();
    const slug = s ? slugOfHost(s, u.host) : null;
    const driveOrigin = s ? appUrl(s, 'drive').replace(/\/$/, '') : '';
    // Which application the request belongs to: its own host, or the application that asks the space.
    const initiator = (req as GlobalRequest & { initiatorOrigin?: string }).initiatorOrigin;
    const owner = !s || slug === null ? null : slug !== '' ? slug : initiator ? slugOfUrl(s, `${initiator}/`) : null;
    // Local answers and copies: the Drive application (its pages, or requests it makes to the space), and the
    // applications kept read-only offline (KEPT_APPS).
    const forDrive = owner === 'drive';
    const kept = owner && KEPT_APPS.includes(owner) ? this.keptApp(s!, owner) : null;
    if (forDrive && this.offline) return this.local(s!, req);
    if (kept && this.offline) return this.localKept(kept, owner!, req);
    const keepBody = (forDrive || !!kept) && req.method === 'POST' && /\/_find$/.test(u.pathname);
    const body = keepBody ? await req.clone().text() : '';
    try {
      const res = await this.passThrough(req);
      this.stats.passed++;
      // Tests: what Drive asks online (the e2e checks which views it reads, and how).
      if (forDrive && this.d.test) this.d.log('apps-online-request', { method: req.method, host: u.host, path: u.pathname, search: new URL(stripSessionCode(req.url)).search.slice(0, 300), status: res.status, ...(body ? { body: body.slice(0, 2000) } : {}) });
      // Contents of files (downloads, previews) are never copied: they stream to the page untouched (a large video
      // would otherwise be held whole in memory for nothing). JSON answers about files are kept (documents).
      const contents = /^\/files\/downloads?\//.test(u.pathname)
        || (slug === '' && u.pathname.startsWith('/files/') && !worthKeeping(u.pathname) && !/json/.test(res.headers.get('content-type') ?? ''));
      if (forDrive && res.status === 200 && !contents && (slug === 'drive' || req.method === 'POST' || worthKeeping(u.pathname) || u.pathname.startsWith('/files/'))) {
        const copy = res.clone();
        void copy.arrayBuffer().then(buf => {
          this.driveOffline(s!).record({ method: req.method, url: stripSessionCode(req.url), headers: {}, body }, { status: res.status, headers: res.headers }, Buffer.from(buf));
          this.stats.recorded++;
          if (slug === 'drive' && /javascript/.test(res.headers.get('content-type') ?? '')) this.prefetchReferenced(u.origin, Buffer.from(buf).toString('utf8'));
        }).catch(() => {});
      }
      // Applications kept offline: their files and their reads of the space (never file contents nor credentials).
      if (kept && res.status === 200 && (slug !== '' || keptPath(req.method, u.pathname))) {
        const copy = res.clone();
        void copy.arrayBuffer().then(buf => {
          if (kept.record({ method: req.method, url: stripSessionCode(req.url), headers: {}, body }, { status: res.status, headers: res.headers }, Buffer.from(buf))) this.stats.recorded++;
        }).catch(() => {});
      }
      return res;
    } catch (e) {
      // The page of the application itself, and no copy to show: that says nothing yet of the network.
      if (slug && req.method === 'GET' && this.neverOpened(slug)) {
        this.d.log('apps-network-error', { host: u.host, path: u.pathname, error: String(e) });
        const w = this.wins.get(slug);
        if (!w) throw e; // hidden visit (`visitApp`)
        setImmediate(() => void this.noPage(w));
        return new Response('', { status: 503 });
      }
      if (kept) {
        // Offline before the service noticed it: same as Drive, answered from the copies (writes refused).
        this.d.log('apps-network-error', { host: u.host, path: u.pathname, error: String(e) });
        this.setNetDown(true);
        return this.localKept(kept, owner!, req, body);
      }
      if (!forDrive || slug === null) throw e;
      // The request to the space failed: offline before the service noticed it. Answer locally.
      this.d.log('apps-network-error', { host: u.host, path: u.pathname, error: String(e) });
      this.setNetDown(true);
      // A write may have reached the server before the failure: never replayed locally (no duplicate); Drive shows
      // its error and the action can be done again, offline this time.
      if (isWrite(req.method, u.pathname)) {
        return new Response(JSON.stringify({ errors: [{ status: '503', title: 'Hors ligne', detail: 'Connexion perdue : recommencez l\'action.' }] }),
          { status: 503, headers: { 'content-type': 'application/vnd.api+json', 'access-control-allow-origin': req.headers.get('origin') || driveOrigin, 'access-control-allow-credentials': 'true' } });
      }
      return this.local(s!, req, body);
    }
  }

  /** The request, sent to the network by the partition's own stack (its cookies, its cache, its proxy). Built on
   *  `net.request` rather than `ses.fetch`: a redirect must go back to Chromium for the page's address to follow it
   *  (login → application), and `ses.fetch` either follows it itself (the page keeps the first address) or, with
   *  `redirect: 'manual'`, fails ("Redirect was cancelled", Electron 45). */
  private passThrough(req: GlobalRequest): Promise<GlobalResponse> {
    return new Promise((resolve, reject) => {
      const origin = req.headers.get('origin') ?? undefined;
      const cr = net.request({ method: req.method, url: req.url, session: this.ses, redirect: 'manual', useSessionCookies: true,
        credentials: 'include', bypassCustomProtocolHandlers: true, ...(origin && origin !== 'null' ? { origin } : {}) } as Electron.ClientRequestConstructorOptions);
      req.headers.forEach((v, k) => {
        if (/^(host|content-length|connection|origin|cookie|transfer-encoding)$/i.test(k)) return;
        try { cr.setHeader(k, v); } catch { /* header managed by the network stack */ }
      });
      cr.on('redirect', (status, _method, location) => {
        cr.abort();
        resolve(new Response(null, { status, headers: { location } }));
      });
      cr.on('response', res => {
        // Header values are bytes, and Electron gives text: `Headers` throws on « l’été.pdf » (Content-Disposition).
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const one of ([] as string[]).concat(v)) headers.append(k, Buffer.from(one, 'utf8').toString('latin1'));
        const nullBody = req.method === 'HEAD' || [101, 204, 205, 304].includes(res.statusCode);
        resolve(new Response(nullBody ? null : (Readable.toWeb(res as unknown as Readable) as unknown as ReadableStream), { status: res.statusCode, statusText: res.statusMessage, headers }));
      });
      cr.on('error', reject);
      void (async () => {
        try {
          if (req.body) for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) cr.write(Buffer.from(chunk));
          cr.end();
        } catch (e) { cr.abort(); reject(e); }
      })();
    });
  }

  /** Drive loads some files only when a feature is first used (e.g. the PDF viewer's worker,
   *  `static/resource/….mjs`): the ones its scripts name explicitly are fetched and kept in the background, so that
   *  the feature also works offline when it was never used online. */
  private prefetched = new Set<string>();
  private prefetchQueue: string[] = [];
  private prefetchReferenced(origin: string, js: string) {
    for (const m of js.matchAll(/["'`/](static\/(?:resource|js|css|media)\/[\w./-]+?\.(?:m?js|css|wasm|json))["'`]/g)) {
      const url = `${origin}/${m[1]}`;
      if (this.prefetched.has(url)) continue;
      this.prefetched.add(url);
      if (this.drive?.cache.get('GET', url)) continue;
      this.prefetchQueue.push(url);
    }
    if (this.prefetchQueue.length && !this.draining) void this.drainPrefetch();
  }
  private draining = false;
  private async drainPrefetch() {
    this.draining = true;
    while (this.prefetchQueue.length && !this.offline) {
      const url = this.prefetchQueue[0];
      try {
        const res = await this.passThrough(new Request(url));
        const s = this.space();
        if (res.status === 200 && s) {
          const buf = Buffer.from(await res.arrayBuffer());
          this.driveOffline(s).record({ method: 'GET', url, headers: {}, body: '' }, { status: 200, headers: res.headers }, buf);
          this.d.log('apps-prefetched', { path: new URL(url).pathname, bytes: buf.length });
        }
      } catch (e) { this.d.log('apps-prefetch-failed', { url, error: String(e) }); }
      this.prefetchQueue.shift();
    }
    this.draining = false;
  }

  // ------------------------------------------------------------ prefetch: Drive and Home usable offline without a first visit
  private prefetching = new Map<string, Promise<PrefetchResult>>();
  private prefetchingAll: Promise<Record<string, PrefetchResult>> | null = null;

  /** Background prefetch of every application usable offline: Drive, then the Home application (« Accueil », P56),
   *  one after the other (never two hidden visits at once). At start, after the login, at network return, every 6 h. */
  prefetchApps(reason: string): Promise<Record<string, PrefetchResult>> {
    this.prefetchingAll ??= (async () => {
      const out: Record<string, PrefetchResult> = {};
      for (const slug of PREFETCHED_APPS) out[slug] = await this.prefetchApp(slug, reason);
      return out;
    })().finally(() => { this.prefetchingAll = null; });
    return this.prefetchingAll;
  }

  /** Prepares the Drive window for offline use in the background, while online (at start, after the login, at
   *  network return): the files of the current version of Drive (its package, bounded), then, if the page is not
   *  kept yet or the version changed, a hidden visit of Drive with the web session (the page rendered by the
   *  platform and the first answers it needs: settings, applications, sharings, recent files, favourites…). Nothing
   *  is done when the kept version is the current one. */
  prefetchDrive(reason: string): Promise<PrefetchResult> { return this.prefetchApp('drive', reason); }

  /** Same for one application of PREFETCHED_APPS: Drive (its offline answers, drive-offline.ts) or an application
   *  kept read-only (KEPT_APPS: the Home application, P56); same package, same marker, same hidden visit. */
  prefetchApp(slug: string, reason: string): Promise<PrefetchResult> {
    let p = this.prefetching.get(slug);
    if (!p) {
      p = this.doPrefetch(slug, reason)
        .catch(e => { this.d.log('apps-prefetch-failed', { slug, reason, error: String(e) }); return { done: false, error: String(e) }; })
        .finally(() => { this.prefetching.delete(slug); });
      this.prefetching.set(slug, p);
    }
    return p;
  }

  private async doPrefetch(slug: string, reason: string): Promise<PrefetchResult> {
    const s = this.space();
    if (!s || this.offline || !this.d.apiFetch) return { done: false, error: !s ? 'no account' : this.offline ? 'offline' : 'no API access' };
    const t0 = Date.now();
    // Where the copies go: Drive's offline cache, or the kept copies of the application (same ResponseCache).
    const target: { cache: ResponseCache; hasShell: () => boolean } = slug === 'drive' ? this.driveOffline(s) : this.keptApp(s, slug);
    const origin = appUrl(s, slug).replace(/\/$/, '');
    const markerFile = path.join(target.cache.dir, 'prefetch.json');
    let marker: { version?: string; files?: number; bytes?: number; at?: number } = {};
    try { marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { /* first time */ }
    const r = await this.d.apiFetch(`/apps/${slug}`);
    if (!r.ok) throw new Error(`GET /apps/${slug}: HTTP ${r.status}`);
    const version = String(((await r.json()) as { data?: { attributes?: { version?: string } } }).data?.attributes?.version ?? '');
    if (!version) throw new Error(`no version for ${slug}`);
    const newVersion = marker.version !== version;
    let files = marker.files ?? 0, bytes = marker.bytes ?? 0, skipped = 0;
    const kept = new Set<string>();
    if (newVersion) {
      // The package: a redirect to the registry (public address, no token sent there), or the archive itself.
      let res = await this.d.apiFetch(`/apps/${slug}/download/${encodeURIComponent(version)}`, { redirect: 'manual' });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) res = await fetch(new URL(loc, s.origin), { signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`${slug} package: HTTP ${res.status}`);
      const announced = Number(res.headers.get('content-length') ?? 0);
      if (announced > APP_PACKAGE_MAX_BYTES) throw new Error(`${slug} package too large (${announced} bytes)`);
      const pkg = Buffer.from(await res.arrayBuffer());
      if (pkg.length > APP_PACKAGE_MAX_BYTES) throw new Error(`${slug} package too large (${pkg.length} bytes)`);
      const r2 = appFilesOf(pkg);
      for (const f of r2.files) {
        const url = `${origin}/${f.path}`;
        target.cache.put('GET', url, '', { status: 200, headers: { 'content-type': contentTypeOf(f.path) } }, f.data);
        kept.add(url);
      }
      ({ bytes, skipped } = r2);
      files = r2.files.length;
    }
    // The page and the first answers: by a hidden visit, unless the application's window is open (it keeps them itself).
    let visited: string | null = null;
    if ((newVersion || !target.hasShell()) && !this.wins.get(slug)) visited = await this.visitApp(s, slug);
    // Files of an older version: removed once the new page is kept (until then, the old page still needs them).
    let pruned = 0;
    if (newVersion && (visited === 'ok' || this.wins.get(slug))) {
      pruned = target.cache.prune(u => u.startsWith(`${origin}/`) && /^\/(static|assets|favicons)\//.test(new URL(u).pathname) && !kept.has(u.split('?')[0]));
    }
    const done = target.hasShell();
    if (done || newVersion) fs.writeFileSync(markerFile, JSON.stringify({ version, files, bytes, at: Date.now(), shell: done }), { mode: 0o600 });
    const result: PrefetchResult = { done, version, newVersion, files, bytes, skipped, pruned, visited, ms: Date.now() - t0 };
    this.d.log('apps-prefetch', { slug, reason, ...result });
    return result;
  }

  /** Hidden visit of an application (same partition, so the same web session, interception and copies as the
   *  window): the page, then, for Drive, its main views, so that their answers are kept. 'ok', or why it could not
   *  be done. Home (P56): its page and what it reads at start (applications, settings, wallpaper…). */
  private async visitApp(s: SpaceHosts, slug: string): Promise<string> {
    const home = appUrl(s, slug);
    const w = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
      partition: this.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      preload: path.join(this.d.distMain, 'apps-preload.cjs') } });
    const wc = w.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    try {
      await wc.loadURL(await this.entryUrl(s, home)).catch(() => { /* checked below */ });
      if (!wc.getURL().startsWith(home)) return wc.getURL().includes('/auth/login') ? 'no web session' : 'not loaded';
      await new Promise(r => setTimeout(r, slug === 'drive' ? 5000 : 8000));
      if (slug !== 'drive') return this.offline || w.isDestroyed() ? 'interrupted' : 'ok';
      for (const v of ['recent', 'sharings', 'favorites', 'folder']) {
        if (this.offline || w.isDestroyed()) return 'interrupted';
        await wc.executeJavaScript(`location.hash = '#/${v}'; true`).catch(() => {});
        await new Promise(r => setTimeout(r, 2500));
      }
      return 'ok';
    } finally { if (!w.isDestroyed()) w.destroy(); }
  }

  private async local(s: SpaceHosts, req: GlobalRequest, body?: string): Promise<GlobalResponse> {
    const drive = this.driveOffline(s);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const u = new URL(req.url);
    // Uploads (new file, new version) are streamed to the Twake Drive folder: the body is never held in memory.
    const upload = (req.method === 'POST' && /^\/files\/[^/]*$/.test(u.pathname) && u.searchParams.get('Type') === 'file')
      || (req.method === 'PUT' && /^\/files\/[^/_][^/]*$/.test(u.pathname));
    const stream = upload && body === undefined && req.body ? Readable.fromWeb(req.body as unknown as import('node:stream/web').ReadableStream) : undefined;
    const raw = stream || body !== undefined || req.method === 'GET' || req.method === 'HEAD' ? null : Buffer.from(await req.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const plain: PlainRequest = { method: req.method, url: req.url, headers, body: body ?? (raw && raw.length < 1 << 20 ? raw.toString('utf8') : ''), raw: raw ?? undefined, stream };
    // Drive never opened online on this computer: no application shell to show.
    if (u.origin === appUrl(s, 'drive').replace(/\/$/, '') && req.method === 'GET' && !drive.hasShell()) {
      const w = this.wins.get('drive');
      if (w) setImmediate(() => void this.noPage(w));
      return new Response('', { status: 503 });
    }
    const r: PlainResponse = await drive.respond(plain);
    this.stats.local++;
    this.d.log('drive-offline-answer', { method: req.method, host: u.host, path: u.pathname, status: r.status });
    const w = this.wins.get('drive');
    if (w && !w.servedOffline) { w.servedOffline = true; if (w.bandState.kind === 'hidden') w.setBand(this.restingBand(w)); }
    // A request body nobody read (refused upload): dropped without reading it (Electron would load it whole).
    if (stream && !stream.readableEnded) stream.destroy();
    const out = r.status === 204 || req.method === 'HEAD' ? null
      : typeof r.body === 'string' ? r.body
        : Buffer.isBuffer(r.body) ? new Uint8Array(r.body)
          : Readable.toWeb(r.body) as unknown as ReadableStream;
    return new Response(out, { status: r.status, headers: r.headers });
  }

  /** Offline answer for an application kept read-only (KEPT_APPS): its last copies, writes refused. */
  private async localKept(kept: KeptApp, slug: string, req: GlobalRequest, body?: string): Promise<GlobalResponse> {
    const u = new URL(req.url);
    const w = this.wins.get(slug);
    // Never opened online on this computer: no page to show.
    if (u.origin === kept.origin && req.method === 'GET' && !kept.hasShell()) {
      if (w) setImmediate(() => void this.noPage(w));
      return new Response('', { status: 503 });
    }
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const text = body ?? (req.method === 'POST' ? await req.text().catch(() => '') : '');
    const r = kept.respond({ method: req.method, url: req.url, headers, body: text });
    this.stats.local++;
    this.d.log('app-offline-answer', { slug, method: req.method, host: u.host, path: u.pathname, status: r.status });
    if (w && !w.servedOffline) { w.servedOffline = true; if (w.bandState.kind === 'hidden') w.setBand(this.restingBand(w)); }
    const out = r.status === 204 || req.method === 'HEAD' ? null : typeof r.body === 'string' ? r.body : new Uint8Array(r.body as Buffer);
    return new Response(out, { status: r.status, headers: r.headers });
  }

  private notice(n: Notice) {
    const w = this.wins.get('drive');
    if (!w) return;
    if (this.d.mountPoint() === null) {
      w.setBand({ kind: 'notice', text: IN_FINDER }, 8000);
    } else if (n.kind === 'write-refused') {
      w.setBand({ kind: 'notice', text: 'Hors ligne : cette action sera disponible au retour du réseau (créer, importer, renommer, déplacer et supprimer restent possibles).' }, 8000);
    } else if (n.kind === 'written') {
      w.wroteOffline = true;
      w.setBand({ kind: 'saved', text: `Hors ligne : « ${n.name} » ${ACTION_DONE[n.action]} sur cet ordinateur, envoyé au retour du réseau.` }, 5000);
    } else if (n.kind === 'write-failed') {
      if (n.status !== 409) w.setBand({ kind: 'notice', text: `Hors ligne : « ${n.name} » n'a pas pu être ${ACTION_DONE[n.action]}${n.status === 403 ? ' (lecture seule)' : ''}.` }, 8000);
    } else {
      w.setBand({ kind: 'notice', text: `« ${n.name} » n'est pas disponible hors ligne : il n'a pas encore été téléchargé sur cet ordinateur.` }, 8000);
    }
  }

  restingBand(w: AppWindow): Band {
    if (!this.offline) {
      return w.showsNeedsNetwork ? { kind: 'needs-network', text: `${this.d.appName(w.slug)} ne répond pas. La fenêtre se rechargera seule quand l'application répondra.` }
        : { kind: 'hidden', text: '' };
    }
    if (w.slug === 'drive' && !w.showsNeedsNetwork) {
      return { kind: 'offline', text: this.d.mountPoint() === null ? IN_FINDER
        : 'Hors ligne : Twake Drive affiche les fichiers de cet ordinateur. Vos modifications seront envoyées au retour du réseau.' };
    }
    if (KEPT_APPS.includes(w.slug) && !w.showsNeedsNetwork) {
      return { kind: 'offline', text: `Hors ligne : ${this.d.appName(w.slug)} affiche les dernières informations vues en ligne, en lecture seule. Il se mettra à jour au retour du réseau.` };
    }
    return { kind: 'needs-network', text: `Hors ligne : ${this.d.appName(w.slug)} a besoin du réseau. La fenêtre se rechargera seule au retour du réseau.` };
  }

  // ------------------------------------------------------------ network state
  /** Status of the sync service (event `status`): its fast offline detection (lot 5) drives the windows. */
  setServiceOffline(offline: boolean) {
    if (offline === this.svcOffline) return;
    const was = this.offline;
    this.svcOffline = offline;
    if (!offline) this.netDown = false;
    this.changed(was);
  }

  private setNetDown(down: boolean) {
    if (down === this.netDown) return;
    const was = this.offline;
    this.netDown = down;
    this.changed(was);
  }

  private changed(was: boolean) {
    const now = this.offline;
    if (was === now) return;
    this.d.log('apps-network', { offline: now, service: this.svcOffline, netDown: this.netDown });
    if (now) {
      for (const w of this.wins.values()) if (w.showsNeedsNetwork) w.showNeedsNetwork(); else w.setBand(this.restingBand(w));
      this.startProbe();
    } else {
      this.stopProbe();
      for (const w of this.wins.values()) this.networkBack(w);
      // A new version of Drive may have been installed meanwhile (one light request when it was not).
      if (!this.d.test) setTimeout(() => { if (!this.offline) void this.prefetchApps('network-back'); }, 30_000).unref?.();
    }
  }

  /** Without an answer from the service, a light request to the space tells when the network is back. */
  private startProbe() {
    if (this.probeTimer) return;
    this.probeTimer = setInterval(() => {
      if (this.svcOffline && this.d.serviceConnected()) return; // the service says when it is back
      const s = this.space();
      if (!s || !this.netDown) return;
      void this.ses.fetch(`${s.origin}/version`, { bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(4000) } as RequestInit)
        .then(r => { if (r.ok) this.setNetDown(false); }).catch(() => {});
    }, 5000);
    this.probeTimer.unref?.();
  }

  private stopProbe() { if (this.probeTimer) clearInterval(this.probeTimer); this.probeTimer = null; }

  private answers(url: string, ms: number): Promise<boolean> {
    return this.ses.fetch(url, { bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(ms) } as RequestInit).then(r => r.status < 500, () => false);
  }

  /** An application usable offline whose page was never loaded on this computer: no copy of it to show. */
  neverOpened(slug: string): boolean {
    const s = this.space();
    return !!s && (slug === 'drive' ? !this.driveOffline(s).hasShell() : KEPT_APPS.includes(slug) && !this.keptApp(s, slug).hasShell());
  }

  /** The page of a window could not be loaded, and there is no copy to show: the network is down, or this application
   *  alone does not answer (its address, its certificate…). Its space tells which. */
  async noPage(w: AppWindow) {
    const s = this.space();
    if (!s) return;
    w.showsNeedsNetwork = true;
    if (!this.offline && !await this.answers(`${s.origin}/version`, 2000)) { this.setNetDown(true); return; } // `changed` tells every window
    if (w.base.isDestroyed() || !w.showsNeedsNetwork) return; // closed, or loaded again meanwhile
    w.showNeedsNetwork();
    if (!this.offline) this.askAgain(w);
  }

  /** The application is asked again, less and less often, and its window loaded once it answers. */
  private askAgain(w: AppWindow, ms = 5000) {
    if (w.asking) clearTimeout(w.asking);
    w.asking = setTimeout(() => {
      const left = () => w.base.isDestroyed() || !w.showsNeedsNetwork || this.offline;
      if (left()) return;
      void this.answers(w.home, 4000).then(yes => { if (left()) return; if (yes) w.reload(); else this.askAgain(w, Math.min(2 * ms, 60_000)); });
    }, ms);
    w.asking.unref?.();
  }

  /** Network back: information, then reload of the windows that showed offline content (fresh application token,
   *  realtime, server state). */
  private networkBack(w: AppWindow) {
    if (!w.servedOffline && !w.showsNeedsNetwork) { w.setBand({ kind: 'hidden', text: '' }); return; }
    const name = this.d.appName(w.slug);
    const wrote = w.wroteOffline;
    w.setBand({ kind: 'online', text: wrote ? `Connexion rétablie : envoi des modifications faites hors ligne, puis ${name} se met à jour…`
      : `Connexion rétablie : ${name} se met à jour…` });
    this.d.log('apps-reload-after-network', { slug: w.slug, wroteOffline: wrote });
    void (async () => {
      await new Promise(r => setTimeout(r, 1500));
      // Changes made offline in the page: reload once the service has sent them, so that the page shows them with
      // their server ids (no `tmp-…` id left in the page, no item missing for a moment).
      if (wrote) {
        const t0 = Date.now();
        const sent = await this.queueSent(SEND_WAIT_MS);
        this.d.log('apps-offline-changes-sent', { slug: w.slug, sent, ms: Date.now() - t0 });
      }
      if (w.base.isDestroyed() || this.offline) return;
      w.servedOffline = false;
      w.wroteOffline = false;
      w.reload();
      this.stats.reloadsAfterReturn++;
      w.wc.once('did-finish-load', () => { if (!this.offline && !w.showsNeedsNetwork) w.setBand({ kind: 'updated', text: `Connexion rétablie : ${name} est à jour.` }, 5000); });
    })();
  }

  /** Waits until the service's queue is empty (`status.pending_ops`), at most `ms`. */
  private async queueSent(ms: number): Promise<boolean> {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (this.offline || !this.d.serviceConnected()) return false;
      const st = await this.d.rpc('status', {}).catch(() => null) as { pending_ops?: number; offline?: boolean } | null;
      if (st && !st.offline && st.pending_ops === 0) return true;
      await new Promise(r => setTimeout(r, 500));
    }
    return false;
  }

  afterLoad(w: AppWindow) {
    if (w.bandState.kind === 'needs-network' && !this.offline) w.setBand({ kind: 'hidden', text: '' });
  }

  // ------------------------------------------------------------ windows
  open(slug: string, url?: string): BaseWindow | null {
    const s = this.space();
    if (!s) return null;
    this.install();
    const home = appUrl(s, slug);
    const target = url && slugOfHost(s, safeHost(url)) === slug ? url : home;
    const existing = this.wins.get(slug);
    if (existing?.leaving) { existing.front(); void existing.leaving.then(() => this.open(slug, url)); return null; }
    if (existing && !existing.base.isDestroyed()) {
      if (url) void this.entryUrl(s, target).then(u => existing.load(u)).catch(() => { /* did-fail-load handles it */ });
      existing.front();
      return existing.base;
    }
    const w = new AppWindow(slug, home, this, this.d);
    this.wins.set(slug, w);
    this.d.opened?.(w.base, w.menus());
    w.base.show();
    w.setBand(this.restingBand(w));
    this.d.log('app-window-open', { slug });
    if (this.offline && slug !== 'drive' && !(KEPT_APPS.includes(slug) && this.keptApp(s, slug).hasShell())) w.showNeedsNetwork();
    else void this.entryUrl(s, target).then(u => w.wc.loadURL(u)).catch(() => { /* did-fail-load handles it */ });
    return w.base;
  }

  // ------------------------------------------------------------ automatic sign-in (ADR 025)
  /** Whether the partition holds a web session cookie of the space (`sess-<instance>` on the parent domain in flat
   *  mode, `cozysessid` otherwise). It may have expired on the server: `restoreSession` handles that case. */
  async hasWebSession(s: SpaceHosts): Promise<boolean> {
    const domain = s.rest.replace(/:\d+$/, '');
    const cookies = await this.ses.cookies.get({ domain }).catch(() => []);
    return cookies.some(c => c.name.startsWith('sess-') || c.name === 'cozysessid');
  }

  /** Address to load: `target` itself while a web session exists, otherwise `target` with a fresh session code. */
  private async entryUrl(s: SpaceHosts, target: string): Promise<string> {
    if (!this.d.sessionUrl || this.offline || await this.hasWebSession(s)) return target;
    return (await this.d.sessionUrl(target).catch(() => null)) ?? target;
  }

  /** A redirect of an application window to the space's login page (web session expired or ended): replaced by the
   *  application address with a fresh session code, at most once a minute per window (if the code does not open a
   *  session, the login page shows, as before ADR 025). */
  restoreSession(w: AppWindow, e: Electron.Event & { url: string }): boolean {
    const s = this.space();
    if (!s || !this.d.sessionUrl) return false;
    const back = loginRedirectTarget(e.url, s.origin, u => !!slugOfUrl(s, u));
    if (!back || Date.now() - w.lastRescue < 60_000) return false;
    w.lastRescue = Date.now();
    e.preventDefault();
    void (async () => {
      const signed = await this.d.sessionUrl!(back).catch(() => null);
      this.stats.sessionsRestored += signed ? 1 : 0;
      this.d.log(signed ? 'app-session-restored' : 'app-session-not-restored', { slug: w.slug });
      if (!w.wc.isDestroyed()) void w.wc.loadURL(signed ?? e.url).catch(() => { /* did-fail-load handles it */ });
    })();
    return true;
  }

  forget(w: AppWindow) { if (this.wins.get(w.slug) === w) this.wins.delete(w.slug); }

  get(slug: string) { return this.wins.get(slug); }

  /** Before the application quits: null when no window is open, false when the user keeps one. */
  closeAll(): Promise<boolean> | null {
    const open = [...this.wins.values()];
    return open.length ? Promise.all(open.map(w => w.leave('close'))).then(closed => closed.every(Boolean)) : null;
  }

  guardNavigation(w: AppWindow, e: Electron.Event<Electron.WebContentsWillNavigateEventParams>) {
    const s = this.space();
    if (!s) { e.preventDefault(); return; }
    // The page itself sends the user to the login page (401 of its own token): same as a redirect (ADR 025).
    if (this.restoreSession(w, e)) return;
    // A foreign login page reached by a redirect of the space (OIDC): its own navigations stay in the window.
    const current = w.wc.getURL();
    if (/^https:/.test(current) && slugOfHost(s, safeHost(current)) === null && /^https:/.test(e.url)) return;
    const t = classifyNavigation(s, w.slug, e.url);
    if (t.kind === 'same') {
      // « Réessayer » leaves the "needs the network" page; « Ouvrir Twake Drive » opens another window, this one stays on it.
      w.showsNeedsNetwork = false;
      if (fileRouteOf(e.url)) this.checkOfficeRoute(w, e.url, e);
      return;
    }
    e.preventDefault();
    if (t.kind === 'app') this.open(t.slug, e.url);
    else this.external(e.url);
  }

  windowOpen(w: AppWindow, url: string): { action: 'deny' } {
    const s = this.space();
    if (!s) return { action: 'deny' };
    // Ctrl+click on an Office document in Drive: a new tab on the editor route → our editor.
    if (this.d.openOffice && fileRouteOf(url)?.kind === 'onlyoffice' && slugOfHost(s, safeHost(url)) === 'drive') { this.checkOfficeRoute(w, url, { preventDefault: () => {} } as Electron.Event); return { action: 'deny' }; }
    const t = classifyNavigation(s, w.slug, url);
    const slug = slugOfHost(s, safeHost(url));
    if (slug) this.open(slug, url);
    else if (t.kind === 'external' || slug === '') this.external(url);
    return { action: 'deny' };
  }

  private external(url: string) {
    if (!/^(https?:|mailto:|tel:)/.test(url)) { this.d.log('app-link-dropped', { scheme: url.split(':')[0] }); return; }
    this.d.log('app-link-external', { host: safeHost(url) || url.split(':')[0] });
    this.d.openExternal(url);
  }

  /** Drive route that opens an Office document (its web editor, or its viewer) → Twake Desktop NG's editor; the
   *  Drive window goes back to where it was. Other files, and other formats (odt…), stay in Drive. */
  checkOfficeRoute(w: AppWindow, url: string, e?: Electron.Event) {
    const { openOffice } = this.d;
    if (w.slug !== 'drive' || !openOffice) return;
    const r = fileRouteOf(url);
    if (!r) return;
    const known = this.drive?.docs.get(r.id)?.attributes.name as string | undefined;
    // A full navigation must be stopped now; the decision below is asynchronous.
    if (e && (r.kind === 'onlyoffice' || (known && OFFICE_EXT.test(known)))) e.preventDefault();
    void (async () => {
      type Info = ServiceItem & { local_path?: string };
      const item: Info | null = this.d.serviceConnected() ? (await this.d.rpc('item.info', { id: r.id }).catch(() => null)) as Info | null : null;
      const name = item?.name ?? known;
      const office = name ? OFFICE_EXT.test(name) : r.kind === 'onlyoffice';
      if (!office) { if (e && r.kind === 'onlyoffice') void w.wc.loadURL(url); return; }
      if (!e && w.wc.navigationHistory.canGoBack()) w.wc.navigationHistory.goBack();
      const p = item ? this.placeOf(item) : null;
      this.stats.officeOpened++;
      this.d.log('app-office-open', { id: r.id, route: r.kind, via: p ? 'mount' : 'api' });
      openOffice(p && fs.existsSync(p) ? { path: p } : { id: r.id });
    })();
  }

  // ------------------------------------------------------------ account
  /** "Déconnecter cet appareil": ends the web session on the server (P47), closes the windows, empties the partition
   *  and the copies. Returns how the session was ended (log, tests). */
  async signOut(): Promise<string> {
    const s = this.space();
    const ended = s && !this.offline ? await this.endWebSession(s).catch(e => `error: ${String(e)}`) : 'skipped';
    this.d.log('apps-signout', { webSession: ended });
    for (const w of [...this.wins.values()]) w.base.destroy(); // at once: its session is over
    await this.ses.clearStorageData().catch(() => {});
    await this.ses.clearCache().catch(() => {});
    this.drive?.docs.clear();
    fs.rmSync(path.join(this.d.userData, 'apps-cache'), { recursive: true, force: true });
    this.drive = null; this.driveKey = '';
    this.keptApps.clear();
    return ended;
  }

  /** `DELETE /auth/login` ends the web session of the partition on the server; cozy-stack accepts it only with the
   *  application token of a Twake page ("logout only from client-side apps"). The token is read from the page itself
   *  (`data-cozy` JSON, or `data-cozy-token` of older applications) and the request sent from the page context, in an
   *  isolated world (nothing exposed to the page, the token never leaves it, never logged). An application window
   *  already open is used, else a hidden window of the Home application. 'ended' (204), 'no session' (no session
   *  cookie, or the page went to the login page), or why it failed. */
  private async endWebSession(s: SpaceHosts): Promise<string> {
    if (!(await this.hasWebSession(s))) return 'no session';
    const script = `(async () => {
      let t = '';
      const el = document.querySelector('[data-cozy]');
      if (el) { try { t = JSON.parse(el.dataset.cozy).token || ''; } catch (e) { t = ''; } }
      if (!t) { const o = document.querySelector('[data-cozy-token]'); t = o ? o.dataset.cozyToken || '' : ''; }
      if (!t || t === 'offline') return 'no token';
      const r = await fetch(${JSON.stringify(s.origin)} + '/auth/login', { method: 'DELETE', credentials: 'include', headers: { Authorization: 'Bearer ' + t } });
      return r.status === 204 ? 'ended' : 'HTTP ' + r.status;
    })()`;
    const onApp = (wc: Electron.WebContents) => { const sl = slugOfUrl(s, wc.getURL()); return !!sl && !wc.getURL().includes('/auth/'); };
    const open = [...this.wins.values()].find(w => !w.showsNeedsNetwork && !w.servedOffline && onApp(w.wc));
    if (open) return await open.wc.executeJavaScriptInIsolatedWorld(1003, [{ code: script }], true) as string;
    const w = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: {
      partition: this.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    const wc = w.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    // A redirect to the login page: no valid session to end (do not let a session code open one).
    wc.on('will-redirect', e => { if (e.url.includes('/auth/login')) e.preventDefault(); });
    try {
      await Promise.race([wc.loadURL(appUrl(s, 'home')).catch(() => { /* checked below */ }), new Promise(r => setTimeout(r, 15_000))]);
      if (!onApp(wc)) return 'no session';
      return await Promise.race([wc.executeJavaScriptInIsolatedWorld(1003, [{ code: script }], true) as Promise<string>,
        new Promise<string>(r => setTimeout(() => r('timeout'), 10_000))]);
    } finally { if (!w.isDestroyed()) w.destroy(); }
  }

  // ------------------------------------------------------------ tests
  testHooks() {
    return {
      open: (slug: string, url?: string) => { this.open(slug, url); return true; },
      state: () => ({
        offline: this.offline, svcOffline: this.svcOffline, netDown: this.netDown, stats: { ...this.stats, drive: this.drive?.stats },
        windows: [...this.wins.values()].map(w => ({ slug: w.slug, id: w.base.id, url: w.wc.getURL(), title: w.base.getTitle(), icon: w.iconKind, band: w.bandState, account: w.accState,
          servedOffline: w.servedOffline, wroteOffline: w.wroteOffline, needsNetwork: w.showsNeedsNetwork, bounds: w.base.getBounds() })),
        cache: this.drive ? this.drive.cache.usage() : null, docs: this.drive ? this.drive.docs.size : 0,
        kept: Object.fromEntries([...this.keptApps].map(([slug, k]) => [slug, { ...k.app.cache.usage(), shell: k.app.hasShell(), stats: { ...k.app.stats } }])),
      }),
      keptDir: (slug: string) => path.join(this.d.userData, 'apps-cache', slug),
      exec: (slug: string, js: string) => this.wins.get(slug)?.wc.executeJavaScript(js, true),
      capture: async (slug: string) => (await this.wins.get(slug)?.wc.capturePage())?.toPNG().toString('base64'),
      cookies: async () => (await this.ses.cookies.get({})).map(c => ({ name: c.name, domain: c.domain, httpOnly: c.httpOnly, session: c.session })),
      // Automatic sign-in (ADR 025): web session of the partition removed (as on a new computer), or ended on the server
      // while its cookie stays (expired session, ended from the account's settings).
      hasWebSession: async () => { const s = this.space(); return !!s && this.hasWebSession(s); },
      clearCookies: async () => { await this.ses.clearStorageData({ storages: ['cookies'] }); return true; },
      expireSession: async (slug: string) => {
        const s = this.space(), w = this.wins.get(slug);
        if (!s || !w) return { status: 0, kept: 0 };
        const kept = (await this.ses.cookies.get({ domain: s.rest.replace(/:\d+$/, '') })).filter(c => c.name.startsWith('sess-'));
        // DELETE /auth/login needs the application token of a page (cozy-stack: logout only from client-side apps).
        const status = await w.wc.executeJavaScript(`(async () => {
          const el = document.querySelector('[data-cozy]'); const d = el ? JSON.parse(el.dataset.cozy) : {};
          const r = await fetch(${JSON.stringify(s.origin)} + '/auth/login', { method: 'DELETE', credentials: 'include', headers: { Authorization: 'Bearer ' + (d.token || '') } });
          return r.status; })()`, true).catch(() => -1) as number;
        for (const c of kept) {
          await this.ses.cookies.set({ url: `https://${c.domain!.replace(/^\./, '')}/`, name: c.name, value: c.value, domain: c.domain, path: c.path,
            secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, expirationDate: c.expirationDate });
        }
        return { status, kept: kept.length };
      },
      setNetDown: (v: boolean) => this.setNetDown(v),
      /** Real mouse clicks / keys in the page (sendInputEvent), page coordinates. */
      click: async (slug: string, x: number, y: number, clickCount = 1) => {
        const wc = this.wins.get(slug)?.wc;
        if (!wc) return false;
        wc.sendInputEvent({ type: 'mouseMove', x, y });
        for (let i = 1; i <= clickCount; i++) {
          wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: i });
          wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: i });
        }
        return true;
      },
      type: (slug: string, text: string) => { const wc = this.wins.get(slug)?.wc; if (!wc) return false; void wc.insertText(text); return true; },
      key: (slug: string, keyCode: string) => {
        const wc = this.wins.get(slug)?.wc;
        if (!wc) return false;
        wc.sendInputEvent({ type: 'keyDown', keyCode }); wc.sendInputEvent({ type: 'char', keyCode }); wc.sendInputEvent({ type: 'keyUp', keyCode });
        return true;
      },
      band: (slug: string) => this.wins.get(slug)?.bandState ?? null,
      prefetch: (reason = 'test', slug = 'drive') => this.prefetchApp(slug, reason),
      prefetchAll: (reason = 'test') => this.prefetchApps(reason),
      /** Files of this computer given to a file field of the page, as a file picker does (DevTools protocol). */
      setFiles: async (slug: string, selector: string, files: string[]) => {
        const wc = this.wins.get(slug)?.wc;
        if (!wc) return false;
        const dbg = wc.debugger;
        const attached = dbg.isAttached();
        if (!attached) dbg.attach('1.3');
        try {
          const { root } = await dbg.sendCommand('DOM.getDocument', { depth: 0 }) as { root: { nodeId: number } };
          const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector }) as { nodeId: number };
          if (!nodeId) return false;
          await dbg.sendCommand('DOM.setFileInputFiles', { nodeId, files });
          return true;
        } finally { if (!attached) dbg.detach(); }
      },
      /** Main process memory (MB): uploads and downloads must not hold whole files. */
      memory: () => { const m = process.memoryUsage(); return { rss: Math.round(m.rss / 1e6), heap: Math.round(m.heapUsed / 1e6), external: Math.round(m.external / 1e6), arrayBuffers: Math.round(m.arrayBuffers / 1e6) }; },
      close: (slug: string) => { this.wins.get(slug)?.base.close(); return true; },
    };
  }
}
