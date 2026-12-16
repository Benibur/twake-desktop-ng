// Lifecycle of the sync service (twake-sync) on Linux: found next to the app (or configured),
// installed as a systemd --user unit (twake-sync.service: `twake-sync mount "<point de montage>"`,
// tokens read from the secret store) and started after the wizard; "Relancer le service" restarts
// it. Without a systemd user manager (containers, some distros), the app starts it itself as a
// detached process (pid file in <userData>/run). Windows: service-windows.ts (Run key + detached process).
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const UNIT_NAME = 'twake-sync.service';

const run = (cmd: string, args: string[], timeout = 15000) => new Promise<{ code: number; out: string }>(resolve => {
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, out: `${stdout}${stderr}`.trim() });
  });
});

/** Path of twake-sync: explicit, next to the packaged app, ~/.local/bin, system dirs, PATH. */
export function findSyncBinary(explicit?: string, resourcesPath?: string, home = os.homedir()): string | null {
  const name = process.platform === 'win32' ? 'twake-vfs.exe' : 'twake-sync';
  const candidates = [
    explicit,
    resourcesPath && path.join(resourcesPath, name),
    // Windows installer (NSIS): resources\bin\twake-vfs.exe, next to the app.
    process.platform === 'win32' && resourcesPath && path.join(resourcesPath, 'bin', name),
    path.join(home, '.local', 'bin', name),
    `/usr/lib/twake-desktop-ng/${name}`,
    `/opt/twake-desktop-ng/${name}`,
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(d => path.join(d, name)),
  ];
  for (const c of candidates) {
    if (!c) continue;
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* next */ }
  }
  return null;
}

/** Quotes one argument for a systemd unit Exec line (`%` and `\` and `"` escaped). */
export function systemdQuote(arg: string): string {
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

const UNIT_HEADER = '# Installed by Twake Desktop NG';

/** ~/.config/twake-desktop-ng/twake-sync.env, read by the packaged unit (EnvironmentFile). */
export function envFile(mountPoint: string, extraArgs: string[] = []): string {
  const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `# Written by Twake Desktop NG: settings of twake-sync.service (packaged unit).\nTWAKE_MOUNT=${q(mountPoint)}\n${extraArgs.length ? `# extra arguments are not supported by the packaged unit: ${extraArgs.join(' ')}\n` : ''}`;
}

/** Content of ~/.config/systemd/user/twake-sync.service (no packaged unit). */
export function unitFile(bin: string, mountPoint: string, extraArgs: string[] = []): string {
  const q = systemdQuote;
  return `${UNIT_HEADER} (rewritten at each sign-in or change of the mount point).
[Unit]
Description=Twake Desktop NG : synchronisation de Twake Drive (${mountPoint.replace(/%/g, '%%')})
After=network-online.target dbus.socket

[Service]
Type=simple
ExecStartPre=/bin/mkdir -p ${q(mountPoint)}
ExecStartPre=-fusermount3 -u -z ${q(mountPoint)}
ExecStart=${q(bin)} ${extraArgs.map(q).join(' ')}${extraArgs.length ? ' ' : ''}mount ${q(mountPoint)}
ExecStopPost=-fusermount3 -u -z ${q(mountPoint)}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

export type ServiceMode = 'systemd' | 'spawn';

/** What the app needs from a service manager (Linux: ServiceManager; Windows: WindowsServiceManager). */
export interface ManagedService {
  readonly bin: string;
  install(mountPoint: string): Promise<{ mode: string; detail: string }>;
  restart(mountPoint: string): Promise<void>;
  uninstall(): Promise<void>;
  state(): Promise<string>;
}

export interface ServiceManagerOptions {
  bin: string;
  userData: string;
  /** Forced mode (TDESK_SERVICE_MODE); default: systemd when a user manager answers. */
  mode?: ServiceMode;
  /** Extra arguments of twake-sync before `mount` (tests: --data-dir…). */
  extraArgs?: string[];
  home?: string;
  /** Where packaged units are looked for (tests). */
  systemUnitDirs?: string[];
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export class ServiceManager {
  private modeCache?: ServiceMode;
  readonly unitPath: string;
  readonly envPath: string;
  readonly pidFile: string;
  /** Spawn mode: what the running service was started with (binary identity, arguments, mount point). */
  readonly spawnInfoFile: string;
  readonly logFile: string;

  constructor(private readonly o: ServiceManagerOptions) {
    const home = o.home ?? os.homedir();
    const cfg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    this.unitPath = path.join(cfg, 'systemd', 'user', UNIT_NAME);
    this.envPath = path.join(cfg, 'twake-desktop-ng', 'twake-sync.env');
    this.pidFile = path.join(o.userData, 'run', 'twake-sync.pid');
    this.spawnInfoFile = path.join(o.userData, 'run', 'twake-sync.spawn.json');
    this.logFile = path.join(o.userData, 'logs', 'twake-sync.log');
  }

  get bin() { return this.o.bin; }

  /** Unit shipped by an installed package, if any. */
  packagedUnit(): string | null {
    const dirs = this.o.systemUnitDirs ?? ['/etc/systemd/user', '/usr/lib/systemd/user', '/usr/local/lib/systemd/user'];
    return dirs.map(d => path.join(d, UNIT_NAME)).find(p => fs.existsSync(p)) ?? null;
  }

  /** The user unit in ~/.config was written by this app (not by the user). */
  private ownsUserUnit(): boolean {
    try { return fs.readFileSync(this.unitPath, 'utf8').startsWith(UNIT_HEADER); } catch { return false; }
  }

  async mode(): Promise<ServiceMode> {
    if (this.o.mode) return this.o.mode;
    if (!this.modeCache) {
      const r = await run('systemctl', ['--user', 'show-environment'], 5000);
      this.modeCache = r.code === 0 ? 'systemd' : 'spawn';
    }
    return this.modeCache;
  }

  private log(event: string, data: Record<string, unknown> = {}) { this.o.log?.(event, data); }

  /** Installs (or updates) the service for `mountPoint` and (re)starts it. */
  async install(mountPoint: string): Promise<{ mode: ServiceMode; detail: string }> {
    fs.mkdirSync(mountPoint, { recursive: true });
    const mode = await this.mode();
    if (mode === 'systemd') {
      // Installed packages (deb/rpm, lot 9) ship /usr/lib/systemd/user/twake-sync.service, which
      // reads TWAKE_MOUNT from ~/.config/twake-desktop-ng/twake-sync.env: only that file is
      // written (and a unit of ours left in ~/.config, which would shadow it, is removed).
      // Without a packaged unit (development, tarball), the app writes its own user unit.
      const packaged = this.packagedUnit();
      const [file, content] = packaged
        ? [this.envPath, envFile(mountPoint, this.o.extraArgs)]
        : [this.unitPath, unitFile(this.o.bin, mountPoint, this.o.extraArgs)];
      const changed = (() => { try { return fs.readFileSync(file, 'utf8') !== content; } catch { return true; } })();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (changed) fs.writeFileSync(file, content);
      if (packaged && this.ownsUserUnit()) fs.rmSync(this.unitPath, { force: true });
      await run('systemctl', ['--user', 'daemon-reload']);
      const en = await run('systemctl', ['--user', 'enable', UNIT_NAME]);
      const st = await run('systemctl', ['--user', changed ? 'restart' : 'start', UNIT_NAME]);
      this.log('service-install', { mode, unit: packaged ?? this.unitPath, config: file, changed, enable: en.code, start: st.code, out: st.out.slice(0, 300) });
      if (st.code !== 0) throw new Error(`systemctl --user start ${UNIT_NAME} : ${st.out}`);
      return { mode, detail: packaged ?? this.unitPath };
    }
    // Without systemd the service outlives the app (detached): relaunching the app must not restart it
    // (A.2, 2026-12-15). Kept when it runs the same binary (not replaced by an update) on the same mount point.
    const pid = this.spawnedPid();
    if (pid && this.spawnedMatches(pid, mountPoint)) {
      this.log('service-kept', { mode, pid, mountPoint });
      return { mode, detail: this.pidFile };
    }
    await this.stopSpawned();
    await this.spawnService(mountPoint);
    return { mode, detail: this.pidFile };
  }

  /** Identity of the service binary: a package update replaces the file (new inode / mtime). */
  private binIdentity(): string | null {
    try { const st = fs.statSync(this.o.bin); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return null; }
  }

  private spawnArgs(mountPoint: string): string[] { return [...(this.o.extraArgs ?? []), 'mount', mountPoint]; }

  /** The detached service `pid` was started by this app with the current binary, arguments and mount point. */
  private spawnedMatches(pid: number, mountPoint: string): boolean {
    let info: { pid?: number; bin?: string; binId?: string; args?: string[] };
    try { info = JSON.parse(fs.readFileSync(this.spawnInfoFile, 'utf8')); } catch { return false; }
    const args = this.spawnArgs(mountPoint);
    if (info.pid !== pid || info.bin !== this.o.bin || info.binId !== this.binIdentity()
      || JSON.stringify(info.args) !== JSON.stringify(args)) return false;
    // Pid reuse (after a reboot the pid file may name an unrelated process): its command line must hold ours.
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const at = argv.indexOf(this.o.bin);
      return at >= 0 && JSON.stringify(argv.slice(at + 1)) === JSON.stringify(args);
    } catch {
      return process.platform !== 'linux'; // no /proc: trust the pid + info files
    }
  }

  /** "Relancer le service". */
  async restart(mountPoint: string): Promise<void> {
    const mode = await this.mode();
    if (mode === 'systemd') {
      if (!this.packagedUnit() && !fs.existsSync(this.unitPath)) { await this.install(mountPoint); return; }
      const r = await run('systemctl', ['--user', 'restart', UNIT_NAME]);
      this.log('service-restart', { mode, code: r.code, out: r.out.slice(0, 300) });
      return;
    }
    await this.stopSpawned();
    await this.spawnService(mountPoint);
  }

  /** Stops and disables the service (sign-out). */
  async uninstall(): Promise<void> {
    if ((await this.mode()) === 'systemd') {
      await run('systemctl', ['--user', 'disable', '--now', UNIT_NAME]);
      if (this.ownsUserUnit()) fs.rmSync(this.unitPath, { force: true });
      await run('systemctl', ['--user', 'daemon-reload']);
    } else {
      await this.stopSpawned();
    }
    this.log('service-uninstall');
  }

  /** systemd: ActiveState; spawn: running pid or "inactive". */
  async state(): Promise<string> {
    if ((await this.mode()) === 'systemd') return (await run('systemctl', ['--user', 'is-active', UNIT_NAME])).out || 'unknown';
    const pid = this.spawnedPid();
    return pid ? `running (pid ${pid})` : 'inactive';
  }

  private spawnedPid(): number | null {
    try {
      const pid = Number(fs.readFileSync(this.pidFile, 'utf8'));
      if (pid > 0) { process.kill(pid, 0); return pid; }
    } catch { /* not running */ }
    return null;
  }

  private async spawnService(mountPoint: string) {
    fs.mkdirSync(path.dirname(this.pidFile), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    // A previous crash may have left a dead FUSE mount ("Transport endpoint is not connected").
    try { fs.statSync(mountPoint); } catch { void run('fusermount3', ['-u', '-z', mountPoint]); }
    const args = this.spawnArgs(mountPoint);
    // Right after the binary was rewritten (package update), exec may fail with ETXTBSY while another thread's
    // fork still holds a write descriptor on it: retry a few times instead of leaving no service.
    let pid: number | undefined;
    for (let attempt = 0; attempt < 10 && !pid; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 100 * attempt));
      const out = fs.openSync(this.logFile, 'a', 0o600);
      const child = spawn(this.o.bin, args, { detached: true, stdio: ['ignore', out, out] });
      fs.closeSync(out);
      child.on('error', e => this.log('service-spawn-error', { attempt, error: String(e) }));
      child.unref();
      pid = child.pid;
    }
    if (!pid) throw new Error(`cannot start ${this.o.bin}`);
    fs.writeFileSync(this.pidFile, String(pid), { mode: 0o600 });
    fs.writeFileSync(this.spawnInfoFile, JSON.stringify({ pid, bin: this.o.bin, binId: this.binIdentity(), args, mountPoint }), { mode: 0o600 });
    this.log('service-spawn', { pid, mountPoint, log: this.logFile });
  }


  private async stopSpawned() {
    const pid = this.spawnedPid();
    if (!pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch { return; }
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise(r => setTimeout(r, 100));
    }
    fs.rmSync(this.pidFile, { force: true });
    fs.rmSync(this.spawnInfoFile, { force: true });
    this.log('service-stopped', { pid });
  }
}
