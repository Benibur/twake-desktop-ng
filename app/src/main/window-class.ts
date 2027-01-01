// Linux: each Twake application window under its own icon in the dock, the overview and Alt+Tab (GNOME), and in
// KDE's task manager. These desktops group windows by their X11 class (WM_CLASS), matched with a desktop entry
// (`StartupWMClass`, or `<class>.desktop`), and show that entry's icon and name; the window icon (_NET_WM_ICON) alone
// is not enough, all windows of Twake Desktop NG would stay under its icon. So an application window gets:
//  - its own class, the id used on Windows (`app.twake.desktop.ng[.<account>].<slug>`), set by a small helper
//    (window-class.py: libX11 through ctypes) since Electron has no per-window class;
//  - a hidden desktop entry `~/.local/share/applications/<class>.desktop` (NoDisplay: not in the applications grid)
//    with the application's name and icon (PNG kept by app-icons.ts), whose command opens that application.
// X11 only (Twake Desktop NG runs under XWayland by default, ADR 023); natively under Wayland the application id is
// the process's, nothing is done. GNOME rereads the entries by itself (a few seconds for a new one), but does not
// always look again at the windows already open (VM Ubuntu, 2026-12-31: a document window stayed in the Drive group):
// after writing a new or changed entry, the class is changed again later (a temporary class, then the right one).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import CLASS_PY from './window-class.py';
import { desktopExecArg } from './system';
import { CLASS_PREFIX } from '../shared/app-ids';


/** Directory of the user's desktop entries. */
export function applicationsDir(env = process.env, home = os.homedir()): string {
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'applications');
}

/** The hidden desktop entry of an application window. */
export function appDesktopEntry(e: { id: string; name: string; icon: string; command: string[] }): string {
  const line = (v: string) => v.replace(/[\r\n]+/g, ' ');
  return ['[Desktop Entry]', 'Type=Application', `Name=${line(e.name)}`, 'Comment=Application Twake (Twake Desktop NG)',
    `Exec=${e.command.map(desktopExecArg).join(' ')}`, `Icon=${line(e.icon)}`, `StartupWMClass=${e.id}`, 'Terminal=false',
    'NoDisplay=true', 'X-Twake-Desktop-NG=app-window', ''].join('\n');
}

/** Whether windows are X11 ones (their native handle is an X window id). */
export function isX11(argv: string[], env = process.env): boolean {
  if (process.platform !== 'linux' || !env.DISPLAY) return false;
  const ozone = argv.find(a => a.startsWith('--ozone-platform='))?.split('=')[1];
  if (ozone) return ozone === 'x11';
  return !env.WAYLAND_DISPLAY && env.XDG_SESSION_TYPE !== 'wayland';
}

/** X window id of a native window handle (Electron: `unsigned long` on Linux). */
export function xidOf(handle: Buffer): number {
  return handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0);
}

export class WindowClasses {
  constructor(private readonly d: { x11: boolean; log: (event: string, data?: Record<string, unknown>) => void; dir?: string;
    /** When the class is set again after writing a new or changed entry (ms). */
    refreshDelays?: number[] }) {}

  /** Writes the application's entry (when it changed), then gives the window its class. */
  apply(win: Electron.BaseWindow, e: { id: string; name: string; icon: string; command: string[] }): Promise<boolean> {
    if (!this.d.x11 || !/^[\w.-]+$/.test(e.id)) return Promise.resolve(false);
    let fresh = false;
    try {
      const dir = this.d.dir ?? applicationsDir();
      const file = path.join(dir, `${e.id}.desktop`);
      const text = appDesktopEntry(e);
      let old = '';
      try { old = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
      if (old !== text) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, text, { mode: 0o644 }); fresh = true; }
    } catch (err) { this.d.log('window-class-entry-failed', { id: e.id, error: String(err) }); }
    if (win.isDestroyed()) return Promise.resolve(false);
    const xid = String(xidOf(win.getNativeWindowHandle()));
    if (fresh) {
      for (const ms of this.d.refreshDelays ?? [4000, 12_000]) {
        setTimeout(() => { if (!win.isDestroyed()) void this.run([xid, `${e.id}.refresh`, xid, e.id], e.id, 'refresh'); }, ms).unref?.();
      }
    }
    return this.run([xid, e.id], e.id, 'set');
  }

  private run(args: string[], id: string, step: string): Promise<boolean> {
    return new Promise(resolve => {
      execFile('python3', ['-I', '-c', CLASS_PY, ...args], { timeout: 5000 }, err => {
        this.d.log('window-class', { id, step, ok: !err, ...(err ? { error: String(err.message).slice(0, 200) } : {}) });
        resolve(!err);
      });
    });
  }

  /** Removes the entries whose class matches (an account's applications, when the account is removed). */
  forget(match: (id: string) => boolean) {
    const dir = this.d.dir ?? applicationsDir();
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (!n.startsWith(CLASS_PREFIX) || !n.endsWith('.desktop') || !match(n.slice(0, -'.desktop'.length))) continue;
      const f = path.join(dir, n);
      try { if (fs.readFileSync(f, 'utf8').includes('X-Twake-Desktop-NG=app-window')) fs.rmSync(f, { force: true }); } catch { /* gone */ }
    }
  }
}
