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
//    (other writes refused). WebSockets are not intercepted.
//  - An information band of Twake Desktop NG (separate view above the page, never injected in it) says when the
//    window is offline, when an action waits for the network, and when the network is back (Drive reloads itself,
//    after the service has sent the changes made offline).
//  - Drive window: one style rule hides Drive's own « Installez Twake Drive pour ordinateur » banner (G.5).
//  - Office documents opened from Drive (`#/onlyoffice/<id>`) open in Twake Desktop NG's editor (src/office).
import { BaseWindow, clipboard, Menu, net, session, WebContentsView } from 'electron';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { DocsIndex, ResponseCache } from './cache';
import { DriveOffline, isWrite, mountFiles, worthKeeping } from './drive-offline';
import type { Notice, OfflineService, PlainRequest, PlainResponse, ServiceItem, WriteAction } from './drive-offline';
import { appUrl, classifyNavigation, fileRouteOf, isBlockedHost, slugOfHost, spaceHosts } from './hosts';
import type { SpaceHosts } from './hosts';

export const APPS_PARTITION = 'persist:twake-apps';
const BAND_H = 40;
const OFFICE_EXT = /\.(docx|xlsx|pptx)$/i;
/** Drive's banner promoting its desktop client (« Installez Twake Drive pour ordinateur… », link to the download
 *  page), hidden in our Drive window, online and offline (Ben, G.5). The banners container (CSS module class
 *  `banners-…`) is hidden too when it holds nothing else. */
export const DRIVE_CSS = `div[class*="banners-"] > div:has([role="alert"] a[href*="download"]) { display: none !important; }
div[class*="banners-"]:not(:has(> div:not(:has([role="alert"] a[href*="download"])))) { display: none !important; }`;
/** How long the Drive window waits, at network return, for the service to send the changes made offline. */
const SEND_WAIT_MS = 60_000;
const ACTION_DONE: Record<WriteAction, string> = { mkdir: 'créé', upload: 'ajouté', update: 'remplacé', rename: 'renommé', move: 'déplacé', trash: 'mis à la corbeille' };

export interface AppWindowsDeps {
  accountUrl: () => string | null;
  userData: string;
  distMain: string;
  /** Sync service: JSON-RPC call (tree.list, item.info, status) and whether it answers. */
  rpc: (method: 'tree.list' | 'item.info' | 'status', params: Record<string, unknown>) => Promise<unknown>;
  serviceConnected: () => boolean;
  mountPoint: () => string;
  /** Opens a document in the office editor of Twake Desktop NG. */
  openOffice: (t: { path?: string; id?: string }) => void;
  openExternal: (url: string) => void;
  openMain: () => void;
  appName: (slug: string) => string;
  icon?: Electron.NativeImage;
  log: (event: string, data?: Record<string, unknown>) => void;
  test: boolean;
}

type BandKind = 'hidden' | 'offline' | 'notice' | 'saved' | 'online' | 'updated' | 'needs-network';
interface Band { kind: BandKind; text: string }

const BAND_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;font:14px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}
#b{display:flex;align-items:center;gap:10px;height:100%;padding:0 16px;box-sizing:border-box;border-bottom:1px solid rgba(0,0,0,.12)}
#b[data-k=offline],#b[data-k=needs-network]{background:#fff4e5;color:#663c00}#b[data-k=notice]{background:#fdecea;color:#611a15;font-weight:600}
#b[data-k=online],#b[data-k=updated]{background:#edf7ed;color:#1e4620}#b[data-k=saved]{background:#e8f1fe;color:#0b3d91}
i{flex:none;width:10px;height:10px;border-radius:50%;background:currentColor;opacity:.75}</style></head>
<body><div id="b" data-k="hidden"><i></i><span id="t"></span></div>
<script>window.render=function(s){document.getElementById('b').dataset.k=s.kind;document.getElementById('t').textContent=s.text;}</script></body></html>`;

function needsNetworkPage(name: string, url: string, driveUrl: string | null, neverOnline: boolean) {
  const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(name)}</title>
<style>body{font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1d1d1f;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f6f7f9}
main{max-width:460px;text-align:center;padding:24px}h1{font-size:20px;margin:0 0 8px}p{color:#555}a{display:inline-block;margin:6px;padding:8px 16px;border-radius:8px;text-decoration:none;background:#297ef2;color:#fff}a.s{background:#e8edf5;color:#1d1d1f}</style></head>
<body><main data-testid="needs-network"><h1>${esc(name)} a besoin du réseau</h1>
<p>${neverOnline ? 'Cette application n\'a pas encore été ouverte en ligne sur cet ordinateur.' : 'Vous êtes hors ligne.'} La fenêtre se rechargera seule au retour du réseau.</p>
<a href="${esc(url)}">Réessayer</a>${driveUrl ? `<a class="s" href="${esc(driveUrl)}">Ouvrir Twake Drive (disponible hors ligne)</a>` : ''}</main></body></html>`;
}

class AppWindow {
  readonly base: BaseWindow;
  readonly view: WebContentsView;
  readonly band: WebContentsView;
  bandState: Band = { kind: 'hidden', text: '' };
  /** The page shows answers built offline (Drive) or the "needs the network" page: reload when the network is back. */
  servedOffline = false;
  showsNeedsNetwork = false;
  /** Changes were made offline in this window (Drive): at network return, reload once the service has sent them. */
  wroteOffline = false;
  private bandTimer: NodeJS.Timeout | null = null;

  constructor(readonly slug: string, readonly home: string, private owner: AppWindows, private d: AppWindowsDeps) {
    const title = d.appName(slug);
    this.base = new BaseWindow({ width: 1280, height: 820, minWidth: 480, minHeight: 360, title, icon: d.icon, show: false, backgroundColor: '#ffffff' });
    if (process.platform === 'win32') this.base.setAppDetails({ appId: `app.twake.desktop.ng.${slug}` });
    this.band = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true } });
    this.view = new WebContentsView({ webPreferences: {
      partition: APPS_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false,
      // Drive only: navigator.onLine forced to true (no bridge, see preload.ts).
      preload: slug === 'drive' ? path.join(d.distMain, 'apps-preload.cjs') : undefined,
    } });
    this.base.contentView.addChildView(this.view);
    this.base.contentView.addChildView(this.band);
    void this.band.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BAND_PAGE)}`);
    this.layout();
    this.base.on('resize', () => this.layout());
    this.base.setMenu(this.menu());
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
    wc.setWindowOpenHandler(({ url }) => this.owner.windowOpen(this, url));
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3: aborted (replaced by another navigation)
      d.log('app-load-failed', { slug, code, desc, host: safeHost(url) });
      // Offline, or a connection error (net error codes -100 to -199: refused, reset, name not resolved…).
      if (this.owner.offline || (code <= -100 && code > -200)) this.showNeedsNetwork(false);
    });
    wc.on('did-finish-load', () => { if (!this.showsNeedsNetwork) this.owner.afterLoad(this); });
    if (slug === 'drive') wc.on('dom-ready', () => { if (/^https:/.test(wc.getURL())) void wc.insertCSS(DRIVE_CSS).catch(() => {}); });
    this.base.on('closed', () => { this.owner.forget(this); if (!wc.isDestroyed()) wc.close(); if (!this.band.webContents.isDestroyed()) this.band.webContents.close(); });
  }

  get wc() { return this.view.webContents; }

  layout() {
    const { width, height } = this.base.getContentBounds();
    const bh = this.bandState.kind === 'hidden' ? 0 : BAND_H;
    this.band.setBounds({ x: 0, y: 0, width, height: bh });
    this.view.setBounds({ x: 0, y: bh, width, height: Math.max(0, height - bh) });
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

  showNeedsNetwork(neverOnline: boolean) {
    this.showsNeedsNetwork = true;
    const s = this.owner.space();
    const drive = s && this.slug !== 'drive' ? appUrl(s, 'drive') : null;
    void this.wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(needsNetworkPage(this.d.appName(this.slug), this.home, drive, neverOnline))}`);
    this.setBand({ kind: 'needs-network', text: `Hors ligne : ${this.d.appName(this.slug)} a besoin du réseau. La fenêtre se rechargera seule au retour du réseau.` });
  }

  private menu() {
    const wc = () => this.view.webContents;
    return Menu.buildFromTemplate([
      { label: 'Navigation', submenu: [
        { label: 'Précédent', accelerator: 'Alt+Left', click: () => { if (wc().navigationHistory.canGoBack()) wc().navigationHistory.goBack(); } },
        { label: 'Suivant', accelerator: 'Alt+Right', click: () => { if (wc().navigationHistory.canGoForward()) wc().navigationHistory.goForward(); } },
        { label: 'Recharger', accelerator: 'CmdOrCtrl+R', click: () => this.reload() },
        { label: 'Accueil de l\'application', click: () => void wc().loadURL(this.home) },
      ] },
      { label: 'Fenêtre', submenu: [
        { label: 'Ouvrir dans le navigateur', click: () => { const u = wc().getURL(); if (/^https:/.test(u)) this.d.openExternal(u); } },
        { label: 'Copier l\'adresse', click: () => clipboard.writeText(wc().getURL()) },
        { type: 'separator' },
        { label: 'Twake Desktop NG', click: () => this.d.openMain() },
        { label: 'Fermer', accelerator: 'CmdOrCtrl+W', click: () => this.base.close() },
      ] },
    ]);
  }

  reload() {
    if (this.showsNeedsNetwork) { this.showsNeedsNetwork = false; void this.wc.loadURL(this.home); }
    else this.wc.reload();
  }
}

const safeHost = (u: string) => { try { return new URL(u).protocol === 'https:' ? new URL(u).host : ''; } catch { return ''; } };

export class AppWindows {
  readonly ses: Electron.Session;
  private wins = new Map<string, AppWindow>();
  private drive: DriveOffline | null = null;
  private driveKey = '';
  /** Network state: the service's `status.offline`, or a failed request to the space (no service answer). */
  private svcOffline = false;
  private netDown = false;
  private probeTimer: NodeJS.Timeout | null = null;
  readonly stats = { passed: 0, recorded: 0, blocked: 0, local: 0, officeOpened: 0, reloadsAfterReturn: 0 };
  private installed = false;

  constructor(private d: AppWindowsDeps) {
    this.ses = session.fromPartition(APPS_PARTITION);
  }

  get offline() { return this.svcOffline || this.netDown; }

  space(): SpaceHosts | null {
    const u = this.d.accountUrl();
    return u ? spaceHosts(u) : null;
  }

  /** Installs the https interception of the partition (after 'ready', once). */
  install() {
    if (this.installed) return;
    this.installed = true;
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
      service: this.offlineService(), files: mountFiles(() => this.d.mountPoint()), notice: n => this.notice(n), log: this.d.log,
    });
    return this.drive;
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
        if (it && !it.local_path) it.local_path = path.join(d.mountPoint(), ...it.path.split('/').filter(Boolean));
        return it;
      },
      content: async it => {
        const p = (it as ServiceItem & { local_path?: string }).local_path || path.join(d.mountPoint(), ...it.path.split('/').filter(Boolean));
        return fs.promises.readFile(p);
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
    // Local answers and copies: only for the Drive application (its pages, or requests it makes to the space).
    const forDrive = !!s && slug !== null && (slug === 'drive' || (slug === '' && (req as GlobalRequest & { initiatorOrigin?: string }).initiatorOrigin === driveOrigin));
    if (forDrive && this.offline) return this.local(s!, req);
    const keepBody = forDrive && req.method === 'POST' && /\/_find$/.test(u.pathname);
    const body = keepBody ? await req.clone().text() : '';
    try {
      const res = await this.passThrough(req);
      this.stats.passed++;
      if (forDrive && res.status === 200 && (slug === 'drive' || req.method === 'POST' || worthKeeping(u.pathname) || u.pathname.startsWith('/files/'))) {
        const copy = res.clone();
        void copy.arrayBuffer().then(buf => {
          this.driveOffline(s!).record({ method: req.method, url: req.url, headers: {}, body }, { status: res.status, headers: res.headers }, Buffer.from(buf));
          this.stats.recorded++;
          if (slug === 'drive' && /javascript/.test(res.headers.get('content-type') ?? '')) this.prefetchReferenced(u.origin, Buffer.from(buf).toString('utf8'));
        }).catch(() => {});
      }
      return res;
    } catch (e) {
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
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const one of ([] as string[]).concat(v)) headers.append(k, one);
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

  private async local(s: SpaceHosts, req: GlobalRequest, body?: string): Promise<GlobalResponse> {
    const drive = this.driveOffline(s);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const raw = body !== undefined || req.method === 'GET' || req.method === 'HEAD' ? null : Buffer.from(await req.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const plain: PlainRequest = { method: req.method, url: req.url, headers, body: body ?? (raw && raw.length < 1 << 20 ? raw.toString('utf8') : ''), raw: raw ?? undefined };
    const u = new URL(req.url);
    // Drive never opened online on this computer: no application shell to show.
    if (u.origin === appUrl(s, 'drive').replace(/\/$/, '') && req.method === 'GET' && !drive.hasShell()) {
      const w = this.wins.get('drive');
      if (w) setImmediate(() => w.showNeedsNetwork(true));
      return new Response('', { status: 503 });
    }
    const r: PlainResponse = await drive.respond(plain);
    this.stats.local++;
    this.d.log('drive-offline-answer', { method: req.method, host: u.host, path: u.pathname, status: r.status });
    const w = this.wins.get('drive');
    if (w && !w.servedOffline) { w.servedOffline = true; if (w.bandState.kind === 'hidden') w.setBand(this.restingBand(w)); }
    return new Response(r.status === 204 || req.method === 'HEAD' ? null : (typeof r.body === 'string' ? r.body : new Uint8Array(r.body)), { status: r.status, headers: r.headers });
  }

  private notice(n: Notice) {
    const w = this.wins.get('drive');
    if (!w) return;
    if (n.kind === 'write-refused') {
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
    if (!this.offline) return { kind: 'hidden', text: '' };
    if (w.slug === 'drive') {
      return { kind: 'offline', text: 'Hors ligne : Twake Drive affiche les fichiers de cet ordinateur. Vos modifications seront envoyées au retour du réseau.' };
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
      for (const w of this.wins.values()) w.setBand(this.restingBand(w));
      this.startProbe();
    } else {
      this.stopProbe();
      for (const w of this.wins.values()) this.networkBack(w);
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
      w.wc.once('did-finish-load', () => { if (!this.offline) w.setBand({ kind: 'updated', text: `Connexion rétablie : ${name} est à jour.` }, 5000); });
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
    if (existing && !existing.base.isDestroyed()) {
      if (url) void existing.wc.loadURL(target);
      if (existing.base.isMinimized()) existing.base.restore();
      existing.base.show(); existing.base.focus();
      return existing.base;
    }
    const w = new AppWindow(slug, home, this, this.d);
    this.wins.set(slug, w);
    w.base.show();
    w.setBand(this.restingBand(w));
    this.d.log('app-window-open', { slug });
    if (this.offline && slug !== 'drive') w.showNeedsNetwork(false);
    else void w.wc.loadURL(target).catch(() => { /* did-fail-load handles it */ });
    return w.base;
  }

  forget(w: AppWindow) { if (this.wins.get(w.slug) === w) this.wins.delete(w.slug); }

  get(slug: string) { return this.wins.get(slug); }

  guardNavigation(w: AppWindow, e: Electron.Event<Electron.WebContentsWillNavigateEventParams>) {
    const s = this.space();
    if (!s) { e.preventDefault(); return; }
    // Leaving the "needs the network" page (Réessayer / Ouvrir Twake Drive).
    if (w.showsNeedsNetwork) w.showsNeedsNetwork = false;
    // A foreign login page reached by a redirect of the space (OIDC): its own navigations stay in the window.
    const current = w.wc.getURL();
    if (/^https:/.test(current) && slugOfHost(s, safeHost(current)) === null && /^https:/.test(e.url)) return;
    const t = classifyNavigation(s, w.slug, e.url);
    if (t.kind === 'same') { if (fileRouteOf(e.url)) this.checkOfficeRoute(w, e.url, e); return; }
    e.preventDefault();
    if (t.kind === 'app') this.open(t.slug, e.url);
    else this.external(e.url);
  }

  windowOpen(w: AppWindow, url: string): { action: 'deny' } {
    const s = this.space();
    if (!s) return { action: 'deny' };
    // Ctrl+click on an Office document in Drive: a new tab on the editor route → our editor.
    if (fileRouteOf(url)?.kind === 'onlyoffice' && slugOfHost(s, safeHost(url)) === 'drive') { this.checkOfficeRoute(w, url, { preventDefault: () => {} } as Electron.Event); return { action: 'deny' }; }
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
    if (w.slug !== 'drive') return;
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
      const p = item ? (item.local_path || path.join(this.d.mountPoint(), ...item.path.split('/').filter(Boolean))) : null;
      this.stats.officeOpened++;
      this.d.log('app-office-open', { id: r.id, route: r.kind, via: p ? 'mount' : 'api' });
      this.d.openOffice(p && fs.existsSync(p) ? { path: p } : { id: r.id });
    })();
  }

  // ------------------------------------------------------------ account
  /** "Déconnecter cet appareil": closes the windows, ends the web session, empties the partition and the copies. */
  async signOut() {
    const s = this.space();
    for (const w of [...this.wins.values()]) w.base.close();
    if (s) {
      try { await this.ses.fetch(`${s.origin}/auth/login`, { method: 'DELETE', credentials: 'include', bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(5000) } as RequestInit); }
      catch (e) { this.d.log('apps-signout-failed', { error: String(e) }); }
    }
    await this.ses.clearStorageData().catch(() => {});
    await this.ses.clearCache().catch(() => {});
    this.drive?.docs.clear();
    fs.rmSync(path.join(this.d.userData, 'apps-cache'), { recursive: true, force: true });
    this.drive = null; this.driveKey = '';
  }

  // ------------------------------------------------------------ tests
  testHooks() {
    return {
      open: (slug: string, url?: string) => { this.open(slug, url); return true; },
      state: () => ({
        offline: this.offline, svcOffline: this.svcOffline, netDown: this.netDown, stats: { ...this.stats, drive: this.drive?.stats },
        windows: [...this.wins.values()].map(w => ({ slug: w.slug, id: w.base.id, url: w.wc.getURL(), title: w.base.getTitle(), band: w.bandState,
          servedOffline: w.servedOffline, wroteOffline: w.wroteOffline, needsNetwork: w.showsNeedsNetwork, bounds: w.base.getBounds() })),
        cache: this.drive ? this.drive.cache.usage() : null, docs: this.drive ? this.drive.docs.size : 0,
      }),
      exec: (slug: string, js: string) => this.wins.get(slug)?.wc.executeJavaScript(js, true),
      capture: async (slug: string) => (await this.wins.get(slug)?.wc.capturePage())?.toPNG().toString('base64'),
      cookies: async () => (await this.ses.cookies.get({})).map(c => ({ name: c.name, domain: c.domain, httpOnly: c.httpOnly, session: c.session })),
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
      close: (slug: string) => { this.wins.get(slug)?.base.close(); return true; },
    };
  }
}
