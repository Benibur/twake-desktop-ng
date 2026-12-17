// One document in one editor window: online (collaborative, platform's Document Server) ⇄ local (embedded editor).
//
//   opening ─┬─> online ──(onInfo disconnected / probe fails)──> recon ──(3 s grace, still cut)──> switching ──> local(switched)
//            │      ^                                              └──(reconnected)──> online
//            │      └───────────────(uploaded, automatic return)─── uploading <──(network back)── local
//            └─> local(cold: opened offline, or online impossible)                       └──(changed by others)──> diverged
//
// The document is read from the ONLINE editor's memory at the switch (asc_nativeGetFile through webFrameMain, works
// cross-origin, unsent changes included), converted by x2t (utilityProcess) and reopened locally in the same window.
// Local edits are snapshotted into the crash-safety journal; where saves go is the store's business (stores.ts).
import { BrowserWindow, nativeImage } from 'electron';
import type { WebContents, WebFrameMain } from 'electron';
import type { EditorBuild, OfficeEngine } from './engine';
import type { Banner, ChromeState, HostInfo } from './ipc';
import { OFFICE_IPC } from './ipc';
import type { Journal } from './journal';
import type { FileMeta, PlatformApi } from './platform';
import { EditLock, mountItem } from './mount';
import { authorOf } from './platform';
import { MountStore } from './stores';
import type { DocumentStore, SendBackResult } from './stores';
import { x2tCompat } from './x2t';

export type Mode = 'opening' | 'online' | 'recon' | 'switching' | 'local' | 'uploading' | 'diverged' | 'error' | 'closed';
export const GRACE_MS = Number(process.env.TDESK_OFFICE_GRACE_MS || 3000); // Ben, 2026-12-14

export interface SessionHost {
  engine: OfficeEngine;
  api: PlatformApi;
  journal: Journal;
  online(): boolean;
  log(e: string, d?: Record<string, unknown>): void;
  preloadPath: string;
  session: Electron.Session;
  icon?: Buffer;
  userName(): string;
  onBuildSeen(serverUrl: string): void;
  /** The window now edits another document (our conflict copy), reopened in collaborative mode. */
  retarget(s: EditorSession, target: { path?: string; id?: string }, reason?: string): Promise<void>;
  /** Opens another document in its own window (« ouvrir sa version »). */
  openOther(target: { path?: string; id?: string }): Promise<void>;
  closed(s: EditorSession): void;
  test: boolean;
}

const MODE_HELP = {
  collab: 'Vos modifications sont enregistrées dans Twake Drive en continu, et les autres participants les voient en temps réel. Si le réseau est coupé, le document passe en mode local au bout de quelques secondes, sans perte.',
  local: 'Le document est édité sur cet ordinateur, sans réseau. Vos modifications sont enregistrées ici et seront envoyées au retour du réseau ; l\'édition collaborative reprendra alors.',
};

export class EditorSession {
  mode: Mode = 'opening';
  origin: 'cold' | 'switched' | null = null;
  readonly win: BrowserWindow;
  private hostInfo: HostInfo | null = null;
  private ui: ChromeState = { pill: { cls: 'loading', text: 'Ouverture…' }, saved: '', avatars: [], banner: null, modeHelp: '' };
  // online
  R0: string | null = null;
  ooKeys: string[] = [];
  participants: string[] = [];
  serverUrl: string | null = null;
  private onlineMedia: Record<string, Uint8Array> = {};
  private lastSaved: Uint8Array | null = null;     // last version saved on the platform (fallback of the switch)
  cut: { at: number; src: string; alone: boolean } | null = null;
  private graceTimer: NodeJS.Timeout | null = null;
  private editorDisconnected = false;
  private watchTimer: NodeJS.Timeout | null = null;
  private metaTimer: NodeJS.Timeout | null = null;
  // local
  localKey: string | null = null;
  private build: EditorBuild | null = null;
  private localMedia: Record<string, Uint8Array> = {};
  conflict: { copyName: string; copyPath?: string; copyId?: string } | null = null;
  lastError: string | null = null;
  readonly timings: Record<string, number> = {};
  private readyWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private busy = false;
  private savedAtChange = -1;
  private stayLocal = false;    // preference "édition collaborative" off: local editing only (the service uploads)   // fake server's change counter at the last local save
  private closing = false;
  private retryTimer: NodeJS.Timeout | null = null;
  /** Edit lock of the file while it is edited locally from the Twake Drive folder (cold origin), see mount.ts. */
  private lock: EditLock | null = null;
  /** Server version of the original, after we went on in our conflict copy (« ouvrir sa version »). */
  theirs: { id: string; path?: string; author: string | null } | null = null;
  private watchingUpload = false;

  constructor(private readonly h: SessionHost, public store: DocumentStore, opts: { x?: number; label?: string } = {}) {
    this.win = new BrowserWindow({
      width: 1400, height: 900, x: opts.x, y: opts.x !== undefined ? 0 : undefined, title: `${store.name} — Twake Desktop NG`, show: true,
      autoHideMenuBar: true, backgroundColor: '#ffffff', icon: h.icon ? nativeImage.createFromBuffer(h.icon) : undefined,
      webPreferences: { preload: h.preloadPath, session: h.session, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    this.win.setMenu(null);
    // The editor asks "leave the page?" when it has unsent changes: we handle saving ourselves (close(), switch).
    this.win.webContents.on('will-prevent-unload', e => e.preventDefault());
    this.win.on('page-title-updated', e => e.preventDefault()); // the title shows the file and the mode (setUi)
    this.win.webContents.on('render-process-gone', (_e, d) => this.log('render-gone', { reason: d.reason }));
    this.win.on('close', e => { if (!this.closing) { e.preventDefault(); void this.close(); } });
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  }

  get wc(): WebContents { return this.win.webContents; }
  log(e: string, d: Record<string, unknown> = {}) { this.h.log(e, { file: this.store.id, mode: this.mode, ...d }); }

  // ---------------------------------------------------------------- chrome
  private setUi(patch: Partial<ChromeState>) {
    this.ui = { ...this.ui, ...patch };
    if (!this.win.isDestroyed()) {
      this.win.setTitle(`${this.store.name} — ${this.ui.pill.text} — Twake Desktop NG`);
      this.wc.send(OFFICE_IPC.ui, { ...this.ui, title: this.store.name });
    }
  }
  private setMode(m: Mode, d: Record<string, unknown> = {}) { this.mode = m; this.log('mode', d); }
  info(): HostInfo | null { return this.hostInfo ? { ...this.hostInfo, ui: { ...this.ui, title: this.store.name } } : null; }
  state() {
    return { mode: this.mode, origin: this.origin, fileId: this.store.id, name: this.store.name, store: this.store.kind, mountPath: this.store.mountPath,
      R0: this.R0, ooKeys: this.ooKeys, participants: this.participants, cut: this.cut, conflict: this.conflict, lastError: this.lastError,
      timings: this.timings, ui: this.ui, winId: this.win.isDestroyed() ? null : this.win.id, build: this.build?.id ?? null, serverUrl: this.serverUrl };
  }

  private waitReady(timeoutMs = 90000): Promise<void> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.readyWaiter = null; reject(new Error('l\'éditeur ne s\'est pas ouvert à temps')); }, timeoutMs);
      this.readyWaiter = { resolve: () => { clearTimeout(t); resolve(); }, reject: e => { clearTimeout(t); reject(e); } };
    });
  }

  // ---------------------------------------------------------------- start
  async start(preferOnline: boolean) {
    this.stayLocal = !preferOnline;
    // B.4: a document edited here whose content is in the cache stays fresh there (Document Server saves).
    void this.store.keepFresh?.(this.h.log);
    try {
      if (preferOnline && this.h.online() && (await this.store.readyForOnline?.(this.h.log) ?? true)) {
        try { await this.openOnline('start'); return; } catch (e) { this.log('online-open-failed', { error: String(e) }); if (this.h.online() && !/fetch|network|timeout|ERR_/i.test(String(e))) throw e; }
      }
      // Local editing of the file of the Twake Drive folder: lock it BEFORE reading it, so that the service never
      // replaces it under the editor (a server change meanwhile is held back, then becomes a conflict copy).
      await this.takeLock();
      const { bytes, savedAt } = await this.store.readOffline({ offline: !this.h.online() });
      const when = savedAt ? ` (version du ${savedAt.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' })} à ${savedAt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })})` : '';
      await this.openLocal('cold', bytes, { cls: 'info', title: 'Ouvert depuis votre copie hors ligne', text: `${when}. Vos modifications seront envoyées au retour du réseau ; l'édition collaborative reprendra alors.` });
    } catch (e) {
      // EIO from the mount: the file (or its latest version) was never downloaded, it is not available offline.
      if ((e as NodeJS.ErrnoException).code === 'EIO') e = new Error('ce document n\'est pas disponible hors ligne (sa dernière version n\'a pas été téléchargée sur cet ordinateur). Reconnectez-vous, ou gardez-le hors ligne depuis le Drive');
      this.fail(e, 'Impossible d\'ouvrir le document');
    }
  }

  // ---------------------------------------------------------------- edit lock (twake-sync, ADR 016)
  private async takeLock() {
    if (this.lock || !(this.store instanceof MountStore)) return;
    this.lock = await EditLock.begin({ local_path: this.store.mountPath }, (e, d) => this.log(e, d));
  }
  private async releaseLock() {
    const l = this.lock;
    this.lock = null;
    await l?.end();
  }

  private fail(e: unknown, title: string) {
    void this.releaseLock();
    this.lastError = String((e as Error)?.message ?? e);
    this.setMode('error', { error: this.lastError });
    this.setUi({ pill: { cls: 'diverged', text: 'Erreur' }, banner: { cls: 'err', title: `${title}.`, text: ` ${this.lastError}` } });
    if (!this.hostInfo && !this.win.isDestroyed()) {
      // No editor page yet: show the host page without editor (title bar + error banner).
      this.hostInfo = { mode: 'online', error: true, title: this.store.name, ext: this.store.ext, ui: this.ui, credit: this.credit() };
      void this.win.loadURL(`${this.h.engine.scheme}://app/local/editor.html`).catch(() => {});
    }
  }

  private credit() { return { label: `Éditeur basé sur ${this.h.engine.label}`, notice: this.h.engine.licenseNotice }; }

  // ---------------------------------------------------------------- online
  async openOnline(reason: string) {
    const t0 = Date.now();
    this.setMode('opening', { reason });
    // Online, the Document Server saves and the service pulls its versions: nothing to hold back any more.
    await this.releaseLock();
    this.setUi({ pill: { cls: 'loading', text: 'Ouverture…' }, banner: reason === 'return' ? { cls: 'brand', title: 'Retour en ligne.', text: ' Réouverture en mode collaboratif…' } : this.ui.banner });
    let meta: FileMeta | null = null;
    // Right after an upload, the Document Server may still be closing the previous session of the document: the
    // editor then never gets ready. Retry with a fresh configuration (GET /office/:id/open) a few times.
    const attempts = reason === 'start' ? 1 : 4;
    for (let attempt = 1; ; attempt++) {
      try {
        meta = await this.h.api.meta(this.store.id);
        this.R0 = meta.rev;
        const oc = this.h.engine.onlineConfig(await this.h.api.officeOpen(this.store.id));
        this.serverUrl = oc.serverUrl;
        this.h.onBuildSeen(oc.serverUrl);
        this.ooKeys.push(oc.key);
        this.log('office-config', { reason, attempt, key: oc.key, rev: meta.rev, server: oc.serverUrl });
        this.hostInfo = { mode: 'online', title: this.store.name, ext: this.store.ext, apiUrl: oc.apiUrl, config: oc.config, ui: this.ui, credit: this.credit() };
        const ready = this.waitReady(attempts > 1 ? 25000 : 90000);
        this.origin = null; this.cut = null; this.editorDisconnected = false; this.conflict = null;
        await this.win.loadURL(`${this.h.engine.scheme}://app/local/editor.html`);
        await ready;
        break;
      } catch (e) {
        this.log('online-open-attempt-failed', { attempt, error: String(e) });
        if (attempt >= attempts) throw e;
        await new Promise(r => setTimeout(r, 3000 * attempt));
      }
    }
    this.timings.onlineReadyMs = Date.now() - t0;
    await this.installWatch();
    this.setMode('online', { reason, key: this.ooKeys.at(-1), ms: this.timings.onlineReadyMs });
    this.setUi({ pill: { cls: 'collab', text: 'Collaboratif' }, saved: 'Enregistré dans Twake Drive', banner: null, modeHelp: MODE_HELP.collab });
    this.startOnlineLoops();
    void this.keepFallback(meta!);
  }

  /** Last saved version + its images: fallback if the extraction fails, and the images x2t needs at the switch. */
  private async keepFallback(meta: FileMeta) {
    try {
      const bytes = await this.h.api.download(this.store.id);
      this.lastSaved = bytes;
      await this.store.rememberOnline?.(bytes, meta);
      this.onlineMedia = (await this.h.engine.converter.toInternal(bytes, this.store.ext)).media;
    } catch (e) { this.log('fallback-failed', { error: String(e) }); }
  }

  private editorFrame(): WebFrameMain | undefined {
    if (this.win.isDestroyed()) return undefined;
    return this.wc.mainFrame.framesInSubtree.find(f => f.name === this.h.engine.editorFrameName);
  }

  private async installWatch() {
    const f = this.editorFrame();
    if (!f) return;
    // Observe the real editor with its public callbacks: participants (avatars, D2 bis "alone") and disconnection.
    await f.executeJavaScript(`(() => {
      const a = (window.Asc && Asc.editor) || window.editor || window.editorCell;
      const W = window.__tdoWatch = { users: null, disconnected: false, events: [] };
      const A = Asc.c_oAscAsyncAction;
      a.asc_registerCallback('asc_onCoAuthoringDisconnect', () => { W.disconnected = true; W.events.push('coAuthoringDisconnect'); });
      a.asc_registerCallback('asc_onStartAction', (t, id) => { if (id === A.Disconnect) { W.disconnected = true; W.events.push('startDisconnect'); } });
      a.asc_registerCallback('asc_onEndAction', (t, id) => { if (id === A.Disconnect) { W.disconnected = false; W.events.push('endDisconnect'); } });
      a.asc_registerCallback('asc_onAuthParticipantsChanged', users => {
        W.users = Object.values(users || {}).map(u => ({ name: u.asc_getUserName ? u.asc_getUserName() : '', view: !!(u.asc_getView && u.asc_getView()) })); });
      a.asc_coAuthoringGetUsers();
      return true; })()`).catch(e => this.log('watch-install-failed', { error: String(e) }));
  }

  private startOnlineLoops() {
    this.stopOnlineLoops();
    this.watchTimer = setInterval(() => void this.pollWatch(), 500);
    this.metaTimer = setInterval(() => void this.pollMeta(), 5000);
  }
  private stopOnlineLoops() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.metaTimer) clearInterval(this.metaTimer);
    this.watchTimer = this.metaTimer = null;
  }

  private async pollWatch() {
    if (!['online', 'recon'].includes(this.mode)) return;
    const f = this.editorFrame();
    if (!f) return;
    type Watch = { users: { name: string; view: boolean }[] | null; disconnected: boolean; events: string[] };
    let w: Watch | null = null;
    try {
      w = (await f.executeJavaScript(`(() => { const W = window.__tdoWatch; if (!W) return null;
        try { ((window.Asc && Asc.editor) || window.editor || window.editorCell).asc_coAuthoringGetUsers(); } catch (e) {}
        return { users: W.users, disconnected: W.disconnected, events: W.events.splice(0) }; })()`)) as Watch | null;
    } catch { return; }
    if (!w) return;
    for (const e of w.events) this.log('editor-event', { name: e });
    if (w.users) {
      const names = w.users.map(u => u.name);
      if (names.join('|') !== this.participants.join('|')) { this.participants = names; this.log('participants', { names }); this.setUi({ avatars: names }); }
    }
    if (w.disconnected && !this.editorDisconnected) { this.editorDisconnected = true; this.signalCut('editor'); }
  }

  private async pollMeta() {
    if (this.mode !== 'online') return;
    try {
      const m = await this.h.api.meta(this.store.id);
      if (this.mode === 'online' && m.rev !== this.R0) { this.log('rev-changed-online', { from: this.R0, to: m.rev, uploadedBy: m.uploadedBy }); this.R0 = m.rev; }
    } catch { /* offline: the probe handles it */ }
  }

  // ---------------------------------------------------------------- cut → local
  signalCut(src: string) {
    if (this.mode !== 'online') return;
    this.cut = { at: Date.now(), src, alone: this.participants.length <= 1 };
    this.setMode('recon', { src, participants: this.participants.length });
    const secs = Math.round(GRACE_MS / 1000);
    this.setUi({ pill: { cls: 'recon', text: 'Reconnexion…' }, saved: 'Édition suspendue',
      banner: { cls: 'warn', title: 'Connexion perdue.', text: ' L\'édition est suspendue quelques secondes. Si le réseau ne revient pas, le document passe en mode local, sans perte.', small: `Bascule dans ${secs} s` } });
    this.graceTimer = setTimeout(() => void this.afterGrace(), GRACE_MS);
  }

  private reconnected(src: string) {
    if (this.mode !== 'recon') return;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.log('cut-recovered', { src, afterMs: this.cut ? Date.now() - this.cut.at : null });
    this.cut = null; this.editorDisconnected = false;
    this.setMode('online', { reason: 'reconnected' });
    this.setUi({ pill: { cls: 'collab', text: 'Collaboratif' }, saved: 'Enregistré dans Twake Drive', banner: null });
  }

  private async afterGrace() {
    if (this.mode !== 'recon') return;
    if (this.h.online() && !this.editorDisconnected) return this.reconnected('grace');
    try { await this.switchToLocal(); } catch (e) { this.fail(e, 'La bascule en mode local a échoué'); }
  }

  /** Reads the current document from the editor's memory (online or local frame), internal format. */
  async extract(): Promise<{ bin: string; ms: number; origin: string }> {
    const f = this.editorFrame();
    if (!f) throw new Error('pas de cadre d\'éditeur');
    const t = Date.now();
    const r = (await f.executeJavaScript(`(() => ({ b: ${this.h.engine.extractExpression}, origin: location.origin }))()`)) as { b: string; origin: string };
    return { bin: r.b as string, ms: Date.now() - t, origin: r.origin as string };
  }

  /** Number of change batches the local editor sent to its fake server (-1 if unknown). */
  private async changeCount(): Promise<number> {
    try { return Number(await this.editorFrame()?.executeJavaScript('window.__tdoServer ? window.__tdoServer.changeEvents : -1') ?? -1); } catch { return -1; }
  }

  private async binToFile(bin: string, media: Record<string, Uint8Array>): Promise<Uint8Array> {
    const fmt = this.h.engine.internalFormat(bin);
    const c = x2tCompat(this.build?.version ?? this.serverBuildVersion(), fmt);
    if (!c.ok) throw new Error(`conversion impossible : ${c.reason}`);
    return this.h.engine.converter.fromInternal(Buffer.from(bin, 'latin1'), this.store.ext, media);
  }
  private serverBuildVersion() { return this.h.engine.cachedBuild(this.serverUrl ?? undefined)?.version ?? '0'; }

  async switchToLocal() {
    this.setMode('switching');
    this.stopOnlineLoops();
    const t0 = Date.now();
    let bytes: Uint8Array | null = null, source = 'memory';
    try {
      const x = await this.extract();
      this.log('extract', { origin: x.origin, head: x.bin.slice(0, 12), chars: x.bin.length, ms: x.ms });
      this.timings.extractMs = x.ms;
      this.h.journal.begin({ fileId: this.store.id, name: this.store.name, ext: this.store.ext, mime: this.store.mime, store: this.store.kind, mountPath: this.store.mountPath,
        origin: 'switched', baseRev: this.R0 ?? this.store.baseRev, cutAt: this.cut?.at ?? Date.now(), aloneAtCut: this.cut?.alone ?? null }, this.onlineMedia);
      this.h.journal.snapshot(this.store.id, x.bin);
      const tc = Date.now();
      bytes = await this.binToFile(x.bin, this.onlineMedia);
      this.timings.x2tToOoxmlMs = Date.now() - tc;
    } catch (e) {
      this.log('extract-failed', { error: String(e) });
      bytes = this.lastSaved; source = 'last-saved';
      if (!bytes) throw new Error('document illisible dans l\'éditeur en ligne, et aucune version enregistrée disponible');
      this.h.journal.begin({ fileId: this.store.id, name: this.store.name, ext: this.store.ext, mime: this.store.mime, store: this.store.kind, mountPath: this.store.mountPath,
        origin: 'switched', baseRev: this.R0 ?? this.store.baseRev, cutAt: this.cut?.at ?? Date.now(), aloneAtCut: this.cut?.alone ?? null });
    }
    await this.openLocal('switched', bytes, source === 'memory'
      ? { cls: 'info', title: 'Vous êtes passé en mode local.', text: ' Le document est enregistré sur cet ordinateur. Les autres ne voient plus vos modifications ; elles seront envoyées au retour du réseau.', actions: [{ id: 'dismiss', label: 'Compris' }] }
      : { cls: 'err', title: 'Vous êtes passé en mode local.', text: ' Le document n\'a pas pu être repris de l\'éditeur en ligne : la dernière version enregistrée a été rouverte, les modifications des dernières secondes sont perdues.', actions: [{ id: 'dismiss', label: 'Compris' }] });
    this.timings.switchMs = Date.now() - t0;
    this.timings.cutToLocalMs = this.cut ? Date.now() - this.cut.at : 0;
    this.log('local-ready', { source, switchMs: this.timings.switchMs, cutToLocalMs: this.timings.cutToLocalMs });
  }

  // ---------------------------------------------------------------- local
  async openLocal(origin: 'cold' | 'switched', bytes: Uint8Array, banner: Banner | null) {
    const t0 = Date.now();
    // Cold: the editor works on the file of the Twake Drive folder (recovery after a crash included). Switched: its
    // content lives in the journal until the return, and the service must pull our session's final save: no lock.
    if (origin === 'cold') await this.takeLock();
    const build = this.h.engine.cachedBuild(this.serverUrl ?? undefined);
    if (!build) throw new Error('l\'éditeur hors ligne n\'est pas encore disponible sur cet ordinateur : ouvrez une première fois un document en ligne');
    this.build = build;
    const c = await this.h.engine.converter.toInternal(bytes, this.store.ext);
    // (The format rule applies to what the EDITOR produces, checked at each extraction in binToFile; this bin comes from x2t.)
    const compat = x2tCompat(build.version);
    this.log('x2t-compat', { editor: build.version, x2t: this.h.engine.converter.info().version, x2tOutput: this.h.engine.internalFormat(c.bin), compat });
    if (!compat.ok) throw new Error(`éditeur ${build.version} et convertisseur incompatibles (${compat.reason})`);
    const key = `L${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    if (this.localKey) this.h.engine.dropDocument(this.localKey);
    this.localKey = key;
    this.localMedia = c.media;
    const url = this.h.engine.addDocument({ key, ext: this.store.ext, title: this.store.name, bin: c.bin, media: c.media }, build);
    this.origin = origin;
    if (origin === 'cold' || !this.h.journal.entry(this.store.id)) {
      this.h.journal.begin({ fileId: this.store.id, name: this.store.name, ext: this.store.ext, mime: this.store.mime, store: this.store.kind, mountPath: this.store.mountPath,
        origin, baseRev: this.store.baseRev, cutAt: null, aloneAtCut: null }, c.media);
    } else this.h.journal.addMedia(this.store.id, c.media);
    this.hostInfo = { mode: 'local', title: this.store.name, ext: this.store.ext, documentType: { docx: 'word', xlsx: 'cell', pptx: 'slide' }[this.store.ext],
      key, docUrl: url.replace(/\/local\/editor\.html$/, `/doc/${key}/Editor.bin`), media: Object.keys(c.media), userName: this.h.userName(),
      buildVersion: build.version.split('-')[0], ui: this.ui, credit: this.credit() };
    this.setUi({ pill: { cls: 'local', text: 'Local · hors ligne' }, saved: 'Enregistré sur cet ordinateur', avatars: [this.h.userName()], banner, modeHelp: MODE_HELP.local });
    const ready = this.waitReady();
    await this.win.loadURL(url);
    await ready;
    this.timings.localOpenMs = Date.now() - t0;
    this.setMode('local', { origin, ms: this.timings.localOpenMs, build: build.id });
    this.h.journal.update(this.store.id, { state: 'editing', pid: process.pid });
  }

  private allMedia() { return { ...this.localMedia, ...(this.localKey ? this.h.engine.documentMedia(this.localKey) : {}) }; }

  /** Ctrl+S in the local editor (bin read from memory by the host page). */
  async save(reason: string, bin: string) {
    if (!['local', 'diverged', 'uploading'].includes(this.mode)) return { ok: false };
    const n = await this.changeCount();
    this.h.journal.snapshot(this.store.id, bin);
    this.h.journal.addMedia(this.store.id, this.allMedia());
    const bytes = await this.binToFile(bin, this.allMedia());
    if (this.mode === 'uploading') return { ok: true }; // the upload in progress re-reads the document at its end
    const r = await this.store.saveLocal(bytes, this.origin ?? 'cold');
    this.savedAtChange = n;
    this.log('local-save', { reason, bytes: bytes.length, where: r.where, changes: n });
    if (r.where === 'conflict-copy') {
      // The original changed on the server while we edited: our version is (now) in a conflict copy; the window goes
      // on with it (F.2 / F.3), never over the server version.
      void this.continueOnCopy({ result: 'conflict', copyName: r.copyName, copyPath: r.copyPath },
        r.retargeted ? { id: r.origId!, path: r.origPath } : { id: this.store.id, path: this.store.mountPath }, 'editing');
    } else {
      this.setUi({ saved: 'Enregistré sur cet ordinateur' });
      // Always local (preference) while online: the service uploads at once; if the server changed meanwhile, it
      // makes the conflict copy of our version: follow it.
      if (r.where === 'mount' && this.stayLocal && this.h.online()) void this.watchUpload();
    }
    return { ok: true, where: r.where };
  }

  /** Burst of changes in the local editor: snapshot into the journal (crash safety). */
  private async snapshot() {
    if (this.mode !== 'local' && this.mode !== 'diverged') return;
    try {
      const x = await this.extract();
      this.h.journal.snapshot(this.store.id, x.bin);
      this.log('journal-snapshot', { chars: x.bin.length, ms: x.ms });
    } catch (e) { this.log('journal-snapshot-failed', { error: String(e) }); }
  }

  // ---------------------------------------------------------------- network back → upload → online
  onNetwork(online: boolean) {
    if (!online && this.mode === 'online') this.signalCut('probe');
    if (online && this.mode === 'recon' && !this.editorDisconnected) this.reconnected('probe');
    if (online && this.mode === 'local' && !this.busy && !this.closing && !this.stayLocal) void this.goBackOnline();
  }

  async goBackOnline() {
    if (this.busy || this.mode !== 'local') return;
    this.busy = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const t0 = Date.now();
    this.setMode('uploading');
    this.setUi({ pill: { cls: 'sync', text: 'Envoi…' }, saved: 'Envoi de vos modifications',
      banner: { cls: 'brand', title: 'Réseau rétabli.', text: ' Envoi de votre version, puis retour au mode collaboratif. Vous pouvez continuer à écrire.' } });
    const entry = this.h.journal.entry(this.store.id);
    const orig = { id: this.store.id, path: this.store.mountPath };
    let ctx = { baseRev: entry?.baseRev ?? this.store.baseRev, switched: this.origin === 'switched', cutAt: entry?.cutAt ?? this.cut?.at ?? null, aloneAtCut: entry?.aloneAtCut ?? this.cut?.alone ?? null };
    try {
      for (let round = 0; round < 5; round++) {
        const n0 = await this.changeCount();
        let bytes: Uint8Array | null = null;
        // Opened offline from the mount and unchanged since the last Ctrl+S: already handed to the sync service.
        if (!(round === 0 && this.origin === 'cold' && this.store.kind === 'mount' && n0 >= 0 && n0 === this.savedAtChange)) {
          const x = await this.extract();
          this.h.journal.snapshot(this.store.id, x.bin);
          bytes = await this.binToFile(x.bin, this.allMedia());
        }
        const r = await this.store.sendBack(bytes, ctx, this.h.userName(), (e, d) => this.log(e, d));
        this.log('send-back', { round, ...r, wrote: !!bytes, ms: Date.now() - t0 });
        if (r.result === 'conflict') {
          this.h.journal.clear(this.store.id); this.timings.uploadMs = Date.now() - t0;
          this.busy = false;
          return await this.continueOnCopy(r, orig, 'absence');
        }
        // Typed during the upload? Send again, based on the revision we just wrote.
        const n1 = await this.changeCount();
        if (n1 === n0) break;
        this.savedAtChange = -1;
        this.log('changed-during-upload', { round, n0, n1 });
        ctx = { baseRev: r.rev, switched: false, cutAt: null, aloneAtCut: null };
        this.store.baseRev = r.rev;
      }
      this.timings.uploadMs = Date.now() - t0;
      this.h.journal.clear(this.store.id);
      const tr = Date.now();
      await this.openOnline('return');
      this.timings.returnOnlineMs = Date.now() - tr;
      this.setUi({ banner: { cls: 'ok', title: 'De retour en mode collaboratif.', text: ' Votre version a été envoyée dans Twake Drive.', actions: [{ id: 'dismiss', label: 'OK' }] } });
    } catch (e) {
      this.lastError = String((e as Error).message ?? e);
      this.log('upload-error', { error: this.lastError });
      if (this.localKey && this.hostInfo?.mode === 'local') {
        this.setMode('local', { uploadError: this.lastError });
        this.setUi({ pill: { cls: 'local', text: 'Local · hors ligne' }, saved: 'Enregistré sur cet ordinateur',
          banner: { cls: 'err', title: 'L\'envoi a échoué.', text: ` ${this.lastError}. Nouvel essai dans 30 s ; vos modifications restent sur cet ordinateur.` } });
        this.retryTimer = setTimeout(() => { if (this.h.online()) void this.goBackOnline(); }, 30000);
      } else {
        this.fail(e, 'Retour en ligne impossible');
        this.setUi({ banner: { ...this.ui.banner!, text: `${this.ui.banner!.text} Votre version est bien enregistrée dans Twake Drive.`, actions: [{ id: 'retry-online', label: 'Réessayer', primary: true }] } });
      }
    } finally { this.busy = false; }
  }

  /** Real conflict (F.2, Ben 2026-12-15): our version is the conflict copy « … (conflit <Nom> AAAA-MM-JJ) », the
   *  original keeps the server version. The window stays on OUR version: the copy, reopened in collaborative mode
   *  (or kept in local mode when "always local" / offline), with « Modifié par <nom> pendant votre absence : ouvrir
   *  sa version ». Falls back to the "diverged" banner if the copy cannot be reopened. */
  private async continueOnCopy(r: Extract<SendBackResult, { result: 'conflict' }>, orig: { id: string; path?: string }, when: 'absence' | 'editing') {
    this.conflict = { copyName: r.copyName, copyPath: r.copyPath, copyId: r.copyId };
    const t0 = Date.now();
    let author: string | null = null;
    try { author = authorOf(await this.h.api.meta(orig.id), this.h.api.instance); } catch { /* offline: unknown */ }
    this.theirs = { id: orig.id, path: orig.path, author };
    const store = this.store;
    this.log('continue-on-copy', { copy: r.copyName, orig: orig.id, author, when });
    try {
      let copyId = r.copyId;
      if (store instanceof MountStore && r.copyPath) {
        // The copy is a new file of the Twake Drive folder: the service uploads it (server id needed online).
        // Online: wait for its server id (the window, the lock and « ouvrir sa version » refer to it).
        const online = this.h.online();
        const it = online ? await store.uploaded(r.copyPath) : await mountItem(r.copyPath);
        copyId = it?.id ?? copyId;
        if (store.mountPath !== r.copyPath) store.retarget(r.copyPath, it?.id ?? store.id, it?.rev ?? '');
        if (this.mode === 'local' && store.id !== orig.id) {
          // The crash-safety journal follows the document being edited.

          this.h.journal.clear(orig.id);
          this.h.journal.begin({ fileId: store.id, name: store.name, ext: store.ext, mime: store.mime, store: 'mount', mountPath: store.mountPath,
            origin: 'cold', baseRev: store.baseRev, cutAt: null, aloneAtCut: null }, this.allMedia());
          this.h.journal.update(store.id, { state: 'editing', pid: process.pid });
        }
      }
      const banner: Banner = {
        cls: 'warn', title: `Modifié par ${author ?? 'quelqu\'un d\'autre'} ${when === 'absence' ? 'pendant votre absence' : 'pendant que vous l\'éditiez'} :`,
        text: '', actions: [{ id: 'open-theirs', label: 'ouvrir sa version', primary: true }, { id: 'dismiss', label: 'Fermer' }],
        small: `Vous êtes sur votre version, enregistrée sous « ${r.copyName} ».` };
      if (this.h.online() && !this.stayLocal) {
        if (this.localKey) this.h.engine.dropDocument(this.localKey);
        await this.h.retarget(this, { path: r.copyPath, id: copyId }, 'conflict-copy');
        this.conflict = { copyName: r.copyName, copyPath: r.copyPath, copyId }; // (cleared by openOnline)
      } else if (this.lock) {
        // Still editing locally (always local, or offline): the lock follows our version.
        await this.releaseLock();
        await this.takeLock();
      }
      this.setUi({ banner, ...(this.mode === 'local' ? { saved: 'Enregistré sur cet ordinateur' } : {}) });
      this.timings.copyReopenMs = Date.now() - t0;
      this.log('on-copy', { mode: this.mode, file: this.store.id, name: this.store.name, ms: this.timings.copyReopenMs });
    } catch (e) {
      this.log('continue-on-copy-failed', { error: String(e) });
      this.diverged(r);
    }
  }

  private diverged(r: Extract<SendBackResult, { result: 'conflict' }>) {
    void this.releaseLock();
    this.conflict = { copyName: r.copyName, copyPath: r.copyPath, copyId: r.copyId };
    this.setMode('diverged', { copy: r.copyName });
    this.setUi({ pill: { cls: 'diverged', text: 'Local · version divergente' }, saved: 'Votre version est envoyée en copie',
      banner: { cls: 'err', title: 'Ce document a été modifié par d\'autres pendant votre absence.', text: ` Votre version est enregistrée dans Twake Drive sous « ${r.copyName} ». Rien n'est perdu.`,
        actions: [{ id: 'stay-copy', label: 'Rester sur ma copie' }, { id: 'open-online', label: 'Ouvrir la version collaborative', primary: true }] } });
  }

  async action(id: string) {
    this.log('action', { id });
    if (id === 'dismiss') return this.setUi({ banner: null });
    if (id === 'retry-online' && this.mode === 'error') return this.openOnline('retry').catch(e => this.fail(e, 'Ouverture en ligne impossible'));
    if (id === 'open-online' && this.mode === 'diverged') {
      if (this.localKey) this.h.engine.dropDocument(this.localKey);
      return this.openOnline('user-choice').catch(e => this.fail(e, 'Ouverture en ligne impossible'));
    }
    if (id === 'stay-copy' && this.mode === 'diverged' && this.conflict) {
      // Continue on our copy: it is a file of its own on the platform now; open it (collaborative) in this window.
      if (this.localKey) this.h.engine.dropDocument(this.localKey);
      return this.h.retarget(this, { path: this.conflict.copyPath, id: this.conflict.copyId }).catch(e => this.fail(e, 'Ouverture de la copie impossible'));
    }
    if (id === 'open-theirs' && this.theirs) {
      // The server version (the original), in its own window: this one stays on our version.
      return this.h.openOther({ path: this.theirs.path, id: this.theirs.id }).catch(e => this.log('open-theirs-failed', { error: String(e) }));
    }
    return undefined;
  }

  /** "Always local" while online: follow the service's upload of what we saved; a conflict copy made by the service
   *  (server changed meanwhile, held back by the edit lock) → the window goes on with our version (the copy). */
  private async watchUpload() {
    if (this.watchingUpload || !(this.store instanceof MountStore)) return;
    this.watchingUpload = true;
    const orig = { id: this.store.id, path: this.store.mountPath };
    try {
      const r = await this.store.waitServiceUpload((e, d) => this.log(e, d));
      if (r.result === 'conflict' && !this.closing && this.store.id === orig.id) await this.continueOnCopy(r, orig, 'editing');
    } catch (e) { this.log('watch-upload-failed', { error: String(e) }); }
    finally { this.watchingUpload = false; }
  }

  // ---------------------------------------------------------------- host page events
  onEvent(name: string, data: unknown) {
    if (name === 'documentReady') { this.log('document-ready', { data }); this.readyWaiter?.resolve(); this.readyWaiter = null; return; }
    if (name === 'info' && data && typeof data === 'object' && 'connection' in data) {
      const c = String((data as { connection: string }).connection);
      this.log('editor-info', { connection: c });
      if (/disconnected|reconnecting/.test(c)) this.signalCut('onInfo');
      if (c === 'connected') { this.editorDisconnected = false; if (this.h.online()) this.reconnected('onInfo'); }
      return;
    }
    if (name === 'documentStateChange' && this.mode === 'online') { this.setUi({ saved: data ? 'Enregistrement…' : 'Enregistré dans Twake Drive' }); return; }
    if (name === 'changed') { void this.snapshot(); return; }
    if (name === 'error') this.log('editor-error', { data });
  }

  // ---------------------------------------------------------------- close
  async close() {
    if (this.closing) return;
    this.closing = true;
    this.stopOnlineLoops();
    if (this.graceTimer) clearTimeout(this.graceTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    try {
      if (['local', 'diverged', 'uploading'].includes(this.mode) && this.hostInfo?.mode === 'local') {
        const x = await this.extract();
        this.h.journal.snapshot(this.store.id, x.bin);
        const bytes = await this.binToFile(x.bin, this.allMedia());
        const r = await this.store.saveLocal(bytes, this.origin ?? 'cold');
        this.log('close-save', { where: r.where });
        // In the mount (cold, or our conflict copy): the sync service owns it now. Otherwise kept, sent in the
        // background when online.
        if (r.where === 'mount' || r.where === 'conflict-copy' || this.mode === 'diverged') {
          this.h.journal.clear(this.store.id);
          if (r.where === 'conflict-copy' && r.origId) this.h.journal.clear(r.origId);
        } else this.h.journal.update(this.store.id, { state: 'pending' });
      }
    } catch (e) { this.log('close-save-failed', { error: String(e) }); this.h.journal.update(this.store.id, { state: 'pending' }); }
    await this.releaseLock();
    void this.store.keepFresh?.(this.h.log);
    if (this.localKey) this.h.engine.dropDocument(this.localKey);
    this.setMode('closed');
    this.h.closed(this);
    if (!this.win.isDestroyed()) this.win.destroy();
  }

  /** For tests (crash simulation): stop without saving anything. */
  abandon() { this.closing = true; this.stopOnlineLoops(); }
}
