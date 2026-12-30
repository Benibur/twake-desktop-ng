// Office editing in Twake Desktop NG (lot 7): entry point used by the main process.
//   registerOfficeSchemes()  before app 'ready' (privileged schemes of the engines, oo:// for OnlyOffice)
//   const office = new OfficeManager(deps); await office.start()   after 'ready'
//   office.open({ path } | { id } | { drivePath })   docx / xlsx / pptx from the Drive mount or the Drive tree
// See app/README-office.md (French) for the design: engine interface, assets from the platform, switch, journal,
// cooperation with the sync service. Engine-agnostic: the editor product is reached only through OfficeEngine
// (engine.ts), chosen from the registry (registry.ts, engines/index.ts; ADR 026).
import type { AppIconFiles } from '../main/app-icons';
import { app, BrowserWindow, dialog, ipcMain, net, Notification, protocol as electronProtocol, session as electronSession } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { isOfficeExt } from './engine';
import type { OfficeEngine, OfficeExt } from './engine';
import { ENGINES } from './engines';
import { OFFICE_IPC } from './ipc';
import { Journal } from './journal';
import type { JournalEntry } from './journal';
import { drivePathOf, localPathOf, mountItem } from './mount';
import { PlatformApi } from './platform';
import type { AccountProvider, FileMeta } from './platform';
import { allSchemes, detectEngine, selectEngine } from './registry';
import type { EngineChoice } from './registry';
import { EditorSession } from './session';
import type { SessionHost } from './session';
import { ApiStore, MountStore } from './stores';
import type { DocumentStore } from './stores';

export const MIME: Record<OfficeExt, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** Must run before app 'ready' (privileged schemes are registered once for the whole app, all engines at once). */
export function registerOfficeSchemes() { electronProtocol.registerSchemesAsPrivileged(allSchemes(ENGINES)); }

/** office.json: last office server seen, engine the platform was seen to serve, and the engine override setting. */
interface OfficeSettings { serverUrl?: string; engine?: string; detectedEngine?: string }

export interface OfficeDeps {
  userData: string;
  appRoot: string;                 // app/ (dist/main/.. /..)
  distMain: string;                // dist/main (worker + preload bundles)
  account: AccountProvider;
  mountPoint: () => string;
  collaborative: () => boolean;    // preference "officeCollaborative"
  userName: () => string;
  log: (e: string, d?: Record<string, unknown>) => void;
  icon?: Buffer;
  /** Icon of a document's type, by its name (session.ts). */
  docIcon?: (name: string) => Promise<AppIconFiles | null>;
  test: boolean;
}

export type OpenTarget = { path?: string; id?: string; drivePath?: string; newWindow?: boolean; x?: number };

export class OfficeManager {
  readonly engine: OfficeEngine;
  readonly engineChoice: EngineChoice;
  readonly api: PlatformApi;
  readonly journal: Journal;
  private sessions = new Set<EditorSession>();
  private byWc = new Map<number, EditorSession>();
  private isOnline = false;
  private oks = 0;
  private probeTimer: NodeJS.Timeout | null = null;
  private ses: Electron.Session;
  private readonly settingsFile: string;
  private prefetchState: { build?: string; done?: number; total?: number; bytes?: number; result?: unknown; error?: string } = {};
  private flushing = false;

  constructor(private readonly d: OfficeDeps) {
    const root = path.join(d.userData, 'office');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this.settingsFile = path.join(root, 'office.json');
    // Engine: the setting override (office.json "engine", or TDESK_OFFICE_ENGINE), else the one the platform was
    // seen to serve, else OnlyOffice (registry.ts).
    const s = this.settings();
    this.engineChoice = selectEngine(ENGINES, { override: process.env.TDESK_OFFICE_ENGINE || s.engine, detected: s.detectedEngine });
    const desc = ENGINES.find(e => e.id === this.engineChoice.id)!;
    d.log('office-engine', { ...this.engineChoice });
    this.engine = desc.create({
      officeRoot: root, cacheRoot: path.join(root, 'editors', desc.id), appRoot: d.appRoot, distMain: d.distMain,
      resourcesPath: process.resourcesPath, webDir: path.join(d.distMain, '..', 'office', 'web'),
      fetcher: (u, i) => net.fetch(u, { ...i, cache: 'no-store' } as RequestInit), isOnline: () => this.isOnline, log: d.log,
    });
    this.api = new PlatformApi(d.account, (u, i) => net.fetch(u, i));
    this.journal = new Journal(path.join(root, 'journal'));
    this.ses = electronSession.fromPartition('persist:twake-office');
  }

  private settings(): OfficeSettings { try { return JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')); } catch { return {}; } }
  private saveSettings(patch: OfficeSettings) {
    try { fs.writeFileSync(this.settingsFile, JSON.stringify({ ...this.settings(), ...patch }), { mode: 0o600 }); } catch { /* ignore */ }
  }

  async start() {
    this.engine.registerProtocol(this.ses.protocol);
    // In local mode the editor must not need the network: anything that is not the engine's scheme, blob: or data:
    // is blocked and logged.
    const localOk = new RegExp(`^(${this.engine.scheme}|blob|data|devtools|chrome-extension):`);
    this.ses.webRequest.onBeforeRequest((det, cb) => {
      const s = det.webContentsId !== undefined ? this.byWc.get(det.webContentsId) : undefined;
      const local = s?.info()?.mode === 'local';
      const ok = !local || localOk.test(det.url);
      if (!ok) this.d.log('office-blocked-network', { url: det.url.slice(0, 160) });
      cb({ cancel: !ok });
    });
    ipcMain.handle(OFFICE_IPC.info, e => this.byWc.get(e.sender.id)?.info() ?? null);
    ipcMain.on(OFFICE_IPC.event, (e, name: string, data: unknown) => this.byWc.get(e.sender.id)?.onEvent(name, data));
    ipcMain.handle(OFFICE_IPC.save, (e, reason: string, bin: string) => this.byWc.get(e.sender.id)?.save(reason, bin));
    ipcMain.handle(OFFICE_IPC.action, (e, id: string) => this.byWc.get(e.sender.id)?.action(id));
    ipcMain.on(OFFICE_IPC.log, (e, event: string, data: unknown) => this.d.log(`office-host:${event}`, { wc: e.sender.id, ...(data as object) }));
    this.probeTimer = setInterval(() => void this.probe(), 1000);
    await this.probe();
    void this.recover();
    // Editors of the last known office server, kept up to date in the background (first use, or a new version).
    const s = this.settings();
    if (s.serverUrl && this.isOnline) this.onBuildSeen(s.serverUrl);
  }

  online() { return this.isOnline; }

  private async probe() {
    if (!this.d.account()) { this.isOnline = false; return; }
    const ok = await this.api.probe();
    this.oks = ok ? this.oks + 1 : 0;
    // Down at the first failure; back up after 2 successes in a row (avoid flapping).
    const next = ok ? (this.isOnline || this.oks >= 2) : false;
    if (next !== this.isOnline) {
      this.isOnline = next;
      this.d.log('office-network', { online: next });
      if (next) void this.flushPending();
    }
    for (const s of this.sessions) s.onNetwork(this.isOnline);
  }

  /** The office server of the platform was seen: make sure its editors are cached (background). */
  onBuildSeen(serverUrl: string) {
    this.saveSettings({ serverUrl });
    void this.prefetch(serverUrl).catch(() => { /* logged */ });
  }

  /** An answer of the platform's GET /office/:id/open: which engine does the platform serve? Remembered in
   *  office.json; a change of engine takes effect at the next start (the open windows keep theirs). */
  onOpenAnswer(answer: unknown) {
    const detected = detectEngine(ENGINES, answer);
    if (!detected || detected === this.settings().detectedEngine) return;
    this.saveSettings({ detectedEngine: detected });
    this.d.log('office-engine-detected', { detected, active: this.engine.id, override: this.engineChoice.reason === 'override' });
  }

  async prefetch(serverUrl?: string) {
    const url = serverUrl ?? this.settings().serverUrl;
    if (!url) throw new Error('serveur Office de la plateforme inconnu');
    try {
      const build = await this.engine.detectBuild(url);
      this.prefetchState = { build: build.id };
      const r = await this.engine.prefetch(build, p => { this.prefetchState = { build: build.id, ...p }; });
      this.prefetchState = { build: build.id, result: r };
      this.engine.pruneBuilds(2);
      return { build, ...r };
    } catch (e) {
      this.prefetchState = { ...this.prefetchState, error: String(e) };
      this.d.log('prefetch-failed', { error: String(e) });
      throw e;
    }
  }

  private host(): SessionHost {
    return {
      engine: this.engine, api: this.api, journal: this.journal, online: () => this.isOnline, log: this.d.log,
      preloadPath: path.join(this.d.distMain, 'office-preload.cjs'), session: this.ses, icon: this.d.icon, docIcon: this.d.docIcon,
      userName: this.d.userName, onBuildSeen: u => this.onBuildSeen(u), onOpenAnswer: a => this.onOpenAnswer(a), test: this.d.test,
      retarget: async (s, t, reason = 'stay-copy') => {
        const store = await this.resolve(t);
        s.store = store;
        await s.openOnline(reason);
      },
      openOther: async t => { await this.open(t); },
      closed: s => { this.sessions.delete(s); this.byWc.delete(s.win.webContents.id); },
    };
  }

  /** docx / xlsx / pptx → the store that owns it (mount = sync service, else the platform API). */
  async resolve(t: OpenTarget): Promise<DocumentStore> {
    const mp = this.d.mountPoint();
    let p = t.path;
    if (!p && t.drivePath && fs.existsSync(mp)) p = path.join(mp, t.drivePath);
    // By id: a file of the Twake Drive folder of this computer is always handled through the sync service (F.1: the
    // editor uploads itself only for a document that has no file here).
    if (!p && t.id) {
      const lp = await localPathOf(t.id);
      if (lp && fs.existsSync(lp)) p = lp;
    }
    if (p) {
      const ext = path.extname(p).slice(1).toLowerCase();
      if (!isOfficeExt(ext)) throw new Error(`type de fichier non pris en charge : .${ext}`);
      if (drivePathOf(p, mp) === null && !process.env.TDESK_OFFICE_ANY_MOUNT) throw new Error(`« ${p} » n'est pas dans votre Drive (${mp})`);
      const it = await mountItem(p);
      if (!it) throw new Error(`« ${path.basename(p)} » : identifiant Twake introuvable (service de synchronisation arrêté ?)`);
      return new MountStore(p, it.id, it.rev, MIME[ext], this.api);
    }
    let meta: FileMeta;
    if (t.id) meta = await this.api.meta(t.id);
    else if (t.drivePath) meta = await this.api.metaByPath(t.drivePath);
    else throw new Error('aucun document indiqué');
    const ext = path.extname(meta.name).slice(1).toLowerCase();
    if (!isOfficeExt(ext)) throw new Error(`type de fichier non pris en charge : .${ext}`);
    return new ApiStore(meta, this.api);
  }

  async open(t: OpenTarget): Promise<EditorSession> {
    const store = await this.resolve(t);
    if (!t.newWindow) {
      // (A window whose page is gone, e.g. renderer crash, is not reused: a new session is opened.)
      const existing = [...this.sessions].find(s => s.store.id === store.id && !s.win.isDestroyed() && !s.win.webContents.isDestroyed());
      if (existing) { existing.win.show(); existing.win.focus(); return existing; }
    }
    // "Édition collaborative" off only applies to the mount (the sync service sends the saves); without a mount the
    // editor itself must go online to send them.
    return this.startSession(store, this.d.collaborative() || store.kind === 'api', t.x);
  }

  private startSession(store: DocumentStore, preferOnline: boolean, x?: number) {
    const s = new EditorSession(this.host(), store, { x });
    this.sessions.add(s);
    this.byWc.set(s.win.webContents.id, s);
    this.d.log('office-open', { file: store.id, name: store.name, store: store.kind, mountPath: store.mountPath, online: this.isOnline });
    void s.start(preferOnline);
    return s;
  }

  private storeFromJournal(e: JournalEntry): DocumentStore {
    if (e.store === 'mount' && e.mountPath) return new MountStore(e.mountPath, e.fileId, e.baseRev, e.mime, this.api);
    const meta: FileMeta = { id: e.fileId, rev: e.baseRev, md5: '', name: e.name, dirId: '', mime: e.mime, size: 0, uploadedBy: null, updatedAt: '' };
    return new ApiStore(meta, this.api);
  }

  /** Start-up: documents left "editing" by a crash → offer to recover them (reopened in the local editor). */
  private async recover() {
    const crashed = this.journal.list().filter(e => e.state === 'editing');
    for (const e of crashed) {
      const j = this.journal.load(e.fileId);
      if (!j?.bin) { this.journal.update(e.fileId, { state: 'pending' }); continue; }
      let choice = 0;
      if (!(this.d.test && process.env.TDESK_OFFICE_RECOVER === 'auto')) {
        choice = (await dialog.showMessageBox({ type: 'question', buttons: ['Récupérer', 'Plus tard'], defaultId: 0, cancelId: 1,
          title: 'Twake Desktop NG', message: `« ${e.name} » n'a pas été fermé correctement.`,
          detail: `Vos modifications du ${new Date(e.snapshotAt ?? e.updatedAt).toLocaleString('fr-FR')} ont été conservées sur cet ordinateur. Voulez-vous rouvrir le document pour les récupérer ?` })).response;
      }
      this.d.log('office-recover', { file: e.fileId, choice: choice === 0 ? 'recover' : 'later' });
      if (choice !== 0) { this.journal.update(e.fileId, { state: 'pending' }); continue; }
      const store = this.storeFromJournal(e);
      const s = new EditorSession(this.host(), store);
      this.sessions.add(s); this.byWc.set(s.win.webContents.id, s);
      try {
        const bytes = await this.engine.converter.fromInternal(j.bin, e.ext, j.media);
        await s.openLocal(e.origin, bytes, { cls: 'info', title: 'Document récupéré.', text: ' Vos modifications non envoyées ont été restaurées ; elles seront envoyées au retour du réseau.', actions: [{ id: 'dismiss', label: 'Compris' }] });
      } catch (err) { this.d.log('office-recover-failed', { file: e.fileId, error: String(err) }); }
    }
  }

  /** Documents closed while not yet sent back: sent in the background as soon as the platform is reachable. */
  private async flushPending() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const e of this.journal.list().filter(x => x.state === 'pending')) {
        if ([...this.sessions].some(s => s.store.id === e.fileId)) continue;
        const j = this.journal.load(e.fileId);
        if (!j?.bin) { this.journal.clear(e.fileId); continue; }
        try {
          const bytes = await this.engine.converter.fromInternal(j.bin, e.ext, j.media);
          const r = await this.storeFromJournal(e).sendBack(bytes, { baseRev: e.baseRev, switched: e.origin === 'switched', cutAt: e.cutAt, aloneAtCut: e.aloneAtCut }, this.d.userName(), this.d.log);
          this.d.log('office-pending-sent', { file: e.fileId, ...r });
          this.journal.clear(e.fileId);
          if (r.result === 'conflict' && Notification.isSupported()) {
            new Notification({ title: `« ${e.name} » a été modifié par d'autres`, body: `Votre version est enregistrée sous « ${r.copyName} ». Rien n'est perdu.` }).show();
          }
        } catch (err) { this.d.log('office-pending-failed', { file: e.fileId, error: String(err) }); }
      }
    } finally { this.flushing = false; }
  }

  /** Test hooks (TDESK_TEST=1): globalThis.__tdesk.office. */
  testHooks() {
    const find = (id: string) => [...this.sessions].find(s => s.store.id === id || String(s.win.id) === id);
    return {
      open: async (t: OpenTarget) => (await this.open(t)).state(),
      sessions: () => [...this.sessions].map(s => s.state()),
      state: (id: string) => find(id)?.state() ?? null,
      online: () => this.isOnline,
      prefetch: async (u?: string) => { const r = await this.prefetch(u); return { ...r, missing: r.missing.length, dir: this.engine.buildDir(r.build) }; },
      prefetchState: () => this.prefetchState,
      builds: () => this.engine.builds(),
      extractContains: async (id: string, texts: string[]) => {
        const s = find(id);
        if (!s) throw new Error('no session ' + id);
        const x = await s.extract();
        return { chars: x.bin.length, origin: x.origin, found: Object.fromEntries(texts.map(t => [t, this.engine.documentContains(x.bin, t)])) };
      },
      journal: () => this.journal.list(),
      journalContains: (id: string, texts: string[]) => {
        const j = this.journal.load(id);
        if (!j?.bin) return null;
        const bin = Buffer.from(j.bin).toString('latin1');
        return Object.fromEntries(texts.map(t => [t, this.engine.documentContains(bin, t)]));
      },
      x2t: () => this.engine.diagnostics().converter,
      fonts: () => this.engine.diagnostics().fonts,
      engine: () => ({ ...this.engineChoice, label: this.engine.label }),
      crash: () => { for (const s of this.sessions) s.abandon(); app.exit(9); },
      windows: () => BrowserWindow.getAllWindows().map(w => ({ id: w.id, title: w.getTitle() })),
    };
  }

  dispose() {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.engine.dispose();
  }
}

