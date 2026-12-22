// Windows integration of the app, testable on Linux: service endpoint (pipe name read from the service's data dir),
// service manager (Run key, start, restart of a service the app did not start), updater kind, office item resolver.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServiceClient } from '../../src/service/client';
import { defaultSocketPath } from '../../src/service/contract';
import { resolveEndpoint, SocketTransport } from '../../src/service/transport';
import { MockService, serveMock } from '../../src/service/mock/server';
import { RUN_KEY, RUN_VALUE, runCommand, WindowsServiceManager } from '../../src/main/service-windows';
import type { Exec } from '../../src/main/service-windows';
import { packageKind } from '../../src/main/updater';
import { mountItem, setSyncService } from '../../src/office/mount';
import { filesToOpen } from '../../src/main/system';
import { createRequire } from 'node:module';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-win-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); setSyncService(null); });

describe('service endpoint', () => {
  it('Windows: the pipe name is read from the service data dir, Linux: the socket', () => {
    expect(defaultSocketPath('C:\\Users\\u', 'win32', 'C:\\Users\\u\\AppData\\Local')).toBe('pipefile:C:\\Users\\u\\AppData\\Local\\TwakeDesktop\\twake-sync.pipe');
    expect(defaultSocketPath('C:\\Users\\u', 'win32', '')).toBe('pipefile:C:\\Users\\u\\AppData\\Local\\TwakeDesktop\\twake-sync.pipe');
    expect(defaultSocketPath('/home/u', 'linux')).toBe('/home/u/.local/share/twake-desktop/twake-sync.sock');
  });

  it('pipefile: is re-read at each connection, missing file = service not started', async () => {
    const file = path.join(dir, 'twake-sync.pipe');
    expect(() => resolveEndpoint(`pipefile:${file}`)).toThrow(/service not started/);
    expect(resolveEndpoint('/run/x.sock')).toBe('/run/x.sock');
    // A real connection through the file (the "pipe" is a Unix socket here: net.connect handles both).
    const sock = path.join(dir, 'svc.sock');
    const mock = new MockService({ scenario: 'up_to_date' });
    const srv = await serveMock(sock, mock);
    fs.writeFileSync(file, `${sock}\n`);
    const client = new ServiceClient(new SocketTransport(`pipefile:${file}`), { reconnectMs: 50 });
    try {
      expect((await client.call('status')).state).toBe('up_to_date');
    } finally { client.stop(); mock.dispose(); await srv.close(); }
  });
});

describe('Windows service manager', () => {
  const bin = 'C:\\Users\\u\\AppData\\Local\\Programs\\twake-desktop-ng\\resources\\bin\\twake-vfs.exe';
  const mp = 'C:\\Users\\u\\Twake Drive';

  function fake(running: { pid: number; exe: string; root: string } | null) {
    const calls: string[][] = [];
    const killed: number[] = [];
    const launched: string[][] = [];
    const alive = new Set<number>(running ? [running.pid] : []);
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'tasklist.exe') {
        const running = args[1].startsWith('IMAGENAME') ? alive.size > 0 : alive.has(Number(args[1].split(' ').pop()));
        return { code: 0, out: running ? '"twake-vfs.exe","4242","Console","1","20 000 Ko"' : 'INFO: No tasks' };
      }
      return { code: 0, out: '' };
    };
    let state = running;
    const clock = { t: 1_000_000 };
    const m = new WindowsServiceManager({
      bin, userData: dir, exec, systemRoot: 'C:\\Windows', superviseMs: 0, now: () => clock.t,
      probe: async () => state,
      launch: (b, a) => { launched.push([b, ...a]); alive.add(4242); return 4242; },
      isAlive: pid => alive.has(pid),
      kill: pid => { killed.push(pid); alive.delete(pid); if (state?.pid === pid) state = null; },
    });
    return {
      m, calls, killed, launched, clock, setRunning: (r: typeof running) => { state = r; },
      die: () => { alive.clear(); state = null; },
    };
  }

  it('Run key: conhost --headless, quoted paths', () => {
    expect(runCommand(bin, ['--root', mp, 'run'], 'C:\\Windows')).toBe(
      `"C:\\Windows\\System32\\conhost.exe" --headless "${bin}" --root "${mp}" run`);
  });

  it('install writes the Run key and starts the service when none runs', async () => {
    const f = fake(null);
    const r = await f.m.install(path.join(dir, 'Twake Drive'));
    expect(r.mode).toBe('windows');
    const reg = f.calls.find(c => c[0] === 'reg.exe')!;
    expect(reg.slice(0, 6)).toEqual(['reg.exe', 'add', RUN_KEY, '/v', RUN_VALUE, '/t']);
    expect(reg[8]).toContain('--headless');
    expect(reg[8]).toContain(' run');
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]).toEqual([bin, '--root', path.join(dir, 'Twake Drive'), '--log-file', path.join(dir, 'logs', 'twake-vfs.log'), 'run']);
    expect(fs.readFileSync(f.m.pidFile, 'utf8')).toBe('4242');
  });

  it('install keeps a service already running with the same exe and folder (started by the Run key)', async () => {
    const root = path.join(dir, 'Twake Drive');
    const f = fake({ pid: 77, exe: bin.toUpperCase(), root });
    await f.m.install(root);
    expect(f.launched).toHaveLength(0);
    expect(f.killed).toHaveLength(0);
  });

  it('restart stops the service it did not start (pid from its API), then starts it', async () => {
    const root = path.join(dir, 'Twake Drive');
    const f = fake({ pid: 77, exe: bin, root });
    await f.m.restart(root);
    expect(f.killed).toEqual([77]);
    expect(f.launched).toHaveLength(1);
    // A second restart: the service does not answer yet, the pid file is used (checked with tasklist).
    f.setRunning(null);
    await f.m.restart(root);
    expect(f.killed).toEqual([77, 4242]);
  });

  it('supervision: a service that died is started again, with a growing delay while it keeps dying', async () => {
    const root = path.join(dir, 'Twake Drive');
    const f = fake(null);
    expect(await f.m.check()).toBe('idle'); // nothing installed yet
    await f.m.install(root);
    expect(f.launched).toHaveLength(1);
    // Started, not answering yet (initial sync): left alone.
    expect(await f.m.check()).toBe('running');
    f.setRunning({ pid: 4242, exe: bin, root });
    expect(await f.m.check()).toBe('ok');
    // It dies (as on 2026-12-22: stopped about 1 s after the app started it): started again at once.
    f.die();
    expect(await f.m.check()).toBe('restarted');
    expect(f.launched).toHaveLength(2);
    expect(f.launched[1]).toEqual(f.launched[0]);
    // Dies again at once: next start after 2 s, then after 4 s.
    f.die();
    expect(await f.m.check()).toBe('waiting');
    f.clock.t += 2000;
    expect(await f.m.check()).toBe('restarted');
    f.die();
    f.clock.t += 2000;
    expect(await f.m.check()).toBe('waiting');
    f.clock.t += 2000;
    expect(await f.m.check()).toBe('restarted');
    expect(f.launched).toHaveLength(4);
    // Answers again: counter reset (a later death restarts at once).
    f.setRunning({ pid: 4242, exe: bin, root });
    expect(await f.m.check()).toBe('ok');
    f.die();
    expect(await f.m.check()).toBe('restarted');
    // Sign-out: no supervision any more.
    await f.m.uninstall();
    f.die();
    expect(await f.m.check()).toBe('idle');
    expect(f.launched).toHaveLength(5);
  });

  it('supervision: another instance of the session (Run key) still starting is not doubled', async () => {
    const root = path.join(dir, 'Twake Drive');
    const f = fake({ pid: 77, exe: bin, root });
    await f.m.install(root);
    expect(f.launched).toHaveLength(0);
    f.setRunning(null); // pid 77 alive but not answering (initial sync)
    expect(await f.m.check()).toBe('running');
    expect(f.launched).toHaveLength(0);
  });

  it('a stale pid file of another program is never killed', async () => {
    const f = fake(null);
    fs.mkdirSync(path.dirname(f.m.pidFile), { recursive: true });
    fs.writeFileSync(f.m.pidFile, '999');
    await f.m.uninstall();
    expect(f.killed).toEqual([]);
    expect(f.calls.find(c => c[0] === 'reg.exe')).toEqual(['reg.exe', 'delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
    expect(fs.existsSync(f.m.pidFile)).toBe(false);
  });
});

describe('updater kind', () => {
  it('nsis when the installer wrote app-update.yml', () => {
    expect(packageKind({}, dir, 'win32')).toBeNull();
    fs.writeFileSync(path.join(dir, 'app-update.yml'), 'provider: generic\n');
    expect(packageKind({}, dir, 'win32')).toBe('nsis');
    expect(packageKind({ APPIMAGE: '/x' }, dir, 'linux')).toBe('AppImage');
  });
});

describe('Office documents opened with the app (file associations)', () => {
  it('reads the file from the Windows command line, first launch and second instance', () => {
    // Association command: twake-desktop-ng.exe "%1" (process.argv.slice(1) at first launch).
    expect(filesToOpen(['C:\\Users\\Ben\\Twake Drive\\Plan de lancement.docx'])).toEqual(['C:\\Users\\Ben\\Twake Drive\\Plan de lancement.docx']);
    // second-instance: Chromium switches may be added around the path.
    expect(filesToOpen(['--allow-file-access-from-files', '--original-process-start-time=13350000000000000', 'D:\\Budget 2027.XLSX']))
      .toEqual(['D:\\Budget 2027.XLSX']);
    expect(filesToOpen(['--hidden'])).toEqual([]);
    expect(filesToOpen(['C:\\notes.txt'])).toEqual([]);
    // Linux desktop entry (%U) and explicit flag.
    expect(filesToOpen(['file:///home/ben/Twake%20Drive/Deck.pptx', '--open-file=/tmp/a.docx'])).toEqual(['/home/ben/Twake Drive/Deck.pptx', '/tmp/a.docx']);
  });
  it('the NSIS installer associates docx, xlsx and pptx', () => {
    const cfgPath = path.join(__dirname, '..', '..', 'electron-builder.config.cjs');
    const vfs = path.join(dir, 'twake-vfs.exe');
    fs.writeFileSync(vfs, '');
    const saved = process.env.TDESK_TWAKE_VFS;
    process.env.TDESK_TWAKE_VFS = vfs;
    try {
      const req = createRequire(import.meta.url);
      delete req.cache[req.resolve(cfgPath)];
      const cfg = req(cfgPath);
      const assoc = cfg.win.fileAssociations as { ext: string; name: string; role: string }[];
      expect(assoc.map(a => a.ext)).toEqual(['docx', 'xlsx', 'pptx']);
      expect(assoc.every(a => /^TwakeDesktopNG\.\w+$/.test(a.name) && a.role === 'Editor')).toBe(true);
      const nsh = fs.readFileSync(path.join(__dirname, '..', '..', 'packaging', 'windows', 'installer.nsh'), 'utf8');
      for (const a of assoc) expect(nsh).toContain(`tdeskVerb ${a.ext}`);
      expect(cfg.nsis.include).toBe('packaging/windows/installer.nsh');
    } finally {
      if (saved === undefined) delete process.env.TDESK_TWAKE_VFS; else process.env.TDESK_TWAKE_VFS = saved;
    }
  });
});

describe('office: item of the Drive folder through the service', () => {
  it('asks the service (item.info) instead of reading extended attributes', async () => {
    const asked: unknown[] = [];
    setSyncService({ call: async (m, p) => { asked.push([m, p]); return { id: 'abc', rev: '2-x', state: 'cached', held_rev: null }; } });
    const p = path.join(dir, 'Twake Drive', 'a.docx');
    expect(await mountItem(p)).toEqual({ id: 'abc', rev: '2-x', state: 'cached', heldRev: null });
    expect(asked).toEqual([['item.info', { local_path: p }]]);
    setSyncService({ call: async () => { throw Object.assign(new Error('no such item'), { code: -32004 }); } });
    expect(await mountItem(path.join(dir, 'x.docx'))).toBeNull();
    // Service down: extended attributes (none here) -> null.
    setSyncService({ call: async () => { throw new Error('service down'); } });
    expect(await mountItem(path.join(dir, 'x.docx'))).toBeNull();
  });
});
