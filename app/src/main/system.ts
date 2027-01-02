// OS integration helpers: system checks of the wizard, disk space, launch at login, reachability.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DiskInfo, NetCheck, SystemChecks } from '../shared/ipc';

export const OFFICE_EXT = /\.(docx|xlsx|pptx)$/i;

/** What the app opens for the user: Electron's `shell`, or a part of it. */
export interface Opener {
  /** As a double click does. Returns an error message, or ''. */
  openPath: (p: string) => Promise<string>;
  showItemInFolder: (p: string) => void;
}

/** Office files to open given on the command line ("Ouvrir avec Twake Desktop NG", --open-file=…): the Linux
 *  desktop entry passes %U (local files may come as file:// URIs, Nautilus), the Windows association
 *  `twake-desktop-ng.exe "%1"` (a plain path; in `second-instance`, Chromium may add its own switches). */
export function filesToOpen(args: string[]): string[] {
  return args.flatMap(a => a.startsWith('--open-file=') ? [a.slice(12)]
    : (!a.startsWith('-') && OFFICE_EXT.test(a) ? [a.startsWith('file://') ? fileURLToPath(a) : a] : []));
}

const run = (cmd: string, args: string[]) => new Promise<string | null>(resolve => {
  execFile(cmd, args, { timeout: 3000 }, (err, stdout) => resolve(err ? null : stdout));
});

/** Is a StatusNotifierWatcher (tray host: AppIndicator extension, KDE, XFCE…) on the session bus? */
export async function hasTrayHost(): Promise<boolean> {
  if (process.platform !== 'linux') return true;
  const out = await run('dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus',
    'org.freedesktop.DBus.NameHasOwner', 'string:org.kde.StatusNotifierWatcher']);
  return !!out && /boolean true/.test(out);
}

async function which(bin: string): Promise<boolean> {
  return (await run('sh', ['-c', `command -v ${bin}`])) !== null;
}

export async function systemChecks(): Promise<SystemChecks> {
  if (process.platform !== 'linux') return { fuse: true, fileManager: null, trayHost: true };
  let fileManager: string | null = null;
  for (const [bin, name] of [['nautilus', 'Fichiers (Nautilus)'], ['dolphin', 'Dolphin'], ['nemo', 'Nemo'], ['thunar', 'Thunar']] as const) {
    if (await which(bin)) { fileManager = name; break; }
  }
  return { fuse: fs.existsSync('/dev/fuse'), fileManager, trayHost: await hasTrayHost() };
}

/** Free / total bytes of the disk holding `p` (or its closest existing parent). */
export async function diskInfo(p: string): Promise<DiskInfo> {
  let dir = p;
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const s = await fs.promises.statfs(dir);
  return { path: dir, free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

/** Quotes one argument of a desktop entry's Exec key (freedesktop Desktop Entry spec, "The Exec key"). */
export function desktopExecArg(a: string): string {
  return /[\s"'\\`$<>~|&;*?#()]/.test(a) ? `"${a.replace(/(["`$\\])/g, '\\$1')}"` : a;
}

/** The XDG autostart entry: starts the app hidden in the tray at login. */
export function autostartEntry(command: string[]): string {
  return ['[Desktop Entry]', 'Type=Application', 'Name=Twake Desktop NG', 'Comment=Votre Twake Drive dans le gestionnaire de fichiers',
    `Exec=${[...command, '--hidden'].map(desktopExecArg).join(' ')}`, 'Icon=twake-desktop-ng', 'Terminal=false',
    'X-GNOME-Autostart-enabled=true', ''].join('\n');
}

/** Launch at login. Linux: XDG autostart entry (rewritten at each start: the command depends on the package
 *  type); elsewhere: Electron's login item settings. */
export function setLaunchAtLogin(enabled: boolean, command: string[], setLoginItem: (o: { openAtLogin: boolean }) => void) {
  if (process.platform !== 'linux') { setLoginItem({ openAtLogin: enabled }); return; }
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart');
  const file = path.join(dir, 'twake-desktop-ng.desktop');
  if (!enabled) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(dir, { recursive: true });
  const entry = autostartEntry(command);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === entry) return;
  fs.writeFileSync(file, entry);
}

/** Linux: opens a folder or a URL with its default application through `gtk-launch` under X11, so the launch
 *  carries a startup-notification id with a timestamp and GNOME raises the new window. Through xdg-open / gio
 *  (Electron's shell.openPath / openExternal) GNOME refuses it the focus and only shows a "« … » est prêt"
 *  notification: "Répertoires synchronisés" and "Ouvrir Twake web" seemed to do nothing (VM Ubuntu 24.04).
 *  Returns false when this is not possible (other OS, no X display, no gtk-launch): use Electron's shell then. */
export async function launchRaised(target: string, kind: 'folder' | 'url'): Promise<boolean> {
  if (process.platform !== 'linux' || !process.env.DISPLAY) return false;
  const mime = kind === 'folder' ? 'inode/directory' : `x-scheme-handler/${new URL(target).protocol.replace(/:$/, '')}`;
  const desktop = (await run('xdg-mime', ['query', 'default', mime]))?.trim().split(';')[0];
  if (!desktop) return false;
  const uri = kind === 'folder' ? pathToFileURL(target).href : target;
  // stdio ignored and own process group: the launched application (a snap Firefox started directly by
  // gtk-launch) must not inherit pipes to this process, it would die of SIGPIPE when they close.
  return new Promise(resolve => {
    const child = spawn('gtk-launch', [desktop.replace(/\.desktop$/, ''), uri], { stdio: 'ignore', detached: true, env: { ...process.env, GDK_BACKEND: 'x11' } });
    const timer = setTimeout(() => resolve(true), 10000); // still starting: assume it works
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', code => { clearTimeout(timer); resolve(code === 0); });
    child.unref();
  });
}

/** Reachability of the Twake space (public /version route), with latency. */
export async function netCheck(url: string | undefined): Promise<NetCheck> {
  const host = url ? new URL(url).host : '';
  if (!url) return { reachable: false, host };
  const t0 = Date.now();
  try {
    const r = await fetch(`${url}/version`, { signal: AbortSignal.timeout(5000) });
    return { reachable: r.ok, latencyMs: Date.now() - t0, host };
  } catch {
    return { reachable: false, host };
  }
}
