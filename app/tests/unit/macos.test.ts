// macOS integration of the app (ADR 037), testable on Linux: what the package says of itself, the places of an account in
// the container of the app group, the supervisor kept running, the accounts recorded for it, what the user is asked, the
// menu bar and the Dock.
import type { BrowserWindow } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Stand-in for Electron: what it was asked, and what it answers. */
const electron = vi.hoisted(() => {
  const seen = { installed: false, move: (): boolean => true, button: 0, did: [] as unknown[], notification: undefined as Notification | undefined, allowed: true };
  class Notification {
    /** The first time, macOS asks the user whether they want the notifications of this app. */
    static isSupported = () => { if (!seen.allowed) seen.did.push('macOS asks'); return seen.allowed = true; };
    /** What follows each event: `show` once macOS has shown it, `click`. */
    readonly then: Record<string, () => void> = {};
    constructor(readonly text: { title: string; body: string }) {}
    on(event: string, then: () => void) { this.then[event] = then; }
    show() { seen.did.push('notified'); seen.notification = this; }
  }
  return {
    seen, Notification, nativeImage: { createFromBuffer: () => ({}) },
    app: {
      isInApplicationsFolder: () => seen.installed, focus: () => {}, quit: () => { seen.did.push('quit'); },
      moveToApplicationsFolder: () => { seen.did.push('move'); return seen.move(); },
    },
    dialog: {
      // On its own (no window), the question stops the whole application until the answer.
      showMessageBox: async (...args: unknown[]) => { seen.did.push(args.length > 1 ? 'asked in the window' : 'asked'); return { response: seen.button }; },
      showErrorBox: (title: string, content: string) => { seen.did.push(`${title} ${content}`); },
    },
  };
});
vi.mock('electron', () => electron);

import { AccountRuntime } from '../../src/main/account-runtime';
import { defaultMountPoint, labelConflict } from '../../src/main/accounts';
import { DockIcon, TrashNotice, askForNotifications, cannotOpen, inApplications, macMenu, tellWhatIsLeft } from '../../src/main/desktop-macos';
import { MacAgent, MacServiceManager, macInstallation, macOpener, macPaths } from '../../src/main/service-macos';
import type { AgentStatus, MacInstallation } from '../../src/main/service-macos';
import { RpcError } from '../../src/service/client';
import type { ServiceClient } from '../../src/service/client';
import type { ActivityEntry } from '../../src/service/contract';
import { buildScenario } from '../../src/service/mock/scenarios';
import type { AccountConfig } from '../../src/shared/ipc';
import { statusView } from '../../src/shared/present';

let dir: string, mac: MacInstallation;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-mac-'));
  mac = { app: '/Applications/Twake Desktop NG.app', container: path.join(dir, 'group'), agent: 'x.supervisor.plist', programs: '/nowhere' };
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('installation', () => {
  it('reads what the package says of itself, nothing without a macOS package', () => {
    const resources = path.join(dir, 'Twake Desktop NG.app', 'Contents', 'Resources');
    expect(macInstallation(undefined, '/Users/u')).toBeNull();
    expect(macInstallation(resources, '/Users/u')).toBeNull();
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(resources, 'macos.json'), '{"group":"TEAM.app.example","agent":"app.example.supervisor.plist"}');
    expect(macInstallation(resources, '/Users/u')).toEqual({
      app: path.join(dir, 'Twake Desktop NG.app'),
      container: '/Users/u/Library/Group Containers/TEAM.app.example',
      agent: 'app.example.supervisor.plist',
      programs: path.join(dir, 'Twake Desktop NG.app/Contents/Helpers/Twake Drive.app/Contents/MacOS'),
    });
  });

  it('places of an account: the same as the supervisor\'s (macos/Shared/Account.swift)', () => {
    expect(macPaths('/g', 'alice.example.org')).toEqual({
      dataDir: '/g/accounts/alice.example.org/data', cacheDir: '/g/accounts/alice.example.org/data',
      socket: '/g/s/cf290f3a', serviceLog: '/g/logs/alice.example.org.log',
    });
  });
});

describe('place among the applications', () => {
  const start = async (o: { installed?: boolean; button?: number; move?: () => boolean }) => {
    Object.assign(electron.seen, { installed: false, button: 0, move: () => true, did: [], ...o });
    return { runs: await inApplications(() => {}), did: electron.seen.did };
  };

  it('in the Applications folder: nothing to ask', async () => {
    expect(await start({ installed: true })).toEqual({ runs: true, did: [] });
  });

  it('elsewhere: does not run there, moves itself (macOS starts it again) or quits', async () => {
    expect(await start({})).toEqual({ runs: false, did: ['asked', 'move'] });
    expect(await start({ button: 1 })).toEqual({ runs: false, did: ['asked', 'quit'] });
    // The user did not give the authorization macOS asked for.
    expect(await start({ move: () => false })).toEqual({ runs: false, did: ['asked', 'move', 'quit'] });
  });

  it('cannot be moved: says so, and quits', async () => {
    const { runs, did } = await start({ move: () => { throw new Error('read only'); } });
    expect(runs).toBe(false);
    expect(did).toEqual(['asked', 'move', expect.stringContaining('Faites glisser vous-même'), 'quit']);
  });
});

describe('files that a removed account leaves on this Mac', () => {
  const folder = path.join(os.homedir(), 'Library/CloudStorage/TwakeDrive-Pro (25-12-2026 23:52)');
  function tell(window?: Pick<BrowserWindow, 'isVisible'> & { once: (event: string, then: () => void) => void }, button = 0) {
    Object.assign(electron.seen, { button, did: [], notification: undefined });
    let opened = 0;
    tellWhatIsLeft({ label: 'Pro', folder, window: window as BrowserWindow | undefined, open: () => { opened++; } });
    return { did: electron.seen.did, opened: async () => { await Promise.resolve(); await Promise.resolve(); return opened; } };
  }

  it('asked in the window, never on its own', async () => {
    const visible = { isVisible: () => true, once: () => {} };
    const yes = tell(visible);
    expect(yes.did).toEqual(['asked in the window']);
    expect(await yes.opened()).toBe(1);
    expect(await tell(visible, 1).opened()).toBe(0);
  });

  it('the wizard is only opening: asked once it is there', async () => {
    let show = () => {};
    const t = tell({ isVisible: () => false, once: (_event, then) => { show = then; } });
    expect(t.did).toEqual([]);
    show();
    expect(t.did).toEqual(['asked in the window']);
    expect(await t.opened()).toBe(1);
  });

  it('no window: a notification, that says where they are', async () => {
    const t = tell();
    expect(t.did).toEqual(['notified']);
    expect(electron.seen.notification!.text.body).toContain('~/Library/CloudStorage/TwakeDrive-Pro (25-12-2026 23:52)');
    expect(await t.opened()).toBe(0);
    electron.seen.notification!.then.click!();
    expect(await t.opened()).toBe(1);
  });
});

describe('notifications', () => {
  it('macOS is made to ask about them ahead: it does not show the message that raises the question', () => {
    Object.assign(electron.seen, { did: [], allowed: false });
    askForNotifications();
    expect(electron.seen.did).toEqual(['macOS asks']);
    tellWhatIsLeft({ label: 'Pro', folder: '/f', open: () => {} });
    expect(electron.seen.did).toEqual(['macOS asks', 'notified']);
  });
});

describe('the Trash of the Mac was emptied', () => {
  it('explained once, even if it was while the application was not running, and until macOS has shown it', () => {
    Object.assign(electron.seen, { did: [], notification: undefined });
    let given = false, opened = 0;
    const start = () => new TrashNotice({ given: () => given, shown: () => { given = true; } });
    const emptied = [{ id: 7, at: 1, kind: 'trash_emptied', data: {} }] as ActivityEntry[], open = () => { opened++; };
    const notice = start();
    notice.look([], open);
    expect(electron.seen.did).toEqual([]);
    notice.look(emptied, open); // what the service answers when the application connects to it
    notice.look(emptied, open);
    expect(electron.seen.did).toEqual(['notified']);
    electron.seen.notification!.then.click!();
    expect(opened).toBe(1);
    // macOS has not shown it: said at the next start.
    start().look(emptied, open);
    expect(electron.seen.did).toEqual(['notified', 'notified']);
    electron.seen.notification!.then.show!();
    start().look(emptied, open);
    expect(electron.seen.did).toEqual(['notified', 'notified']);
  });
});

describe('folder and label', () => {
  it('macOS gives the place of the folder, named after the application and the label', () => {
    expect(defaultMountPoint('/Users/b', 'Pro Client', true, 'darwin')).toBe('/Users/b/Library/CloudStorage/TwakeDrive-ProClient');
  });

  it('two labels macOS would take for one are refused', () => {
    const others = [{ label: 'Équipe Pro' }];
    for (const same of ['Équipe Pro', 'équipe pro', 'ÉquipePro', 'Équipe Pro'.normalize('NFD')]) expect(labelConflict(same, others)).toMatch(/^Ce libellé .*« Équipe Pro »/);
    expect(labelConflict('Équipe', others)).toBeNull();
  });
});

describe('what the application opens for the user', () => {
  function opener(error?: Error) {
    const did: unknown[] = [];
    const call = async (method: string, params: unknown) => { did.push([method, params]); if (error) throw error; return {}; };
    const files = macOpener(p => (p.startsWith('/Drive/') ? { call } as Pick<ServiceClient, 'call'> : undefined),
      { openPath: async p => { did.push(['other', p]); return ''; }, showItemInFolder: p => { did.push(['other, shown', p]); } }, cannotOpen);
    return { did, files };
  }

  it('in the Twake Drive folder: through the service, macOS would make this application wait for the user\'s consent', async () => {
    const { did, files } = opener(), local_path = '/Drive/Devis « Été ».pdf';
    expect(await files.openPath(local_path)).toBe('');
    files.showItemInFolder(local_path);
    expect(did).toEqual([['fp.show', { local_path }], ['fp.show', { local_path, reveal: true }]]);
  });

  it('a click that opens nothing says why', async () => {
    for (const [error, why] of [
      [new Error('connect ECONNREFUSED'), 'service de synchronisation ne répond pas'],
      [new RpcError(-32004, 'no such item'), 'n\'est plus dans votre Twake Drive'],
      [new RpcError(-32000, 'not mounted'), 'Réglages Système'],
      [new RpcError(-32000, 'No application knows how to open URL file:///Drive/Plan.xyz (Error Domain=NSOSStatusErrorDomain Code=-10814 …)'), 'Aucune application'],
      [new RpcError(-32000, 'what macOS says'), 'what macOS says'],
    ] as const) {
      electron.seen.did = [];
      const { files } = opener(error);
      expect(await files.openPath('/Drive/Plan.xyz')).toBe(error.message);
      files.showItemInFolder('/Drive/Plan.xyz');
      await vi.waitFor(() => expect(electron.seen.did).toHaveLength(2));
      for (const said of electron.seen.did) expect(said).toMatch(new RegExp(`^Impossible d'ouvrir « Plan.xyz ».*${why}`));
    }
  });

  it('elsewhere: directly', async () => {
    const { did, files } = opener();
    await files.openPath('/logs');
    files.showItemInFolder('/diagnostic.json');
    expect(did).toEqual([['other', '/logs'], ['other, shown', '/diagnostic.json']]);
  });
});

/** An agent whose macOS is played by the test. */
function fake(o: { status?: AgentStatus; app?: string; version?: string } = {}) {
  const f = {
    status: o.status ?? 'not-registered' as AgentStatus,
    /** What macOS answers to a registration. */
    allowed: 'enabled' as AgentStatus,
    asked: [] as string[],
    pid: null as number | null,
    looked: 0,
    answers: false,
    killed: [] as number[],
    attached: [] as { stopped: boolean; end: () => void }[],
    clock: 1_000_000,
  };
  const agent = new MacAgent({
    installation: { ...mac, app: o.app ?? mac.app }, version: o.version ?? '1', stateFile: path.join(dir, 'agent.json'), superviseMs: 0, now: () => f.clock,
    loginItem: { status: () => f.status, set: on => { f.asked.push(on ? 'register' : 'unregister'); f.status = on ? f.allowed : 'not-registered'; } },
    supervisor: async () => { f.looked++; return f.pid; },
    answers: () => f.answers,
    kill: pid => { f.killed.push(pid); f.pid = null; },
    attach: ended => { const a = { stopped: false, end: ended }; f.attached.push(a); return { stop: () => { a.stopped = true; } }; },
  });
  return { agent, f };
}

describe('supervisor kept running', () => {
  it('registered once, by this version, from this place', async () => {
    const { agent, f } = fake();
    expect(await agent.ensure()).toBe('agent');
    expect(f.asked).toEqual(['register']);
    f.pid = 42;
    expect(await agent.check()).toBe('ok');
    expect(await agent.ensure()).toBe('agent');
    expect(f.asked).toEqual(['register']);

    // The application is started again: nothing to do.
    const again = fake({ status: 'enabled' });
    again.f.pid = 42;
    await again.agent.ensure();
    expect(again.f.asked).toEqual([]);
  });

  it('macOS keeps the place it had, and the program it saw: registered again when the application moves or changes', async () => {
    await fake().agent.ensure();
    for (const other of [{ app: '/Users/u/Applications/Twake Desktop NG.app' }, { app: '/Users/u/Applications/Twake Desktop NG.app', version: '2' }]) {
      const { agent, f } = fake({ status: 'enabled', ...other });
      f.pid = 42;
      expect(await agent.ensure()).toBe('agent');
      expect(f.asked).toEqual(['unregister', 'register']);
    }
  });

  it('macOS says it is enabled but starts nothing: registered again, later and later', async () => {
    const { agent, f } = fake();
    await agent.ensure();
    f.asked.length = 0;
    const until = async (step: string) => { for (let s = 0; s < 3600; s++, f.clock += 1000) if (await agent.check() === step) return s; return -1; };
    expect(await agent.check()).toBe('waiting');
    expect(await until('registered')).toBe(12);
    expect(f.asked).toEqual(['unregister', 'register']);
    expect(await until('registered')).toBe(24);
    f.pid = 42;
    expect(await agent.check()).toBe('ok');
    f.pid = null;
    expect(await until('registered')).toBe(12);
  });

  it('a service answers: its supervisor runs, no program is started to know', async () => {
    const { agent, f } = fake();
    await agent.ensure();
    f.looked = 0;
    f.answers = true;
    expect(await agent.check()).toBe('ok');
    expect(f.looked).toBe(0);
    f.answers = false;
    expect(await agent.check()).toBe('waiting');
    expect(f.looked).toBe(1);
  });

  it('the user does not want it in the background: it runs with the application', async () => {
    const { agent, f } = fake();
    f.allowed = 'requires-approval';
    expect(await agent.ensure()).toBe('attached');
    expect(agent.attached).toBe(true);
    expect(await agent.check()).toBe('attached');
    expect(f.attached).toHaveLength(1);
    // It ended on its own: started again.
    f.attached[0].end();
    expect(await agent.check()).toBe('attached');
    expect(f.attached).toHaveLength(2);
    // Allowed since then in the Settings: macOS started one, that waits for this one to leave.
    f.status = 'enabled';
    expect(await agent.check()).toBe('agent');
    expect(f.attached[1].stopped).toBe(true);
    expect(agent.attached).toBe(false);
    expect(f.asked).toEqual(['register']);
    // Refused again. The one it had left ends late: that does not concern the new one.
    f.status = 'requires-approval';
    expect(await agent.check()).toBe('attached');
    f.attached[1].end();
    expect(await agent.check()).toBe('attached');
    expect(f.attached).toHaveLength(3);
    agent.stop();
    expect(f.attached[2].stopped).toBe(true);
  });

  it('macOS refuses to register it: it runs with the application, asked once', async () => {
    const { agent, f } = fake();
    f.allowed = 'not-found';
    expect(await agent.ensure()).toBe('attached');
    expect(await agent.check()).toBe('attached');
    expect(f.asked).toEqual(['register']);
    expect(f.attached).toHaveLength(1);
  });

  it('« Relancer le service » : macOS starts the supervisor again', async () => {
    const { agent, f } = fake();
    await agent.ensure();
    f.pid = 42;
    await agent.restart();
    expect(f.killed).toEqual([42]);
    // A second account that does not answer asks for the same: the one macOS has just started is left alone.
    f.pid = 43;
    await agent.restart();
    expect(f.killed).toEqual([42]);
    f.clock += 60_000;
    await agent.restart();
    expect(f.killed).toEqual([42, 43]);
  });

  it('unregistered with the last account, once nothing is left of it', async () => {
    const { agent, f } = fake();
    await agent.ensure();
    f.asked.length = 0;
    fs.mkdirSync(path.join(mac.container, 'accounts', '.erased-1'), { recursive: true });
    await agent.release();
    expect(f.asked).toEqual([]);
    fs.rmSync(path.join(mac.container, 'accounts', '.erased-1'), { recursive: true });
    await agent.release();
    expect(f.asked).toEqual(['unregister']);
    expect(await agent.check()).toBe('idle');
    // Another account later.
    expect(await agent.ensure()).toBe('agent');
    // One that comes while the last one leaves.
    f.asked.length = 0;
    void agent.check();
    const released = agent.release();
    fs.mkdirSync(path.join(mac.container, 'accounts', 'bob.example.org'));
    await released;
    expect(f.asked).toEqual([]);
  });
});

describe('accounts recorded for the supervisor', () => {
  const alice = { id: 'alice.example.org', label: 'Alice', url: 'https://alice.example.org', mountPoint: '/nowhere/TwakeDrive-Alice' };
  const file = () => path.join(mac.container, 'accounts', alice.id, 'account.json');
  function manager(account = alice, running: { pid: number } | null = null) {
    const did: string[] = [];
    const m = new MacServiceManager({
      bin: '/nowhere/twake-vfs-macos', container: mac.container, account: () => account, probe: async () => running, erasedWithinMs: 2000,
      kill: pid => { did.push(`kill ${pid}`); },
      agent: {
        ensure: async () => { did.push('ensure'); return 'agent'; },
        running: async () => { did.push('running'); fs.mkdirSync(mac.container, { recursive: true }); return null; },
        restart: async () => { did.push('restart'); },
        release: async () => { did.push(`release, ${fs.readdirSync(path.join(mac.container, 'accounts')).length} left`); },
      },
    });
    return { m, did };
  }
  /** Plays the supervisor, once. It looks when something changes in `accounts/`, not in the folder of one account: takes
   *  the folder of a removed account out of the Finder, then erases the account, which may take a while. */
  function supervisor(takeOut: () => void) {
    const accounts = path.join(mac.container, 'accounts'), doomed = path.join(accounts, '.erased-1');
    fs.utimesSync(accounts, 0, 0);
    return new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (fs.statSync(accounts).mtimeMs === 0 || fs.existsSync(file())) return;
        clearInterval(timer);
        try { takeOut(); } catch (e) { reject(e); }
        fs.renameSync(path.dirname(file()), doomed);
        setTimeout(() => { fs.rmSync(doomed, { recursive: true }); resolve(); }, 250);
      }, 5);
    });
  }

  it('records the account, then has the supervisor run', async () => {
    const { m, did } = manager({ ...alice, label: ' Pro/Client ' });
    expect((await m.install()).mode).toBe('agent');
    // The container is made by macOS, for one of our programs.
    expect(did).toEqual(['running', 'ensure']);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ label: 'Pro Client', url: alice.url });
    expect(fs.readdirSync(path.join(mac.container, 'accounts'))).toEqual([alice.id]);
    expect(fs.statSync(path.dirname(file())).mode & 0o777).toBe(0o700);
  });

  it('writes the record again only when it changed', async () => {
    await manager().m.install();
    const before = fs.statSync(file()).ino;
    await manager().m.install();
    expect(fs.statSync(file()).ino).toBe(before);
    await manager({ ...alice, label: 'Perso' }).m.install();
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).label).toBe('Perso');
  });

  it('a removed account: only its record goes, the supervisor erases the rest', async () => {
    const { m, did } = manager();
    await m.install();
    did.length = 0;
    const erased = supervisor(() => expect(did).toEqual([]));
    await m.uninstall();
    await erased;
    expect(did).toEqual(['release, 0 left']);
    expect(fs.readdirSync(path.join(mac.container, 'accounts'))).toEqual([]);
    await m.uninstall(); // nothing recorded: nothing to do
  });

  it('a removed account: says where macOS left what was not sent', async () => {
    const drives = path.join(dir, 'CloudStorage');
    const account = { ...alice, mountPoint: path.join(drives, 'TwakeDrive-Élise'.normalize('NFC')) };
    fs.mkdirSync(path.join(drives, 'TwakeDrive-Élise (24-12-2026 10:00)'), { recursive: true }); // from an earlier removal
    const removed = async (left?: string) => {
      const { m } = manager(account);
      await m.install();
      void supervisor(() => { if (left) fs.mkdirSync(path.join(drives, left)); });
      return m.uninstall();
    };
    const left = 'TwakeDrive-Élise (25-12-2026 23:52)'.normalize('NFD');
    expect(await removed(left)).toBe(path.join(drives, left));
    expect(await removed('TwakeDrive-Élisa (25-12-2026 23:53)')).toBeUndefined();
    expect(await removed()).toBeUndefined();
  });

  it('« Relancer le service »: the one that answers, else the supervisor', async () => {
    const answers = manager(alice, { pid: 7 }), silent = manager();
    await answers.m.restart();
    expect(answers.did).toEqual(['kill 7']);
    await silent.m.restart();
    expect(silent.did).toEqual(['restart']);
    expect(await answers.m.state()).toBe('running (pid 7)');
    expect(await silent.m.state()).toBe('inactive');
  });

  function runtime() {
    const cfg = { ...alice, color: '#000', mountPoint: '/predicted', offlineMode: 'on_demand', legacy: true, deviceName: 'd' } as AccountConfig;
    const placed: string[] = [];
    const rt = new AccountRuntime(cfg, {
      userData: dir, home: dir, syncBin: '/nowhere/twake-vfs-macos', managed: true, mac: { installation: mac, agent: fake().agent }, test: false,
      log: () => {}, changed: () => {}, event: () => {}, placed: (r, mountPoint) => { placed.push(mountPoint); r.update({ ...cfg, mountPoint }); },
    });
    return { rt, placed };
  }

  it('a new account: its service is starting, not stopped, until it has read the list of the files', async () => {
    vi.useFakeTimers();
    try {
      const { rt } = runtime();
      await rt.ensureService();
      expect(statusView(rt.hub.status, rt.hub.connected).kind).toBe('starting');
      // It never answers: said in the end.
      vi.advanceTimersByTime(10 * 60_000);
      expect(statusView(rt.hub.status, rt.hub.connected).kind).toBe('stopped');
      // It answered, then stopped while still starting.
      rt.client.emit('event', { type: 'status', status: buildScenario('starting', 0).status });
      rt.client.emit('connection', false);
      expect(statusView(rt.hub.status, rt.hub.connected).kind).toBe('stopped');
      await rt.stop();
    } finally { vi.useRealTimers(); }
  });

  it('an account whose service has already answered: said stopped after a few seconds, with what to do', async () => {
    vi.useFakeTimers();
    try {
      const { rt } = runtime();
      fs.mkdirSync(path.dirname(rt.paths.socket), { recursive: true });
      fs.writeFileSync(rt.paths.socket, '');
      await rt.ensureService();
      expect(statusView(rt.hub.status, rt.hub.connected).kind).toBe('starting');
      vi.advanceTimersByTime(20_000);
      expect(statusView(rt.hub.status, rt.hub.connected).banner?.action?.id).toBe('restart-service');
      await rt.stop();
    } finally { vi.useRealTimers(); }
  });

  it('the runtime of an account uses the places of macOS, and keeps the folder macOS gives', async () => {
    const { rt, placed } = runtime();
    expect(rt.service).toBeInstanceOf(MacServiceManager);
    expect(rt.paths).toMatchObject(macPaths(mac.container, alice.id));
    expect(rt.client.transport.describe()).toContain(macPaths(mac.container, alice.id).socket);

    const told = (path: string | null) => rt.client.emit('event', { type: 'status', status: { ...buildScenario('up_to_date', 0).status, folder: { path, enabled: false, error: null } } });
    told(null);
    told('/given');
    told('/given');
    expect(placed).toEqual(['/given']);
    await rt.stop();
  });
});

describe('menu bar', () => {
  const menu = macMenu({ preferences: () => {}, own: [{ label: 'Navigation' }] });

  it('the menus of the window that has the focus take their place among those of the app', () => {
    expect(menu.map(m => m.label)).toEqual(['Twake Desktop NG', 'Édition', 'Navigation', 'Fenêtre']);
  });

  it('copies and pastes in the text fields: macOS does it only through the menu', () => {
    const edit = menu[1].submenu as { role?: string }[];
    expect(edit.map(i => i.role)).toEqual(expect.arrayContaining(['cut', 'copy', 'paste', 'selectAll', 'undo', 'redo']));
  });

  it('every item is in French: without a label of ours, macOS shows the English one', () => {
    for (const { submenu } of macMenu({ preferences: () => {} })) {
      for (const i of submenu as { type?: string; label?: string }[]) if (i.type !== 'separator') expect(i.label).toBeTruthy();
    }
  });
});

describe('icon in the Dock', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const makeWindow = () => {
    let closed = () => {};
    return { once: (_event: 'closed', then: () => void) => { closed = then; }, close: () => closed() };
  };
  const makeDock = () => {
    const seen: string[] = [];
    return { seen, icon: new DockIcon({ show: () => seen.push('show'), hide: () => seen.push('hide') }) };
  };

  it('stays as long as a window is open', () => {
    const { seen, icon } = makeDock(), a = makeWindow(), b = makeWindow();
    icon.follow(a);
    icon.follow(b);
    a.close();
    vi.runAllTimers();
    expect(seen).toEqual(['show']);
    b.close();
    vi.runAllTimers();
    expect(seen).toEqual(['show', 'hide']);
    icon.follow(makeWindow());
    expect(seen).toEqual(['show', 'hide', 'show']);
  });

  it('does not blink when a window replaces another one', () => {
    const { seen, icon } = makeDock(), wizard = makeWindow();
    icon.follow(wizard);
    wizard.close();
    icon.follow(makeWindow());
    vi.runAllTimers();
    expect(seen).toEqual(['show']);
  });

  it('started with the session, without any window: no icon', () => {
    const { seen, icon } = makeDock();
    icon.settle();
    expect(seen).toEqual(['hide']);
    icon.follow(makeWindow());
    icon.settle();
    expect(seen).toEqual(['hide', 'show']);
  });
});
