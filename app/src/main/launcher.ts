// Launcher window (global shortcut, maquette/lanceur.html, docs/ux/accueil-et-assistant-ia.md § 3): a frameless window
// created hidden at start (already loaded: shown in well under 100 ms), on top of the application in use, hidden on
// Esc or when it loses the focus. Opened by the global shortcut (Electron globalShortcut on Windows, macOS and X11;
// GlobalShortcuts portal or a GNOME custom shortcut running `twake-desktop-ng --launcher` under Wayland), by
// `--launcher` (first or second instance) and by the "Rechercher" button of the main window.
// The window searches through the service (search.names, offline included) and asks this module to open things.
import { BrowserWindow, globalShortcut, ipcMain, Notification, screen } from 'electron';
import type { WebContents } from 'electron';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { IPC } from '../shared/ipc';
import type { LauncherRun, LauncherShortcut, UiConfig, UiAction, ViewName } from '../shared/ipc';
import { emptyHistory, gnomeBinding, isWayland, newDocumentFile, recordUse, shortcutCandidates, shortcutKeys, shortcutMethods } from '../shared/launcher';
import type { SessionInfo, ShortcutMethod, UsageEntry, UsageHistory } from '../shared/launcher';
import type { SearchHit } from '../service/contract';
import type { Opener } from './service-macos';
import PORTAL_PY from './launcher-portal.py';

export interface LauncherDeps {
  userData: string;
  preload: string;
  /** Loads the renderer page of `view` in the window. */
  load: (w: BrowserWindow) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  test: boolean;
  config: () => UiConfig;
  setConfig: (patch: Partial<UiConfig>) => void;
  /** Twake Drive folder of an account (default: the primary one). */
  mountPoint: (account?: string) => string;
  files: Opener;
  openFolder: (p: string) => Promise<unknown>;
  openOffice: (p: string) => void;
  openApp: (slug: string, url?: string, account?: string) => void;
  openUrl: (u: string) => void;
  openView: (v: ViewName, args?: Record<string, string>) => void;
  uiAction: (a: UiAction) => Promise<unknown>;
  appUrl: (slug: string, account?: string) => string | undefined;
  /** The platform's search by text (`POST /files/search`), null when it cannot answer. */
  remoteSearch?: (q: string) => Promise<SearchHit[] | null>;
  /** Command line that starts this app (the GNOME custom shortcut appends `--launcher`). */
  launchCommand: () => string[];
  /** Folder of the blank office documents (new-docx…). */
  templates: string;
  /** Icon of the notifications. */
  icon?: Electron.NativeImage;
}

const WIDTH = 840, HEIGHT = 600;
/** Key of our entry among GNOME's custom shortcuts. */
const GNOME_PATH = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/twake-desktop-ng-launcher/';
const MEDIA_KEYS = 'org.gnome.settings-daemon.plugins.media-keys';

const run = (cmd: string, args: string[], timeout = 4000) => new Promise<{ ok: boolean; out: string }>(resolve => {
  execFile(cmd, args, { timeout, encoding: 'utf8' }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }));
});

export class Launcher {
  win?: BrowserWindow;
  private loaded = false;
  private shownAt = 0;
  private source = '';
  private history: UsageHistory;
  private readonly historyFile: string;
  private registered: string | null = null;
  private portal?: ChildProcess;
  private status: LauncherShortcut = { method: 'none', accelerator: null, ok: false, keys: null };
  /** Timings of the last openings (test hooks, journal). */
  readonly timings: { source: string; ms: number }[] = [];
  readonly opened: LauncherRun[] = [];

  constructor(private readonly d: LauncherDeps) {
    this.historyFile = path.join(d.userData, 'launcher-history.json');
    try { this.history = { ...emptyHistory(), ...JSON.parse(fs.readFileSync(this.historyFile, 'utf8')) }; } catch { this.history = emptyHistory(); }
  }

  session(): SessionInfo {
    return { platform: process.platform, sessionType: process.env.XDG_SESSION_TYPE, waylandDisplay: !!process.env.WAYLAND_DISPLAY, desktop: process.env.XDG_CURRENT_DESKTOP };
  }

  // ------------------------------------------------------------ window
  /** Creates the hidden window (at start, so that showing it costs only a show()). */
  create() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const w = new BrowserWindow({
      width: WIDTH, height: HEIGHT, show: false, frame: false, transparent: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
      title: 'Lanceur — Twake Desktop NG', backgroundColor: '#00000000', hasShadow: false,
      webPreferences: { preload: this.d.preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    w.setMenu(null);
    // (skipTransformProcessType: the other windows and the icon in the Dock would leave for a moment)
    if (process.platform === 'darwin') w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    this.loaded = false;
    w.webContents.once('did-finish-load', () => { this.loaded = true; });
    this.d.load(w);
    w.on('blur', () => { if (process.env.TDESK_LAUNCHER_KEEP !== '1') this.hide('blur'); });
    w.on('closed', () => { this.win = undefined; });
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.win = w;
    return w;
  }

  visible() { return !!this.win && !this.win.isDestroyed() && this.win.isVisible(); }

  /** Shows the launcher, centred at the top of the screen under the pointer. `query`: text to start with. */
  show(source: string, query?: string) {
    const w = this.create();
    // Asked before the page is ready (`--launcher` at start): shown once it is.
    if (!this.loaded) { w.webContents.once('did-finish-load', () => this.show(source, query)); return; }
    this.shownAt = performance.now();
    this.source = source;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const wa = display.workArea;
    w.setBounds({ x: Math.round(wa.x + (wa.width - WIDTH) / 2), y: Math.round(wa.y + Math.min(wa.height * 0.14, 140)), width: WIDTH, height: HEIGHT });
    w.webContents.send(IPC.launcherShow, { query: query ?? '', source });
    w.setAlwaysOnTop(true, 'pop-up-menu');
    w.show();
    w.focus();
    // GNOME/X11: a window shown from a background process may not get the focus right away (focus stealing
    // prevention); the short "move to top" of present() helps the window manager.
    if (process.platform === 'linux') { w.moveTop(); setTimeout(() => { if (this.visible()) w.focus(); }, 60); }
    w.webContents.focus();
    this.d.log('launcher-show', { source });
  }

  hide(why = 'esc') {
    if (!this.visible()) return;
    this.win!.hide();
    this.win!.webContents.send(IPC.launcherHidden);
    this.d.log('launcher-hide', { why });
  }

  toggle(source: string) { if (this.visible()) this.hide('toggle'); else this.show(source); }

  // ------------------------------------------------------------ IPC
  register() {
    ipcMain.handle(IPC.launcherShown, () => {
      const ms = Math.round((performance.now() - this.shownAt) * 10) / 10;
      this.timings.push({ source: this.source, ms });
      if (this.timings.length > 50) this.timings.shift();
      this.d.log('launcher-shown', { source: this.source, ms });
      return ms;
    });
    ipcMain.handle(IPC.launcherHide, () => this.hide('esc'));
    ipcMain.handle(IPC.launcherHistory, () => this.history);
    ipcMain.handle(IPC.launcherUse, (_e, key: string, info: Omit<UsageEntry, 'n' | 'last'>, query: string) => {
      this.history = recordUse(this.history, key, info, query);
      try { fs.writeFileSync(this.historyFile, JSON.stringify(this.history), { mode: 0o600 }); } catch { /* read-only disk */ }
      return this.history;
    });
    ipcMain.handle(IPC.launcherRun, (e, r: LauncherRun) => this.run(r, e.sender));
    ipcMain.handle(IPC.launcherShortcut, () => this.status);
    ipcMain.handle(IPC.launcherSetShortcut, async (_e, accel: string) => {
      this.d.setConfig({ launcherShortcut: accel });
      // GNOME fallback in place: the custom shortcut itself takes the new keys.
      if (this.status.method === 'gnome' && this.status.gnome?.installed && accel) return this.installGnome(accel);
      return this.applyShortcut();
    });
    ipcMain.handle(IPC.launcherGnome, (_e, install: boolean) => (install ? this.installGnome() : this.removeGnome()));
    ipcMain.handle(IPC.launcherRemoteSearch, async (_e, q: string) => {
      if (typeof q !== 'string' || !q.trim() || q.length > 256 || !this.d.remoteSearch) return null;
      return this.d.remoteSearch(q).catch(() => null);
    });
  }

  /** Opens what the launcher chose. Returns an error message for the window, or null. */
  async run(r: LauncherRun, _sender?: WebContents): Promise<string | null> {
    this.opened.push(r);
    this.d.log('launcher-run', { type: r.type, ...(r.type === 'command' ? { id: r.id } : {}), ...(r.type === 'app' ? { slug: r.slug } : {}) });
    const local = (p: string, lp?: string | null) => lp || path.join(this.d.mountPoint(r.account), ...p.split('/').filter(Boolean));
    try {
      switch (r.type) {
        case 'open': {
          const p = local(r.path, r.localPath);
          this.hide('run');
          if (r.kind === 'folder') { await this.d.openFolder(p); return null; }
          // Tests: recorded, not launched (no desktop application in the container), unless asked.
          if (this.d.test && process.env.TDESK_LAUNCHER_OPEN !== '1') return null;
          if (/\.(docx|xlsx|pptx)$/i.test(p)) { this.d.openOffice(p); return null; }
          const err = await this.d.files.openPath(p);
          return err || null;
        }
        case 'reveal': {
          this.hide('run');
          if (!this.d.test) this.d.files.showItemInFolder(local(r.path, r.localPath));
          return null;
        }
        case 'drive-web': {
          const base = this.d.appUrl('drive', r.account);
          if (!base) return 'Aucun compte Twake connecté.';
          this.hide('run');
          this.d.openApp('drive', r.dirId ? `${base}#/folder/${r.dirId}` : undefined, r.account);
          return null;
        }
        case 'app': {
          this.hide('run');
          if (r.browser) { const u = this.d.appUrl(r.slug, r.account); if (u) this.d.openUrl(u); } else this.d.openApp(r.slug, undefined, r.account);
          return null;
        }
        case 'command': {
          this.hide('run');
          switch (r.id) {
            case 'prefs': this.d.openView('preferences'); break;
            case 'launcher-prefs': this.d.openView('preferences', { tab: 'launcher' }); break;
            case 'activity': this.d.openView('activity'); break;
            case 'main': this.d.openView('main'); break;
            case 'conflicts': this.d.openView('conflict'); break;
            case 'drive-folder': await this.d.uiAction({ type: 'open-drive' }); break;
            case 'twake-web': await this.d.uiAction({ type: 'open-twake' }); break;
          }
          return null;
        }
        case 'new-document': return this.newDocument(r);
      }
    } catch (e) {
      this.d.log('launcher-run-failed', { type: r.type, error: String(e) });
      return (e as Error).message;
    }
    return null;
  }

  /** Creates a blank office document in a folder of the Twake Drive folder (the service sends it like any new file),
   *  then opens it in the office editor. */
  private async newDocument(r: Extract<LauncherRun, { type: 'new-document' }>): Promise<string | null> {
    const dir = path.join(this.d.mountPoint(r.account), ...r.dir.split('/').filter(Boolean));
    if (!fs.existsSync(dir)) return `Dossier introuvable : ${r.dir} (le dossier Twake Drive est-il monté ?)`;
    const name = newDocumentFile(r.name, r.ext, n => fs.existsSync(path.join(dir, n)));
    const file = path.join(dir, name);
    fs.copyFileSync(path.join(this.d.templates, `new.${r.ext}`), file, fs.constants.COPYFILE_EXCL);
    this.d.log('launcher-new-document', { dir: r.dir, ext: r.ext });
    this.hide('run');
    if (!this.d.test || process.env.TDESK_LAUNCHER_OPEN === '1') this.d.openOffice(file);
    return null;
  }

  // ------------------------------------------------------------ global shortcut
  /** Registers the shortcut the best way this session allows (see shortcutMethods). */
  async applyShortcut(): Promise<LauncherShortcut> {
    if (this.registered) { globalShortcut.unregister(this.registered); this.registered = null; }
    this.portal?.kill(); this.portal = undefined;
    const cfg = this.d.config();
    const s = this.session();
    if (cfg.launcherEnabled === false) return this.setStatus({ method: 'none', accelerator: null, ok: false, keys: null, error: 'Raccourci désactivé.' });
    const portalOk = isWayland(s) && process.env.TDESK_LAUNCHER_PORTAL !== '0' ? await this.portalAvailable() : false;
    const methods = shortcutMethods(s, portalOk);
    const candidates = shortcutCandidates(process.platform, cfg.launcherShortcut || undefined, s.desktop);
    const gnome = methods.includes('gnome') ? await this.gnomeState() : undefined;
    for (const m of methods) {
      if (m === 'global') {
        const tried: string[] = [];
        for (const acc of candidates) {
          let ok = false;
          try { ok = globalShortcut.register(acc, () => this.toggle('shortcut')); } catch (e) { this.d.log('launcher-shortcut-invalid', { acc, error: String(e) }); }
          if (ok) {
            this.registered = acc;
            return this.setStatus({ method: 'global', accelerator: acc, ok: true, keys: acc,
              ...(tried.length ? { note: `${tried.join(', ')} déjà utilisé par une autre application : ${acc} à la place.` } : {}) });
          }
          tried.push(acc);
        }
        return this.setStatus({ method: 'global', accelerator: null, ok: false, keys: null,
          error: `${tried.join(', ')} : raccourci déjà utilisé par une autre application (ou par le système). Choisissez-en un autre.` });
      }
      if (m === 'portal') {
        const acc = candidates[0];
        const r = await this.startPortal(acc);
        if (r.ok) return this.setStatus({ method: 'portal', accelerator: acc, ok: true, keys: r.trigger ?? acc, gnome });
        this.d.log('launcher-portal-failed', { error: r.error });
      }
      if (m === 'gnome' && gnome) {
        if (gnome.installed) return this.setStatus({ method: 'gnome', accelerator: gnome.accelerator, ok: true, keys: gnome.accelerator, gnome });
        return this.setStatus({ method: 'gnome', accelerator: null, ok: false, keys: null, gnome,
          error: 'Sous Wayland, une application ne peut pas capter un raccourci global elle-même : créez le raccourci GNOME.' });
      }
    }
    return this.setStatus({ method: 'none', accelerator: null, ok: false, keys: null,
      error: 'Ce bureau (Wayland) ne permet pas à une application de définir un raccourci global : associez la commande « twake-desktop-ng --launcher » à un raccourci dans les réglages du clavier.' });
  }

  private setStatus(st: LauncherShortcut): LauncherShortcut {
    this.status = { ...st, command: [...this.d.launchCommand(), '--launcher'].join(' '),
      defaultAccelerator: shortcutCandidates(process.platform, undefined, this.session().desktop)[0] };
    this.d.log('launcher-shortcut', { method: st.method, accelerator: st.accelerator, ok: st.ok, error: st.error });
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.launcherShortcutChanged, this.status);
    return this.status;
  }

  dispose() {
    if (this.registered) globalShortcut.unregister(this.registered);
    this.portal?.kill();
  }

  // ------------------------------------------------------------ Wayland: GlobalShortcuts portal
  /** Is the GlobalShortcuts portal there (KDE Plasma, GNOME 48+, …)? Asked through the helper (python3-gi). */
  private async portalAvailable(): Promise<boolean> {
    const r = await new Promise<string>(resolve => {
      const p = execFile('python3', ['-I', '-c', PORTAL_PY, '--probe'], { timeout: 4000, encoding: 'utf8' }, (_err, out) => resolve(String(out ?? '')));
      p.stdin?.end();
    });
    const ok = r.includes('"available"');
    this.d.log('launcher-portal-probe', { ok, out: r.trim().slice(0, 200) });
    return ok;
  }

  /** Binds the shortcut through the portal: a helper (python3-gi) keeps the portal session open and prints one JSON
   *  line per event (`bound`, `activated`); it ends with the app (its standard input closes). */
  private startPortal(accel: string): Promise<{ ok: boolean; trigger?: string; error?: string }> {
    return new Promise(resolve => {
      const p = spawn('python3', ['-I', '-c', PORTAL_PY, portalTrigger(accel)], { stdio: ['pipe', 'pipe', 'pipe'] });
      this.portal = p;
      let done = false;
      const finish = (v: { ok: boolean; trigger?: string; error?: string }) => { if (!done) { done = true; resolve(v); } };
      const timer = setTimeout(() => finish({ ok: false, error: 'pas de réponse du portail' }), 130_000);
      let buf = '';
      p.stdout.on('data', chunk => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let ev: { event?: string; trigger?: string; error?: string; code?: number };
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.event === 'bound') { clearTimeout(timer); finish({ ok: ev.code === 0, trigger: ev.trigger, error: ev.code === 0 ? undefined : `refusé (${ev.code})` }); }
          else if (ev.event === 'activated') this.toggle('portal');
          else if (ev.event === 'error') { clearTimeout(timer); finish({ ok: false, error: ev.error }); }
        }
      });
      p.stderr.on('data', d => this.d.log('launcher-portal-stderr', { text: String(d).slice(0, 300) }));
      p.on('exit', code => { clearTimeout(timer); finish({ ok: false, error: `helper ended (${code})` }); if (this.portal === p) this.portal = undefined; });
    });
  }

  // ------------------------------------------------------------ Wayland fallback: GNOME custom shortcut
  /** Our GNOME custom shortcut: present? which binding? Is the binding free? */
  async gnomeState(accel?: string): Promise<NonNullable<LauncherShortcut['gnome']>> {
    const list = await run('gsettings', ['get', MEDIA_KEYS, 'custom-keybindings']);
    if (!list.ok) return { available: false, installed: false, accelerator: null };
    const installed = list.out.includes(GNOME_PATH);
    let current: string | null = null;
    if (installed) {
      const b = await run('gsettings', ['get', `${MEDIA_KEYS}.custom-keybinding:${GNOME_PATH}`, 'binding']);
      current = fromGnomeBinding(b.out.trim().replace(/^'|'$/g, ''));
    }
    // First free candidate (Super+Space is "switch input source" in a default GNOME).
    const cfg = this.d.config();
    const cands = accel ? [accel] : shortcutCandidates('linux', cfg.launcherShortcut || undefined, this.session().desktop);
    let free: string | null = null;
    const conflicts: Record<string, string> = {};
    const all = await run('sh', ['-c', 'for s in org.gnome.desktop.wm.keybindings org.gnome.shell.keybindings org.gnome.mutter.keybindings org.gnome.mutter.wayland.keybindings org.gnome.settings-daemon.plugins.media-keys; do gsettings list-recursively "$s" 2>/dev/null; done'], 6000);
    for (const c of cands) {
      const g = gnomeBinding(c);
      if (!g) continue;
      const hit = all.out.split('\n').find(l => l.toLowerCase().includes(`'${g.toLowerCase()}'`));
      if (hit) conflicts[c] = hit.split(' ').slice(0, 2).join(' ');
      else if (!free) free = c;
    }
    return { available: true, installed, accelerator: current, free, conflicts };
  }

  /** Creates (or updates) the GNOME custom shortcut running `<app> --launcher` (Wayland fallback). */
  async installGnome(accel?: string): Promise<LauncherShortcut> {
    const st = await this.gnomeState(accel);
    const chosen = accel ?? st.free ?? null;
    const binding = chosen ? gnomeBinding(chosen) : null;
    if (!st.available || !binding) return this.setStatus({ ...this.status, ok: false, error: st.available ? 'Aucun raccourci libre : choisissez-en un autre.' : 'gsettings introuvable : réglage GNOME impossible.' });
    const cmd = [...this.d.launchCommand(), '--launcher'].map(a => (/^[\w./:=+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
    const key = `${MEDIA_KEYS}.custom-keybinding:${GNOME_PATH}`;
    await run('gsettings', ['set', key, 'name', 'Twake Desktop NG — Lanceur']);
    await run('gsettings', ['set', key, 'command', cmd]);
    await run('gsettings', ['set', key, 'binding', binding]);
    if (!st.installed) {
      const cur = await run('gsettings', ['get', MEDIA_KEYS, 'custom-keybindings']);
      const paths = [...cur.out.matchAll(/'([^']+)'/g)].map(m => m[1]);
      await run('gsettings', ['set', MEDIA_KEYS, 'custom-keybindings', `[${[...paths, GNOME_PATH].map(p => `'${p}'`).join(', ')}]`]);
    }
    this.d.log('launcher-gnome-installed', { binding });
    this.d.setConfig({ launcherShortcut: chosen! });
    return this.applyShortcut();
  }

  /** P42 — GNOME under Wayland without the GlobalShortcuts portal (GNOME 46): no global shortcut until the GNOME custom
   *  shortcut exists. One notification offers to create it, at the end of the wizard, or once at the first start of an
   *  install made before (the same flag: offered once in all). A click creates it with the first free shortcut
   *  (Ctrl+Alt+Space by default under GNOME), then a second notification confirms. Preferences › Lanceur still offers
   *  it later. Returns what was done (log, tests). */
  async offerGnome(reason: 'wizard' | 'start'): Promise<string> {
    if (this.d.config().launcherGnomeOffered) return 'already offered';
    const st = this.status;
    if (st.method !== 'gnome' || !st.gnome?.available || st.gnome.installed) return 'not needed';
    const accel = st.gnome.free;
    if (!accel) return 'no free shortcut';
    this.d.setConfig({ launcherGnomeOffered: true });
    const keys = shortcutKeys(accel, 'linux').join(' ');
    this.d.log('launcher-gnome-offered', { reason, accelerator: accel });
    this.offered = accel;
    if (Notification.isSupported()) {
      const n = new Notification({ title: 'Raccourci du lanceur', icon: this.d.icon,
        body: `Cliquez ici pour que ${keys} ouvre le lanceur de Twake Desktop NG depuis n'importe quelle application (raccourci clavier de GNOME, modifiable dans Préférences › Lanceur).` });
      n.on('click', () => void this.acceptGnomeOffer());
      this.notification = n; // kept: a collected notification loses its click handler
      n.show();
    }
    return 'offered';
  }

  private offered: string | null = null;
  private notification?: Notification;

  /** Click on the offer: the GNOME custom shortcut is created, and the result told. */
  async acceptGnomeOffer(): Promise<LauncherShortcut | null> {
    if (!this.offered) return null;
    const st = await this.installGnome(this.offered);
    this.d.log('launcher-gnome-offer-accepted', { ok: st.ok, accelerator: st.accelerator });
    if (Notification.isSupported()) {
      const n = new Notification({ title: 'Raccourci du lanceur', icon: this.d.icon,
        body: st.ok && st.keys ? `${shortcutKeys(st.keys, 'linux').join(' ')} ouvre maintenant le lanceur.` : `Raccourci non créé : ${st.error ?? 'erreur inconnue'} Voir Préférences › Lanceur.` });
      n.on('click', () => this.d.openView('preferences', { tab: 'launcher' }));
      this.notification = n;
      n.show();
    }
    return st;
  }

  async removeGnome(): Promise<LauncherShortcut> {
    const cur = await run('gsettings', ['get', MEDIA_KEYS, 'custom-keybindings']);
    const paths = [...cur.out.matchAll(/'([^']+)'/g)].map(m => m[1]).filter(p => p !== GNOME_PATH);
    await run('gsettings', ['set', MEDIA_KEYS, 'custom-keybindings', paths.length ? `[${paths.map(p => `'${p}'`).join(', ')}]` : '@as []']);
    await run('gsettings', ['reset-recursively', `${MEDIA_KEYS}.custom-keybinding:${GNOME_PATH}`]);
    this.d.log('launcher-gnome-removed');
    return this.applyShortcut();
  }

  testHooks() {
    return {
      show: (q?: string) => { this.show('test', q); return true; },
      hide: () => { this.hide('test'); return true; },
      visible: () => this.visible(),
      bounds: () => this.win?.getBounds(),
      timings: () => this.timings,
      opened: () => this.opened,
      shortcut: () => this.status,
      apply: () => this.applyShortcut(),
      history: () => this.history,
      gnome: (install: boolean, accel?: string) => (install ? this.installGnome(accel) : this.removeGnome()),
      gnomeState: () => this.gnomeState(),
      gnomeOffer: (reason: 'wizard' | 'start' = 'start') => this.offerGnome(reason),
      gnomeOfferClick: () => this.acceptGnomeOffer(),
    };
  }
}

/** Electron accelerator → trigger of the XDG shortcuts specification ("Control+Alt+Space" → "CTRL+ALT+space"). */
export function portalTrigger(accel: string): string {
  const map: Record<string, string> = { Control: 'CTRL', CommandOrControl: 'CTRL', Alt: 'ALT', Shift: 'SHIFT', Super: 'LOGO', Meta: 'LOGO' };
  return accel.split('+').map(k => map[k] ?? (k === 'Space' ? 'space' : k.length === 1 ? k.toLowerCase() : k)).join('+');
}

/** "<Control><Alt>space" → "Control+Alt+Space". */
function fromGnomeBinding(b: string): string | null {
  if (!b) return null;
  const mods = [...b.matchAll(/<(\w+)>/g)].map(m => ({ primary: 'Control', control: 'Control', ctrl: 'Control', alt: 'Alt', super: 'Super', shift: 'Shift' } as Record<string, string>)[m[1].toLowerCase()] ?? m[1]);
  const key = b.replace(/<\w+>/g, '');
  return [...mods, key === 'space' ? 'Space' : key.length === 1 ? key.toUpperCase() : key].join('+');
}

export type { ShortcutMethod };
