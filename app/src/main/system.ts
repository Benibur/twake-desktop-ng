// OS integration helpers: system checks of the wizard, disk space, launch at login, reachability.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DiskInfo, NetCheck, SystemChecks } from '../shared/ipc';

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

/** Launch at login. Linux: XDG autostart entry; elsewhere: Electron's login item settings. */
export function setLaunchAtLogin(enabled: boolean, exec: string, setLoginItem: (o: { openAtLogin: boolean }) => void) {
  if (process.platform !== 'linux') { setLoginItem({ openAtLogin: enabled }); return; }
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart');
  const file = path.join(dir, 'twake-desktop-ng.desktop');
  if (!enabled) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Twake Desktop NG\nExec=${exec} --hidden\nX-GNOME-Autostart-enabled=true\n`);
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
