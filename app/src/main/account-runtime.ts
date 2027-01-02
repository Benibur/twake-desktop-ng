// One Twake account at run time (ADR 034): its sync service (managed, mock or given socket), the JSON-RPC client and
// what the views show of it (status, activity, conflicts), its item of the OS secret store (`twake-sync --instance`),
// the automatic sign-in of its applications (ADR 025), the list of its applications. The main process (main.ts) holds
// one AccountRuntime per account and builds the windows, the tray and the launcher on top of them.
import type { AppWindows } from '../apps/windows';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ServiceClient } from '../service/client';
import { SocketTransport } from '../service/transport';
import { defaultSocketPath } from '../service/contract';
import type { ActivityEntry, Conflict, ServiceEvent, SyncStatus } from '../service/contract';
import { MockService, serveMock } from '../service/mock/server';
import type { ScenarioName } from '../service/mock/scenarios';
import type { AccountConfig, AccountView, TwakeApp } from '../shared/ipc';
import { AccountStore, binaryRunner } from './account';
import type { Runner, StoredAccount } from './account';
import { accountPaths } from './accounts';
import type { AccountPaths } from './accounts';
import { AutoLogin } from './autologin';
import { ServiceManager } from './service';
import type { ManagedService, ServiceMode } from './service';
import { MacServiceManager, macPaths } from './service-macos';
import type { MacAgent, MacInstallation } from './service-macos';
import { WindowsServiceManager } from './service-windows';

export interface RuntimeDeps {
  userData: string;
  home?: string;
  /** twake-sync (Linux) / twake-vfs.exe (Windows) / twake-vfs-macos, null when missing. */
  syncBin: string | null;
  /** The app installs and starts the real services (no explicit --service). */
  managed: boolean;
  /** macOS package: what it says of itself, and the supervisor common to all the accounts. */
  mac?: { installation: MacInstallation; agent: MacAgent };
  /** Explicit service of this account: `mock:<scenario>` or `socket:<path>` (tests, development). */
  serviceSpec?: string;
  serviceMode?: ServiceMode;
  test: boolean;
  /** Tests without a secret store: the e2e token file of this account. */
  testTokenFile?: string;
  animateMock?: boolean;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Something the views show changed (status, activity, conflicts, connection, automatic sign-in). */
  changed: (rt: AccountRuntime) => void;
  /** A service event, after the runtime took it into account (notifications, forwarding to the windows). */
  event: (rt: AccountRuntime, ev: ServiceEvent) => void;
  /** macOS: the Twake Drive folder is not where the configuration says. */
  placed?: (rt: AccountRuntime, mountPoint: string) => void;
}

/** macOS: what a service may take to answer. That of a new account reads the list of all the files first. */
const START_MS = 15_000, FIRST_SYNC_MS = 5 * 60_000;

/** French names for the applications whose manifest name is English. */
export const APP_NAMES_FR: Record<string, string> = { home: 'Accueil', settings: 'Paramètres', store: 'Store', contacts: 'Contacts', photos: 'Photos', passwords: 'Mots de passe', banks: 'Banques', notes: 'Notes' };

/** What the space's flags say about the applications of its web home (same rules as cozy-home and cozy-bar):
 *  `hidden`, the slugs it hides (an earlier version next to the new one, technical applications: `apps.hidden`,
 *  `apps.hidden-in-home`); `sort`, the slugs it puts first, in this order (`apps.sort`), empty when it sets none.
 *  Null when the flags cannot be read. */
async function appFlags(getFlags: () => Promise<Response>): Promise<{ hidden: Set<string>; sort: string[] } | null> {
  try {
    const r = await getFlags();
    if (!r.ok) return null;
    const flags = (await r.json() as { data?: { attributes?: Record<string, unknown> } }).data?.attributes ?? {};
    const slugs = (f: unknown) => (Array.isArray(f) ? f.map(s => String(s).toLowerCase()) : []);
    return { hidden: new Set([...slugs(flags['apps.hidden']), ...slugs(flags['apps.hidden-in-home'])]), sort: slugs(flags['apps.sort']) };
  } catch { return null; }
}

/** Order of the launcher: the slugs of `apps.sort` first, in its order (as cozy-client's `sortApplicationsList`), then
 *  ours: Drive first, the home application last ("Accueil" = Twake web), the others by name. */
export function sortApps(list: TwakeApp[], sort: string[]): TwakeApp[] {
  const rank = (x: TwakeApp) => { const i = sort.indexOf(x.slug.toLowerCase()); return i === -1 ? sort.length : i; };
  const ours = (x: TwakeApp) => (x.slug === 'drive' ? 0 : x.slug === 'home' ? 2 : 1);
  return [...list].sort((x, y) => rank(x) - rank(y) || ours(x) - ours(y) || x.name.localeCompare(y.name, 'fr'));
}

export class AccountRuntime {
  readonly paths: AccountPaths;
  readonly secrets: AccountStore;
  readonly service?: ManagedService;
  readonly client: ServiceClient;
  readonly autoLogin: AutoLogin;
  readonly hub = { status: null as SyncStatus | null, connected: false, conflicts: [] as Conflict[], activity: [] as ActivityEntry[] };
  private mock?: MockService;
  private mockServer?: { close: () => Promise<void> };
  private readonly mockSocket: string;
  private installedMountPoint?: string;
  appsCache?: { at: number; url: string; list: TwakeApp[]; sort?: string[] };
  readonly appsListFile: string;
  /** The account's Twake application windows (own session partition, ADR 034). */
  appWindows?: AppWindows;
  /** In-memory copy of the stored token for the office editor, which reads the account synchronously. */
  officeToken: { instance: string; accessToken: string } | null = null;

  constructor(private cfg: AccountConfig, private readonly d: RuntimeDeps) {
    const home = d.home ?? os.homedir();
    this.paths = { ...accountPaths(cfg, home, d.userData), ...(d.mac && macPaths(d.mac.installation.container, cfg.id)) };
    const run: Runner = d.syncBin ? binaryRunner(d.syncBin) : async () => ({ code: 127, stdout: '', stderr: 'twake-sync introuvable (paquet incomplet ?)' });
    this.secrets = new AccountStore(run, cfg.url);
    this.mockSocket = path.join(d.userData, 'run', cfg.legacy ? 'mock-service.sock' : `mock-${cfg.id}.sock`);
    const spec = d.serviceSpec;
    const socket = spec?.startsWith('mock') ? this.mockSocket
      : spec?.startsWith('socket:') ? spec.slice('socket:'.length)
      // Windows: the pipe of the service of an install made before ADR 034 (multi-account: windows stream, ADR 034).
      : process.platform === 'win32' ? defaultSocketPath(home).replace(/^socket:/, '')
      : this.paths.socket;
    this.client = new ServiceClient(new SocketTransport(socket));
    if (d.managed && d.syncBin) {
      this.service = d.mac
        ? new MacServiceManager({ bin: d.syncBin, container: d.mac.installation.container, agent: d.mac.agent, account: () => this.cfg, log: d.log, probe: () => this.probe() })
        : process.platform === 'win32'
        ? new WindowsServiceManager({ bin: d.syncBin, userData: d.userData, log: d.log, probe: () => this.probe() })
        : new ServiceManager({
          bin: d.syncBin, userData: d.userData, log: d.log, mode: d.serviceMode,
          account: { id: cfg.id, url: cfg.url, dataDir: this.paths.dataDir, cacheDir: this.paths.cacheDir, runDir: this.paths.runDir, serviceLog: this.paths.serviceLog, unit: this.paths.unit, envFile: this.paths.envFile },
        });
    }
    this.autoLogin = new AutoLogin({ instance: () => this.cfg.url, loadToken: () => this.loadSecrets(), log: (e, x) => d.log(e, { account: this.id, ...x }) });
    this.autoLogin.onChange(() => d.changed(this));
    this.appsListFile = path.join(this.paths.appsDir, 'apps.json');
    try { const c = JSON.parse(fs.readFileSync(this.appsListFile, 'utf8')); if (c && Array.isArray(c.list)) this.appsCache = { ...c, at: 0 }; } catch { /* none yet */ }
    this.client.on('connection', connected => {
      this.hub.connected = connected;
      d.log('service-connection', { account: this.id, connected, transport: this.client.transport.describe() });
      if (connected) return void this.refresh();
      this.stoppedWhileStarting();
      d.changed(this);
    });
    this.client.on('event', ev => this.onEvent(ev));
  }

  get id() { return this.cfg.id; }
  get config(): AccountConfig { return this.cfg; }
  /** The configuration changed (label, folder, order…): kept by the runtime. */
  update(cfg: AccountConfig) { this.cfg = cfg; }
  /** macOS: the Twake Drive folder, as the service tells it. */
  get folder() { return this.hub.status?.folder; }

  view(primary: boolean): AccountView {
    const c = this.cfg;
    return { id: c.id, url: c.url, label: c.label, color: c.color, mountPoint: c.mountPoint, primary, status: this.hub.status, connected: this.hub.connected, conflicts: this.hub.conflicts.length, autoLogin: this.autoLogin.state() };
  }

  private async probe() {
    if (!this.client.connected) return null;
    const s = await Promise.race([this.client.call('status'), new Promise<null>(r => setTimeout(() => r(null), 3000))]);
    return s as { pid?: number; exe?: string; root?: string } | null;
  }

  async start() {
    if (this.d.serviceSpec?.startsWith('mock')) {
      const scenario = (this.d.serviceSpec.split(':')[1] || 'up_to_date') as ScenarioName;
      this.mock ??= new MockService({ scenario, animate: !!this.d.animateMock });
      this.mockServer = await serveMock(this.mockSocket, this.mock);
      this.d.log('mock-service', { account: this.id, socket: this.mockSocket, scenario });
    }
    this.client.start();
    void this.autoLogin.refresh();
    await this.refreshOfficeToken();
  }

  async stop() {
    this.client.stop();
    await this.mockServer?.close().catch(() => {});
    this.mock?.dispose();
  }

  /** Mock service of this account (tests). */
  mockHandle(method: string, params?: Record<string, unknown>) { return this.mock?.handle(method, params); }
  stopMock() { return this.mockServer?.close(); }

  async refresh() {
    try {
      const [status, activity, conflicts] = await Promise.all([this.client.call('status'), this.client.call('activity', { limit: 50 }), this.client.call('conflicts.list')]);
      Object.assign(this.hub, { status, activity, conflicts });
      this.followFolder();
      this.d.changed(this);
    } catch (e) { this.d.log('service-refresh-failed', { account: this.id, error: String(e) }); }
  }

  private followFolder() {
    const place = this.folder?.path;
    if (place && place !== this.cfg.mountPoint) this.d.placed?.(this, place);
  }

  private onEvent(ev: ServiceEvent) {
    if (ev.type === 'status') {
      const prev = this.hub.status;
      this.hub.status = ev.status;
      this.followFolder();
      if (!prev || prev.conflicts !== ev.status.conflicts) void this.client.call('conflicts.list').then(c => { this.hub.conflicts = c; this.d.changed(this); }).catch(() => {});
    } else if (ev.type === 'activity') {
      this.hub.activity = [ev.entry, ...this.hub.activity.filter(a => a.id !== ev.entry.id)].slice(0, 50);
    } else if (ev.type === 'conflicts') {
      this.hub.conflicts = ev.conflicts;
    }
    this.d.event(this, ev);
    this.d.changed(this);
  }

  // ------------------------------------------------------------ service
  async ensureService(): Promise<{ ok: boolean; mode?: string; error?: string }> {
    if (!this.service) return { ok: true };
    const mp = this.cfg.mountPoint;
    try {
      const r = await this.service.install(mp);
      this.installedMountPoint = mp;
      this.d.log('service-ready', { account: this.id, mode: r.mode, detail: r.detail, mountPoint: mp });
      if (this.d.mac) this.showStarting();
      return { ok: true, mode: r.mode };
    } catch (e) {
      this.d.log('service-error', { account: this.id, error: String(e) });
      return { ok: false, error: (e as Error).message };
    }
  }

  /** Until it has had the time to answer, the service is starting, not stopped. Its socket stays when it ends: without one,
   *  it has never answered yet. */
  private showStarting() {
    if (this.hub.status || this.client.connected) return;
    this.hub.status = { state: 'starting', pending_ops: 0, conflicts: 0, offline: false, paused: false, cache_bytes: 0, cache_files: 0, cache_limit_bytes: 10 * 1024 ** 3 };
    this.d.changed(this);
    const known = fs.existsSync(this.paths.socket);
    setTimeout(() => { if (!this.client.connected) this.stoppedWhileStarting(); }, known ? START_MS : FIRST_SYNC_MS).unref();
  }

  private stoppedWhileStarting() {
    if (this.hub.status?.state !== 'starting') return;
    this.hub.status = null;
    this.d.changed(this);
  }

  installedOn(): string | undefined { return this.installedMountPoint; }

  async restartService() {
    if (this.mock) {
      await this.mockServer?.close().catch(() => {});
      this.mockServer = await serveMock(this.mockSocket, this.mock);
    } else if (this.service) {
      await this.service.restart(this.cfg.mountPoint).catch(e => this.d.log('service-error', { account: this.id, error: String(e) }));
    }
    this.d.log('restart-service', { account: this.id });
  }

  async waitConnected(ms: number): Promise<boolean> {
    const t0 = Date.now();
    while (!this.client.connected && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 200));
    return this.client.connected;
  }

  // ------------------------------------------------------------ secrets
  /** The stored account with its tokens (OS secret store; tests without a secret store: the e2e token file). */
  async loadSecrets(): Promise<StoredAccount | null> {
    let sec = await this.secrets.load().catch(() => null);
    if (!sec && this.d.test && this.d.testTokenFile) {
      try { sec = JSON.parse(fs.readFileSync(this.d.testTokenFile, 'utf8')); } catch { /* none */ }
    }
    return sec;
  }

  async refreshOfficeToken() {
    try {
      const sec = await this.loadSecrets();
      this.officeToken = sec ? { instance: this.cfg.url, accessToken: sec.access_token } : null;
    } catch (e) { this.d.log('office-account-refresh-failed', { account: this.id, error: String(e) }); }
  }

  /** A request to the space with the device's OAuth token, for the main process only. An expired token is read again
   *  once from the secret store (the sync service refreshes it). */
  async deviceFetch(p: string, init: RequestInit = {}): Promise<Response> {
    let sec = await this.loadSecrets();
    if (!sec) throw new Error('account not found in the secret store');
    const go = (token: string) => fetch(`${this.cfg.url}${p}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}`, Accept: 'application/vnd.api+json' }, signal: init.signal ?? AbortSignal.timeout(30_000) });
    let r = await go(sec.access_token);
    if (r.status === 401) { await new Promise(res => setTimeout(res, 1500)); sec = (await this.loadSecrets()) ?? sec; r = await go(sec.access_token); }
    return r;
  }

  // ------------------------------------------------------------ applications
  /** Web address of an application of the space: https://ben-drive.twake.app/ */
  appUrl(slug: string): string {
    const u = new URL(this.cfg.url);
    const [first, ...rest] = u.hostname.split('.');
    return `${u.protocol}//${first}-${slug}.${rest.join('.')}${u.port ? `:${u.port}` : ''}/`;
  }

  appName(slug: string): string {
    if (slug === 'drive') return 'Twake Drive';
    return this.appsCache?.list.find(a => a.slug === slug)?.name ?? APP_NAMES_FR[slug] ?? slug.charAt(0).toUpperCase() + slug.slice(1);
  }

  /** Installed web apps of the space (GET /apps/), icons inlined as data URLs; all but "onboarding", apps being
   *  installed and those the space hides from its web home, in the order it gives its web home (`sortApps`). Kept on
   *  disk for the launcher and the window titles while offline. */
  async listApps(): Promise<{ apps: TwakeApp[]; error?: string }> {
    const url = this.cfg.url;
    const shown = (list: TwakeApp[]) => list.filter(a => !a.hidden);
    const before = this.appsCache?.url === url ? this.appsCache : undefined;
    if (before && Date.now() - before.at < 10 * 60_000) return { apps: shown(before.list) };
    const kept = shown(before?.list ?? []);
    try {
      const get = async (p: string, token: string) => fetch(`${url}${p}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(8000) });
      let sec = await this.loadSecrets();
      if (!sec) return { apps: kept, error: 'compte introuvable dans le coffre' };
      let r = await get('/apps/', sec.access_token);
      if (r.status === 401) { await new Promise(res => setTimeout(res, 1500)); sec = (await this.loadSecrets()) ?? sec; r = await get('/apps/', sec.access_token); }
      if (!r.ok) return { apps: kept, error: `HTTP ${r.status}` };
      const body = await r.json() as { data?: { attributes: { slug: string; name: string; state?: string }; links?: { icon?: string } }[] };
      const items = (body.data ?? []).filter(x => x.attributes.state !== 'installing' && x.attributes.slug !== 'onboarding');
      const token = sec.access_token;
      // Flags that cannot be read: what they hid, and the order they set, the last time.
      const flags = await appFlags(() => get('/settings/flags', token));
      const hiddenNow = flags?.hidden;
      const sort = flags?.sort ?? before?.sort ?? [];
      const list = await Promise.all(items.map(async x => {
        const a = x.attributes;
        const name = APP_NAMES_FR[a.slug] ?? a.name.replace(/^(Cozy|Twake)\s+/i, '');
        // Not shown, but known: its window may open from a link, with its name.
        if (hiddenNow?.has(a.slug.toLowerCase()) ?? before?.list.find(b => b.slug === a.slug)?.hidden) return { slug: a.slug, name, url: this.appUrl(a.slug), hidden: true };
        let icon: string | undefined;
        if (x.links?.icon) {
          try {
            const ir = await get(x.links.icon, token);
            const type = ir.headers.get('content-type') ?? 'image/svg+xml';
            if (ir.ok && /^image\//.test(type)) icon = `data:${type.split(';')[0]};base64,${Buffer.from(await ir.arrayBuffer()).toString('base64')}`;
          } catch { /* no icon: initial letter */ }
        }
        return { slug: a.slug, name, url: this.appUrl(a.slug), icon };
      }));
      const sorted = sortApps(list, sort);
      this.appsCache = { at: Date.now(), url, list: sorted, sort };
      try { fs.mkdirSync(path.dirname(this.appsListFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(this.appsListFile, JSON.stringify({ url, list: sorted, sort }), { mode: 0o600 }); } catch { /* read-only disk */ }
      const apps = shown(sorted);
      this.d.log('apps-listed', { account: this.id, count: apps.length, hidden: list.length - apps.length });
      return { apps };
    } catch (e) {
      this.d.log('apps-error', { account: this.id, error: String(e) });
      return { apps: kept, error: (e as Error).message };
    }
  }

  forgetApps() {
    this.appsCache = undefined;
    fs.rmSync(this.appsListFile, { force: true });
  }
}
