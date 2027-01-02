// Lifecycle of the sync services (twake-sync) on Linux: one per account (ADR 034), found next to the app (or
// configured), installed as an instance of the systemd --user template unit (`twake-sync@<id>.service`: `twake-sync
// --instance <space> --data-dir … --cache-dir … mount "<folder>"`, tokens read from the account's item of the secret
// store) and started after the wizard; "Relancer le service" restarts it. Without a systemd user manager (containers,
// some distros), the app starts it itself as a detached process (pid file in the account's run directory).
// Windows: service-windows.ts (Run key + detached process). macOS: service-macos.ts (a supervisor that macOS starts).
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Unit of an install made before ADR 034 (one account): replaced by `twake-sync@<id>.service`, disabled at the first
 *  start of this version (Q11). Still shipped by the packages for one more version. */
export const UNIT_NAME = 'twake-sync.service';
/** Template unit: one instance per account (ADR 034), `twake-sync@ben.twake.app.service`. */
export const TEMPLATE_NAME = 'twake-sync@.service';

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

/** The account a service runs for (accounts.ts, `accountPaths`). */
export interface ServiceAccount {
  id: string;
  /** Address of the space: `twake-sync --instance` (its item in the OS secret store). */
  url: string;
  dataDir: string;
  cacheDir: string;
  /** Spawn mode: pid and launch files. */
  runDir: string;
  /** Spawn mode: log of the detached service. */
  serviceLog: string;
  /** Instance of the template unit, `twake-sync@<id>.service`. */
  unit: string;
  /** Environment file of the unit (~/.config/twake-desktop-ng/accounts/<id>.env). */
  envFile: string;
}

const envQuote = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** ~/.config/twake-desktop-ng/accounts/<id>.env, read by the template unit (packaged or written by the app). */
export function accountEnvFile(a: ServiceAccount, mountPoint: string): string {
  return `# Written by Twake Desktop NG: settings of ${a.unit} (ADR 034).
TWAKE_MOUNT=${envQuote(mountPoint)}
TWAKE_INSTANCE=${envQuote(a.url)}
TWAKE_DATA_DIR=${envQuote(a.dataDir)}
TWAKE_CACHE_DIR=${envQuote(a.cacheDir)}
`;
}

/** Content of ~/.config/systemd/user/twake-sync@.service (no packaged unit: development, tarball). */
export function templateUnitFile(bin: string, extraArgs: string[] = []): string {
  const q = systemdQuote;
  return `${UNIT_HEADER} (template: one instance per account, ADR 034; rewritten at each sign-in).
[Unit]
Description=Twake Desktop NG : synchronisation de Twake Drive (compte %i)
After=network-online.target dbus.socket

[Service]
Type=simple
EnvironmentFile=%E/twake-desktop-ng/accounts/%i.env
ExecStartPre=/bin/mkdir -p \${TWAKE_MOUNT}
ExecStartPre=-fusermount3 -u -z \${TWAKE_MOUNT}
ExecStart=${q(bin)} ${extraArgs.map(q).join(' ')}${extraArgs.length ? ' ' : ''}--instance \${TWAKE_INSTANCE} --data-dir \${TWAKE_DATA_DIR} --cache-dir \${TWAKE_CACHE_DIR} mount \${TWAKE_MOUNT}
ExecStopPost=-fusermount3 -u -z \${TWAKE_MOUNT}
Restart=on-failure
RestartSec=5
TimeoutStopSec=10

[Install]
WantedBy=default.target
`;
}

/** Arguments of twake-sync for an account (spawn mode; the unit builds the same from its environment file). */
export function serviceArgs(a: ServiceAccount, mountPoint: string, extraArgs: string[] = []): string[] {
  return [...extraArgs, '--instance', a.url, '--data-dir', a.dataDir, '--cache-dir', a.cacheDir, 'mount', mountPoint];
}

export type ServiceMode = 'systemd' | 'spawn';

/** What the app needs from a service manager (Linux: ServiceManager; Windows: WindowsServiceManager; macOS:
 *  MacServiceManager, which leaves the choice of the folder to the system). */
export interface ManagedService {
  readonly bin: string;
  install(mountPoint: string): Promise<{ mode: string; detail: string }>;
  restart(mountPoint: string): Promise<void>;
  /** macOS: the folder where the system left what was not sent, if there is one. */
  uninstall(): Promise<string | void>;
  state(): Promise<string>;
}

export interface ServiceManagerOptions {
  bin: string;
  userData: string;
  /** The account this service runs for. */
  account: ServiceAccount;
  /** Forced mode (TDESK_SERVICE_MODE); default: systemd when a user manager answers. */
  mode?: ServiceMode;
  /** Extra arguments of twake-sync before `mount` (tests). */
  extraArgs?: string[];
  home?: string;
  /** Where packaged units are looked for (tests). */
  systemUnitDirs?: string[];
  /** systemctl runner (tests). */
  run?: (cmd: string, args: string[], timeout?: number) => Promise<{ code: number; out: string }>;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export class ServiceManager implements ManagedService {
  private modeCache?: ServiceMode;
  /** ~/.config/systemd/user/twake-sync@.service (written when no package ships it). */
  readonly templatePath: string;
  /** ~/.config/systemd/user/twake-sync.service of an install made before ADR 034. */
  readonly legacyUnitPath: string;
  readonly pidFile: string;
  /** Spawn mode: what the running service was started with (binary identity, arguments, mount point). */
  readonly spawnInfoFile: string;
  private readonly sh: NonNullable<ServiceManagerOptions['run']>;

  constructor(private readonly o: ServiceManagerOptions) {
    const home = o.home ?? os.homedir();
    const cfg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    this.templatePath = path.join(cfg, 'systemd', 'user', TEMPLATE_NAME);
    this.legacyUnitPath = path.join(cfg, 'systemd', 'user', UNIT_NAME);
    this.pidFile = path.join(o.account.runDir, 'twake-sync.pid');
    this.spawnInfoFile = path.join(o.account.runDir, 'twake-sync.spawn.json');
    this.sh = o.run ?? run;
  }

  get bin() { return this.o.bin; }
  get unit() { return this.o.account.unit; }
  get logFile() { return this.o.account.serviceLog; }

  /** Template unit shipped by an installed package, if any. */
  packagedUnit(): string | null {
    const dirs = this.o.systemUnitDirs ?? ['/etc/systemd/user', '/usr/lib/systemd/user', '/usr/local/lib/systemd/user'];
    return dirs.map(d => path.join(d, TEMPLATE_NAME)).find(p => fs.existsSync(p)) ?? null;
  }

  private static ours(file: string): boolean {
    try { return fs.readFileSync(file, 'utf8').startsWith(UNIT_HEADER); } catch { return false; }
  }

  async mode(): Promise<ServiceMode> {
    if (this.o.mode) return this.o.mode;
    if (!this.modeCache) {
      const r = await this.sh('systemctl', ['--user', 'show-environment'], 5000);
      this.modeCache = r.code === 0 ? 'systemd' : 'spawn';
    }
    return this.modeCache;
  }

  private log(event: string, data: Record<string, unknown> = {}) { this.o.log?.(event, { account: this.o.account.id, ...data }); }

  /** Install made before ADR 034 (Q11): its unit `twake-sync.service` is disabled and stopped, our own copy removed;
   *  the account's data stay where they are (its environment file points to them). */
  private async migrateLegacyUnit() {
    const en = await this.sh('systemctl', ['--user', 'is-enabled', UNIT_NAME], 5000);
    const ac = await this.sh('systemctl', ['--user', 'is-active', UNIT_NAME], 5000);
    if (en.out === 'enabled' || ac.out === 'active' || ac.out === 'activating') {
      await this.sh('systemctl', ['--user', 'disable', '--now', UNIT_NAME]);
      this.log('service-migrated', { from: UNIT_NAME, to: this.unit, enabled: en.out, active: ac.out });
    }
    if (ServiceManager.ours(this.legacyUnitPath)) fs.rmSync(this.legacyUnitPath, { force: true });
  }

  /** Installs (or updates) the account's service for `mountPoint` and (re)starts it. */
  async install(mountPoint: string): Promise<{ mode: ServiceMode; detail: string }> {
    fs.mkdirSync(mountPoint, { recursive: true });
    const mode = await this.mode();
    if (mode === 'systemd') {
      await this.migrateLegacyUnit();
      // Installed packages ship /usr/lib/systemd/user/twake-sync@.service: only the account's environment file is
      // written (and a template of ours left in ~/.config, which would shadow it, is removed). Without a packaged
      // unit (development, tarball), the app writes its own template.
      const packaged = this.packagedUnit();
      const writes: [string, string][] = [[this.o.account.envFile, accountEnvFile(this.o.account, mountPoint)]];
      if (!packaged) writes.push([this.templatePath, templateUnitFile(this.o.bin, this.o.extraArgs)]);
      let changed = false;
      for (const [file, content] of writes) {
        const same = (() => { try { return fs.readFileSync(file, 'utf8') === content; } catch { return false; } })();
        if (same) continue;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        changed = true;
      }
      if (packaged && ServiceManager.ours(this.templatePath)) fs.rmSync(this.templatePath, { force: true });
      await this.sh('systemctl', ['--user', 'daemon-reload']);
      const en = await this.sh('systemctl', ['--user', 'enable', this.unit]);
      const st = await this.sh('systemctl', ['--user', changed ? 'restart' : 'start', this.unit]);
      this.log('service-install', { mode, unit: this.unit, template: packaged ?? this.templatePath, changed, enable: en.code, start: st.code, out: st.out.slice(0, 300) });
      if (st.code !== 0) throw new Error(`systemctl --user start ${this.unit} : ${st.out}`);
      return { mode, detail: packaged ?? this.templatePath };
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

  private spawnArgs(mountPoint: string): string[] { return serviceArgs(this.o.account, mountPoint, this.o.extraArgs); }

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
      if (!fs.existsSync(this.o.account.envFile)) { await this.install(mountPoint); return; }
      const r = await this.sh('systemctl', ['--user', 'restart', this.unit]);
      this.log('service-restart', { mode, code: r.code, out: r.out.slice(0, 300) });
      return;
    }
    await this.stopSpawned();
    await this.spawnService(mountPoint);
  }

  /** Stops and disables the account's service (removal of the account, sign-out). */
  async uninstall(): Promise<void> {
    if ((await this.mode()) === 'systemd') {
      await this.sh('systemctl', ['--user', 'disable', '--now', this.unit]);
      fs.rmSync(this.o.account.envFile, { force: true });
      // Our template goes with the last account.
      const dir = path.dirname(this.o.account.envFile);
      const left = (() => { try { return fs.readdirSync(dir).filter(f => f.endsWith('.env')); } catch { return []; } })();
      if (!left.length && ServiceManager.ours(this.templatePath)) fs.rmSync(this.templatePath, { force: true });
      await this.sh('systemctl', ['--user', 'daemon-reload']);
    } else {
      await this.stopSpawned();
    }
    this.log('service-uninstall');
  }

  /** systemd: ActiveState; spawn: running pid or "inactive". */
  async state(): Promise<string> {
    if ((await this.mode()) === 'systemd') return (await this.sh('systemctl', ['--user', 'is-active', this.unit])).out || 'unknown';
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
    try { fs.statSync(mountPoint); } catch { void this.sh('fusermount3', ['-u', '-z', mountPoint]); }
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
