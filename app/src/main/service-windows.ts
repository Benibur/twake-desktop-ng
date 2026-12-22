// Lifecycle of the sync service on Windows (twake-vfs.exe, Cloud Files; docs/decisions/018).
//
// - Started at logon by a per-user **Run key** (HKCU\Software\Microsoft\Windows\CurrentVersion\Run, value
//   "TwakeDesktopNG.Sync"): `conhost.exe --headless "<twake-vfs.exe>" --root "<Twake Drive>" --log-file … run`,
//   so it runs in the user's interactive session (Cloud Files callbacks, Explorer), unelevated, without a console
//   window, even when the app is not opened. No administrator right is needed to write it.
// - Started now (after the wizard, at app start if it is not running) by the app itself: detached process, no
//   window. One instance per session (named mutex in twake-vfs).
// - Its identity (pid, exe, root) is read from its own API (`status`), so the app can restart a service it did not
//   start (the one of the Run key). "Relancer le service" = stop (TerminateProcess) + start.
// - The installer (NSIS) stops it before replacing files; the app starts it again after an update.
// - Supervised while the app runs (2026-12-22, P52): every `superviseMs` the app checks that the service answers or at
//   least runs (it does not answer during its initial sync); when no twake-vfs.exe of the user runs any more (it
//   died, or exited at once), it is started again, at once the first time, then after 2 s, 4 s… up to 5 min while it
//   keeps dying (counter reset once it answers).
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE = 'TwakeDesktopNG.Sync';

export type Exec = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;

const defaultExec: Exec = (cmd, args) => new Promise(resolve => {
  execFile(cmd, args, { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, out: `${stdout}${stderr}`.trim() });
  });
});

/** What the running service says about itself (`status` of its API), null if it does not answer. */
export type ServiceProbe = () => Promise<{ pid?: number; exe?: string; root?: string } | null>;

export interface WindowsServiceOptions {
  bin: string;
  userData: string;
  probe: ServiceProbe;
  exec?: Exec;
  /** Starts the detached process; returns its pid (tests replace it). */
  launch?: (bin: string, args: string[], logFile: string) => number | undefined;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number) => void;
  systemRoot?: string;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Period of the supervision (ms; 0: none, tests call `check()`). Default 10 s. */
  superviseMs?: number;
  /** Clock of the supervision (tests). */
  now?: () => number;
}

/** Longest wait before starting again a service that keeps dying. */
export const SUPERVISE_MAX_BACKOFF_MS = 5 * 60_000;

/** Command line of the Run key value. */
export function runCommand(bin: string, args: string[], systemRoot = process.env.SystemRoot || 'C:\\Windows'): string {
  const q = (s: string) => `"${s.replace(/"/g, '')}"`;
  return [q(path.win32.join(systemRoot, 'System32', 'conhost.exe')), '--headless', q(bin), ...args.map(a => (/[\s"]/.test(a) ? q(a) : a))].join(' ');
}

function defaultLaunch(bin: string, args: string[], logFile: string): number | undefined {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const child = spawn(bin, args, { detached: true, windowsHide: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

function defaultIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const sameFile = (a?: string, b?: string) => !!a && !!b && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

export class WindowsServiceManager {
  readonly logFile: string;
  readonly pidFile: string;
  private readonly exec: Exec;
  /** Folder of the service that should be running (set by install/restart, cleared by uninstall). */
  private wanted?: string;
  private timer?: ReturnType<typeof setInterval>;
  /** Restarts since the service last answered, and when the next one may happen. */
  private failures = 0;
  private nextTry = 0;
  /** install/restart/stop in progress: the supervision stays out of the way. */
  private busy = 0;

  constructor(private readonly o: WindowsServiceOptions) {
    this.logFile = path.join(o.userData, 'logs', 'twake-vfs.log');
    this.pidFile = path.join(o.userData, 'run', 'twake-vfs.pid');
    this.exec = o.exec ?? defaultExec;
  }

  get bin() { return this.o.bin; }

  private log(event: string, data: Record<string, unknown> = {}) { this.o.log?.(event, data); }

  args(mountPoint: string): string[] {
    return ['--root', mountPoint, '--log-file', this.logFile, 'run'];
  }

  /** Writes the Run key (start at logon) and starts the service now unless the right one already runs. */
  async install(mountPoint: string): Promise<{ mode: 'windows'; detail: string }> {
    this.busy++;
    try { return await this.doInstall(mountPoint); } finally { this.busy--; this.supervise(mountPoint); }
  }

  private async doInstall(mountPoint: string): Promise<{ mode: 'windows'; detail: string }> {
    fs.mkdirSync(mountPoint, { recursive: true });
    const cmd = runCommand(this.o.bin, this.args(mountPoint), this.o.systemRoot);
    const r = await this.exec('reg.exe', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', cmd, '/f']);
    this.log('service-install', { mode: 'windows', runKey: `${RUN_KEY}\\${RUN_VALUE}`, code: r.code, out: r.out.slice(0, 200) });
    if (r.code !== 0) throw new Error(`reg add ${RUN_VALUE} : ${r.out}`);
    const running = await this.o.probe().catch(() => null);
    if (running && sameFile(running.exe, this.o.bin) && sameFile(running.root, mountPoint)) {
      this.log('service-running', { pid: running.pid });
      return { mode: 'windows', detail: `running (pid ${running.pid})` };
    }
    await this.stop();
    this.start(mountPoint);
    return { mode: 'windows', detail: this.pidFile };
  }

  async restart(mountPoint: string): Promise<void> {
    this.busy++;
    try {
      await this.stop();
      this.start(mountPoint);
    } finally { this.busy--; }
    this.log('service-restart', { mode: 'windows' });
    this.supervise(mountPoint);
  }

  /** Sign-out: no more start at logon, service stopped. */
  async uninstall(): Promise<void> {
    this.unsupervise();
    await this.exec('reg.exe', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
    await this.stop();
    this.log('service-uninstall', { mode: 'windows' });
  }

  /** Keeps the service of `mountPoint` running while the app runs (see the module comment). */
  supervise(mountPoint: string) {
    this.wanted = mountPoint;
    const ms = this.o.superviseMs ?? 10_000;
    if (!this.timer && ms > 0) {
      this.timer = setInterval(() => { void this.check().catch(e => this.log('service-supervise-error', { error: String(e) })); }, ms);
      this.timer.unref?.();
    }
  }

  unsupervise() {
    this.wanted = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One supervision step: what it found or did. */
  async check(): Promise<'idle' | 'ok' | 'running' | 'waiting' | 'restarted'> {
    const mp = this.wanted;
    if (!mp || this.busy) return 'idle';
    const s = await this.o.probe().catch(() => null);
    if (s?.pid) { this.failures = 0; this.nextTry = 0; return 'ok'; }
    // Not answering: still starting (initial sync), or held by another instance of this session (the Run key's)?
    if (await this.running()) return 'running';
    if (this.busy || this.wanted !== mp) return 'idle';
    const now = (this.o.now ?? Date.now)();
    if (now < this.nextTry) return 'waiting';
    this.failures++;
    const backoff = Math.min(SUPERVISE_MAX_BACKOFF_MS, 2000 * 2 ** (this.failures - 1));
    this.nextTry = now + backoff;
    this.log('service-died', { failures: this.failures, nextRetryMs: backoff });
    this.start(mp);
    return 'restarted';
  }

  /** Is a twake-vfs.exe of this user running (the one we started, or another one: Run key)? */
  private async running(): Promise<boolean> {
    const image = path.win32.basename(this.o.bin);
    const filters = ['/FI', `IMAGENAME eq ${image}`];
    if (process.env.USERNAME) filters.push('/FI', `USERNAME eq ${process.env.USERNAME}`);
    const t = await this.exec('tasklist.exe', [...filters, '/FO', 'CSV', '/NH']);
    return t.code === 0 && t.out.toLowerCase().includes(image.toLowerCase());
  }

  async state(): Promise<string> {
    const s = await this.o.probe().catch(() => null);
    return s?.pid ? `running (pid ${s.pid})` : 'inactive';
  }

  private start(mountPoint: string) {
    fs.mkdirSync(path.dirname(this.pidFile), { recursive: true });
    const pid = (this.o.launch ?? defaultLaunch)(this.o.bin, this.args(mountPoint), this.logFile);
    if (pid) fs.writeFileSync(this.pidFile, String(pid));
    this.log('service-spawn', { pid, mountPoint, log: this.logFile });
  }

  /** Stops the running service: the pid it reports (it may come from the Run key), else the one we started. */
  async stop(): Promise<void> {
    const alive = this.o.isAlive ?? defaultIsAlive;
    const kill = this.o.kill ?? ((pid: number) => process.kill(pid));
    const pids = new Set<number>();
    const s = await this.o.probe().catch(() => null);
    if (s?.pid) pids.add(s.pid);
    // The pid we started (the service may not answer yet: initial sync), if it is still twake-vfs (pids are reused).
    try {
      const p = Number(fs.readFileSync(this.pidFile, 'utf8'));
      if (p > 0 && !pids.has(p)) {
        const t = await this.exec('tasklist.exe', ['/FI', `PID eq ${p}`, '/FO', 'CSV', '/NH']);
        if (t.out.toLowerCase().includes(path.win32.basename(this.o.bin).toLowerCase())) pids.add(p);
      }
    } catch { /* none */ }
    for (const pid of pids) {
      if (!alive(pid)) continue;
      try { kill(pid); } catch (e) { this.log('service-kill-failed', { pid, error: String(e) }); continue; }
      for (let i = 0; i < 100 && alive(pid); i++) await new Promise(r => setTimeout(r, 100));
      this.log('service-stopped', { pid });
    }
    fs.rmSync(this.pidFile, { force: true });
  }
}
