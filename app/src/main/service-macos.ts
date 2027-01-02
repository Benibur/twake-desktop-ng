// Lifecycle of the sync services on macOS (ADR 037, macos/README.md).
//
// - One service per account (twake-vfs-macos), all held by one supervisor (TwakeSupervisor), an agent that macOS starts
//   with the session. The app does not start the services: it records each account in `accounts/<id>/account.json` of
//   the app group's container, and the supervisor follows that list.
// - MacAgent has the supervisor run. macOS remembers where the program was and how it was signed when it was registered:
//   registered again when the app moved or changed, or when macOS says « enabled » and starts nothing. When the user does
//   not want it in the background (System Settings), the app starts it itself: it then leaves with the app.
// - MacServiceManager records one account, and takes the record away. The supervisor does the rest: folder out of the
//   Finder, data erased.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderSafe } from './accounts';
import type { AccountPaths } from './accounts';
import type { ManagedService } from './service';
import type { Opener } from './system';
import type { ServiceClient } from '../service/client';
import type { ParamsOf } from '../service/contract';

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

/** What macos/build.sh put in the package. */
export interface MacInstallation {
  /** The application: « …/Twake Desktop NG.app ». */
  app: string;
  /** Container of the app group, common to the app, the supervisor, the services and the Finder extension. */
  container: string;
  /** Property list of the supervisor's agent, `SMAppService.agent(plistName:)`. */
  agent: string;
  /** Folder of the supervisor and of the service. */
  programs: string;
}

/** null: not a macOS package (development, tests). */
export function macInstallation(resourcesPath: string | undefined, home = os.homedir()): MacInstallation | null {
  if (!resourcesPath) return null;
  try {
    const { group, agent } = JSON.parse(fs.readFileSync(path.join(resourcesPath, 'macos.json'), 'utf8')) as { group: string; agent: string };
    return {
      app: path.dirname(path.dirname(resourcesPath)), agent,
      container: path.join(home, 'Library', 'Group Containers', group),
      programs: path.join(path.dirname(resourcesPath), 'Helpers', 'Twake Drive.app', 'Contents', 'MacOS'),
    };
  } catch { return null; }
}

type Service = Pick<ServiceClient, 'call'>;
/** Tells the user that nothing opens. */
type Failed = (p: string, error: Error) => void;

/** Has the sync service open an item of the Twake Drive folder. macOS lets an application into the folders of its own
 *  extension only: this one would have to ask the user, and stops until the answer, even to have the Finder open them
 *  (core/crates/twake-vfs-macos/src/open.rs). Returns an error message, or ''. */
export const macShow = (service: Service, item: ParamsOf<'fp.show'>, failed: Failed): Promise<string> =>
  service.call('fp.show', item).then(() => '', (e: Error) => { failed(item.path ?? item.local_path ?? '', e); return e.message; });

/** `serviceOf`: the service of the account whose folder holds `p`. */
export function macOpener(serviceOf: (p: string) => Service | undefined, other: Opener, failed: Failed): Opener {
  return {
    openPath: p => { const s = serviceOf(p); return s ? macShow(s, { local_path: p }, failed) : other.openPath(p); },
    showItemInFolder: p => { const s = serviceOf(p); if (s) void macShow(s, { local_path: p, reveal: true }, failed); else other.showItemInFolder(p); },
  };
}

/** Same places as `AccountFolder` (macos/Shared/Account.swift). */
export function macPaths(container: string, id: string): Pick<AccountPaths, 'dataDir' | 'cacheDir' | 'socket' | 'serviceLog'> {
  const dataDir = path.join(container, 'accounts', id, 'data');
  const socket = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return { dataDir, cacheDir: dataDir, socket: path.join(container, 's', socket), serviceLog: path.join(container, 'logs', `${id}.log`) };
}

/** `SMAppService.Status`, as Electron names it. */
export type AgentStatus = 'not-registered' | 'enabled' | 'requires-approval' | 'not-found';

export interface MacAgentOptions {
  installation: MacInstallation;
  /** Version of the app. */
  version: string;
  /** What was registered: place and version of the app. */
  stateFile: string;
  /** The agent in the login items (Electron's `getLoginItemSettings` / `setLoginItemSettings`). */
  loginItem: { status: () => AgentStatus; set: (on: boolean) => void };
  /** A service answers. It ends with its supervisor: that one runs too, no need to look for it. */
  answers?: () => boolean;
  /** Pid of the supervisor that runs, whoever started it (tests replace it). */
  supervisor?: () => Promise<number | null>;
  kill?: (pid: number) => void;
  /** Starts a supervisor that leaves with the app. */
  attach?: (ended: () => void) => { stop: () => void };
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Period of the supervision (ms; 0: none, tests call `check()`). Default 10 s. */
  superviseMs?: number;
  now?: () => number;
}

/** macOS takes about ten seconds to give up on a program it does not want to start: no use registering it again before. */
const ABSENT_MS = 12_000;
const ABSENT_MAX_MS = 5 * 60_000;
/** A supervisor started again: the time for its services to answer. */
const RESTART_MS = 15_000;

export class MacAgent {
  private wanted = false;
  private child?: { stop: () => void };
  private restartedAt?: number;
  /** macOS did not take the registration: not asked again before the next start of the app. */
  private refused = false;
  private absentSince?: number;
  private patience = ABSENT_MS;
  private timer?: ReturnType<typeof setInterval>;
  private step?: ReturnType<MacAgent['look']>;

  constructor(private readonly o: MacAgentOptions) {}

  private log(event: string, data: Record<string, unknown> = {}) { this.o.log?.(event, data); }

  /** The supervisor leaves with the app. */
  get attached() { return !!this.child; }

  /** Has the supervisor run as long as an account needs it. */
  async ensure(): Promise<'agent' | 'attached'> {
    this.wanted = true;
    const ms = this.o.superviseMs ?? 10_000;
    if (!this.timer && ms > 0) {
      this.timer = setInterval(() => { void this.check(); }, ms);
      this.timer.unref?.();
    }
    await this.check();
    return this.child ? 'attached' : 'agent';
  }

  /** One supervision step: what it found or did. */
  check(): ReturnType<MacAgent['look']> {
    this.step ??= this.look().catch(e => { this.log('agent-error', { error: String(e) }); return 'waiting' as const; }).finally(() => { this.step = undefined; });
    return this.step;
  }

  private async look(): Promise<'idle' | 'ok' | 'agent' | 'attached' | 'registered' | 'waiting'> {
    if (!this.wanted) return 'idle';
    let status = this.o.loginItem.status();
    if (status !== 'requires-approval' && !this.refused) {
      if (status === 'enabled' && this.registeredHere()) {
        if (this.child) { this.detach(); return 'agent'; } // allowed since then: macOS has one ready, that waits for this one to leave
        if (this.o.answers?.() || await this.running()) { this.absentSince = undefined; this.patience = ABSENT_MS; return 'ok'; }
        const now = (this.o.now ?? Date.now)();
        this.absentSince ??= now;
        if (now - this.absentSince < this.patience) return 'waiting';
        this.patience = Math.min(this.patience * 2, ABSENT_MAX_MS);
        this.absentSince = now;
      }
      if (status === 'enabled') this.o.loginItem.set(false);
      this.o.loginItem.set(true);
      const before = status;
      status = this.o.loginItem.status();
      this.log('agent-register', { before, status });
      this.refused = status !== 'enabled' && status !== 'requires-approval';
      if (!this.refused) fs.writeFileSync(this.o.stateFile, this.here());
      if (status === 'enabled') { this.detach(); return 'registered'; }
    }
    this.child ??= this.attach();
    return 'attached';
  }

  private here() { return JSON.stringify({ app: this.o.installation.app, version: this.o.version }); }
  private registeredHere() { try { return fs.readFileSync(this.o.stateFile, 'utf8') === this.here(); } catch { return false; } }

  private attach() {
    const ended = () => {
      if (this.child !== child) return; // left for another one since
      this.child = undefined;
      this.log('supervisor-ended');
    };
    const launch = this.o.attach ?? ((ended: () => void) => {
      const p = spawn(path.join(this.o.installation.programs, 'TwakeSupervisor'), ['--attached'], { stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('error', ended).on('exit', ended);
      p.stdin.on('error', () => { /* it ended */ });
      return { stop: () => { p.stdin.end(); } };
    });
    this.log('supervisor-attached');
    const child = launch(ended);
    return child;
  }

  private detach() {
    this.child?.stop();
    this.child = undefined;
  }

  /** Pid of the supervisor that runs. macOS makes the container of the app group when one of our programs asks for it. */
  running(): Promise<number | null> {
    if (this.o.supervisor) return this.o.supervisor();
    return new Promise(resolve => {
      execFile(path.join(this.o.installation.programs, 'TwakeSupervisor'), ['--pid'], { timeout: 10_000 }, (e, out) => resolve(e ? null : Number(out) || null));
    });
  }

  /** Starts it again, with every service: for one that does not answer. Asked by several of them, one after the other: once. */
  async restart() {
    const now = (this.o.now ?? Date.now)();
    if (this.restartedAt !== undefined && now - this.restartedAt < RESTART_MS) return;
    this.restartedAt = now;
    const pid = await this.running(), child = this.child;
    this.log('supervisor-restart', { pid });
    if (pid) (this.o.kill ?? process.kill)(pid);
    for (let i = 0; child && this.child === child && i < 50; i++) await wait(100);
    await this.check();
  }

  /** No account left: nothing to run, once the supervisor has erased what the last one kept. */
  async release() {
    await this.step; // it may be registering
    try { if (fs.readdirSync(path.join(this.o.installation.container, 'accounts')).some(n => n !== '.DS_Store')) return; } catch { /* none ever */ }
    this.wanted = false;
    this.stop();
    if (!['enabled', 'requires-approval'].includes(this.o.loginItem.status())) return;
    this.o.loginItem.set(false);
    fs.rmSync(this.o.stateFile, { force: true });
    this.log('agent-unregister');
  }

  /** The app quits: a supervisor it started itself leaves with it. */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.detach();
  }
}

export interface MacServiceOptions {
  /** The service, for its `account` commands: the supervisor starts its own copy. */
  bin: string;
  container: string;
  account: () => { id: string; label: string; url: string; mountPoint: string };
  probe: () => Promise<{ pid?: number } | null>;
  agent: Pick<MacAgent, 'ensure' | 'running' | 'restart' | 'release'>;
  kill?: (pid: number) => void;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** How long to wait for the supervisor to erase a removed account (ms). */
  erasedWithinMs?: number;
}

/** The service of one account, seen from the app: a record that the supervisor follows. */
export class MacServiceManager implements ManagedService {
  constructor(private readonly o: MacServiceOptions) {}

  get bin() { return this.o.bin; }

  private get folder() { return path.join(this.o.container, 'accounts', this.o.account().id); }
  private get record() { return path.join(this.folder, 'account.json'); }
  /** The supervisor is told of what changes in `accounts/`: the record goes through there, when it comes and when it leaves. */
  private get staged() { return path.join(this.o.container, 'accounts', `.${this.o.account().id}.json`); }

  private log(event: string, data: Record<string, unknown> = {}) { this.o.log?.(event, { account: this.o.account().id, ...data }); }

  async install(): Promise<{ mode: string; detail: string }> {
    const { label, url } = this.o.account();
    const content = JSON.stringify({ label: folderSafe(label), url });
    if (!fs.existsSync(this.o.container)) await this.o.agent.running(); // makes it
    for (let attempt = 1; this.recorded() !== content; attempt++) {
      fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.staged, content, { mode: 0o600 });
      try {
        fs.renameSync(this.staged, this.record);
        this.log('service-install', { mode: 'macos' });
      } catch (e) {
        // The supervisor was erasing what the same account had left.
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 3) throw e;
      }
    }
    return { mode: await this.o.agent.ensure(), detail: this.record };
  }

  private recorded() { try { return fs.readFileSync(this.record, 'utf8'); } catch { return null; } }

  async restart(): Promise<void> {
    const pid = (await this.o.probe().catch(() => null))?.pid;
    this.log('service-restart', { pid });
    if (pid) (this.o.kill ?? process.kill)(pid); // the supervisor starts it again
    else await this.o.agent.restart();
  }

  /** What was not sent to Twake stays on the Mac, in a dated folder that macOS makes beside the former one: its path. */
  async uninstall(): Promise<string | undefined> {
    if (this.recorded() === null) return;
    const before = this.dated();
    fs.renameSync(this.record, this.staged);
    fs.rmSync(this.staged);
    const until = Date.now() + (this.o.erasedWithinMs ?? 30_000);
    while (!this.erased() && Date.now() < until) await wait(100);
    const left = this.dated().find(p => !before.includes(p));
    this.log('service-uninstall', { erased: this.erased(), left });
    await this.o.agent.release();
    return left;
  }

  /** The supervisor puts the folder of a removed account aside, then erases it. */
  private erased() {
    return !fs.readdirSync(path.dirname(this.folder)).some(n => n === path.basename(this.folder) || n.startsWith('.erased-'));
  }

  /** « <folder> (25-12-2026 23:52) ». */
  private dated(): string[] {
    const { mountPoint } = this.o.account(), dir = path.dirname(mountPoint), start = `${path.basename(mountPoint)} (`.normalize('NFC');
    try { return fs.readdirSync(dir).filter(name => name.normalize('NFC').startsWith(start)).map(name => path.join(dir, name)); } catch { return []; }
  }

  async state(): Promise<string> {
    const pid = (await this.o.probe().catch(() => null))?.pid;
    return pid ? `running (pid ${pid})` : 'inactive';
  }
}
