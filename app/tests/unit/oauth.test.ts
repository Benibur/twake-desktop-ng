import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deviceName } from '../../src/shared/present';
import { authorizeUrl, checkAddress, exchangeCode, makePkce, normalizeAddress, parseCallback, REDIRECT_URI, registerClient, revokeClient } from '../../src/main/oauth';
import { AccountStore } from '../../src/main/account';
import type { Runner } from '../../src/main/account';
import { accountEnvFile, findSyncBinary, ServiceManager, systemdQuote, templateUnitFile } from '../../src/main/service';
import type { ServiceAccount } from '../../src/main/service';
import { drawIcon, iconPng } from '../../src/main/icons';
import { autostartEntry } from '../../src/main/system';

describe('addresses', () => {
  it('normalizes user input to a Twake space URL', () => {
    expect(normalizeAddress('ben.twake.app')).toBe('https://ben.twake.app');
    expect(normalizeAddress(' https://ben.twake.app/drive/#/folder ')).toBe('https://ben.twake.app');
    expect(normalizeAddress('ben')).toBe('https://ben.twake.app');
    expect(normalizeAddress('https://ben-drive.twake.app/')).toBe('https://ben.twake.app');
    expect(normalizeAddress('http://cozy.localhost:8080')).toBe('http://cozy.localhost:8080');
    expect(normalizeAddress('http://evil.example')).toBeNull();
    expect(normalizeAddress('')).toBeNull();
  });
  it('checks the space with /public/prelogin', async () => {
    const f = (async (u: string) => (u.endsWith('/public/prelogin') && u.startsWith('https://claire.')
      ? new Response(JSON.stringify({ name: 'Claire' }), { status: 200 }) : new Response('not found', { status: 404 }))) as unknown as typeof fetch;
    expect(await checkAddress('claire.example.org', f)).toEqual({ ok: true, url: 'https://claire.example.org', name: 'Claire' });
    expect((await checkAddress('nobody.example.org', f)).error).toMatch(/^Aucun espace Twake/);
  });
});

describe('OAuth flow', () => {
  it('names the device « Twake Desktop NG (<machine>) » (3.1)', () => {
    expect(deviceName('ben-laptop')).toBe('Twake Desktop NG (ben-laptop)');
    expect(deviceName('DESKTOP-7Q2K')).toBe('Twake Desktop NG (DESKTOP-7Q2K)');
    expect(deviceName('Bens-MacBook-Pro.local')).toBe('Twake Desktop NG (Bens-MacBook-Pro)');
    expect(deviceName('')).toBe('Twake Desktop NG');
  });
  it('builds the authorize URL with PKCE S256', () => {
    const p = makePkce();
    expect(crypto.createHash('sha256').update(p.verifier).digest('base64url')).toBe(p.challenge);
    const u = new URL(authorizeUrl('https://ben.twake.app', 'cid', 'st', p.challenge));
    expect(u.pathname).toBe('/auth/authorize');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: 'cid', response_type: 'code', state: 'st', redirect_uri: REDIRECT_URI, code_challenge_method: 'S256' });
    // Full scope (ADR 025): session codes for the automatic sign-in of the applications.
    expect(u.searchParams.get('scope')).toBe('*');
  });
  it('parses the callback and checks the state', () => {
    expect(parseCallback('https://ben.twake.app/', 'st')).toBeNull();
    expect(parseCallback(`${REDIRECT_URI}?state=st&code=abc`, 'st')).toEqual({ code: 'abc' });
    expect(parseCallback(`${REDIRECT_URI}?state=other&code=abc`, 'st')).toHaveProperty('error');
    expect(parseCallback(`${REDIRECT_URI}?state=st&error=access_denied`, 'st')).toEqual({ error: 'Autorisation refusée.' });
  });
  it('registers a desktop client, exchanges the code, revokes', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/auth/register')) return new Response(JSON.stringify({ client_id: 'c1', client_secret: 's1', registration_access_token: 'r1', client_name: 'x' }), { status: 201 });
      if (url.endsWith('/auth/access_token')) return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', scope: 'io.cozy.files' }), { status: 200 });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const c = await registerClient('https://ben.twake.app', 'Twake Desktop NG (pc)', '0.1.0', f);
    const body = JSON.parse(String(calls[0].init!.body));
    expect(body).toMatchObject({ client_kind: 'desktop', redirect_uris: [REDIRECT_URI], software_id: 'github.com/Benibur/twake-desktop-ng', client_name: 'Twake Desktop NG (pc)' });
    const t = await exchangeCode('https://ben.twake.app', c, 'code1', 'ver1', f);
    expect(t.access_token).toBe('a');
    expect(new URLSearchParams(String(calls[1].init!.body)).get('code_verifier')).toBe('ver1');
    await revokeClient('https://ben.twake.app', 'c1', 'r1', f);
    expect(calls[2]).toMatchObject({ url: 'https://ben.twake.app/auth/register/c1' });
    expect((calls[2].init!.headers as Record<string, string>).Authorization).toBe('Bearer r1');
  });
});

describe('account store (through twake-sync account …)', () => {
  // Fake twake-sync: keeps the JSON in memory, answers like the real CLI (exit 3 = no account).
  const fakeBinary = () => {
    let stored: string | null = null;
    const calls: string[][] = [];
    const run: Runner = async (args, stdin) => {
      calls.push(args);
      const store = 'secret-service';
      if (args[1] === 'save') { stored = stdin ?? null; return { code: 0, stdout: JSON.stringify({ saved: true, store }), stderr: '' }; }
      if (args[1] === 'delete') { const d = stored !== null; stored = null; return { code: 0, stdout: JSON.stringify({ deleted: d, store }), stderr: '' }; }
      if (!stored) return { code: 3, stdout: JSON.stringify({ account: null, store }), stderr: '' };
      const a = JSON.parse(stored);
      return { code: 0, stdout: args[2] === '--secrets' ? stored : JSON.stringify({ instance: a.instance, client_id: a.client_id, can_refresh: !!a.refresh_token, store }), stderr: '' };
    };
    return { run, calls };
  };
  it('saves the documented schema, loads it back, clears it', async () => {
    const f = fakeBinary();
    const st = new AccountStore(f.run);
    expect(await st.load()).toBeNull();
    await st.save({ instance: 'https://ui.example', client_id: 'c', client_secret: 's', registration_access_token: 'r', access_token: 'a', refresh_token: 'rt', scope: 'io.cozy.files' });
    expect(f.calls[1]).toEqual(['account', 'save']);
    expect(st.backend()).toBe('secret-service');
    const a = await st.load();
    expect(a).toMatchObject({ version: 1, instance: 'https://ui.example', access_token: 'a', refresh_token: 'rt' });
    expect(typeof a?.updated_at).toBe('number');
    const pub = await st.describe();
    expect(JSON.stringify(pub)).not.toContain('"a"');
    expect(pub?.can_refresh).toBe(true);
    await st.clear();
    expect(await st.load()).toBeNull();
  });
  it('names the space of the account, except on Windows: twake-vfs.exe holds a single account and refuses the option', async () => {
    const calls: string[][] = [];
    const run: Runner = async args => { calls.push(args); return { code: 0, stdout: '{}', stderr: '' }; };
    for (const os of ['linux', 'darwin', 'win32'] as const) await new AccountStore(run, 'https://ui.example', os).clear();
    const named = ['--instance', 'https://ui.example', 'account', 'delete'];
    expect(calls).toEqual([named, named, ['account', 'delete']]);
  });
  it('reports a missing secret store', async () => {
    const st = new AccountStore(async () => ({ code: 1, stdout: '', stderr: 'Error: secret service: no secret service found' }));
    await expect(st.save({ instance: 'x', client_id: 'c', client_secret: 's', registration_access_token: 'r', access_token: 'a' })).rejects.toThrow(/coffre de secrets/i);
    await expect(st.load()).rejects.toThrow(/no secret service/);
  });
});

/** An account of the tests (ADR 034): its own data, cache, run directory and unit. */
function acct(dir: string, id = 'ben.twake.app'): ServiceAccount {
  return { id, url: `https://${id}`, dataDir: path.join(dir, 'data', id), cacheDir: path.join(dir, 'cache', id), runDir: path.join(dir, 'run', id),
    serviceLog: path.join(dir, 'logs', `${id}.log`), unit: `twake-sync@${id}.service`, envFile: path.join(dir, 'cfg', 'accounts', `${id}.env`) };
}
const spawnLine = (a: ServiceAccount, mp: string) => `--instance ${a.url} --data-dir ${a.dataDir} --cache-dir ${a.cacheDir} mount ${mp}`;

describe('service lifecycle', () => {
  it('writes a template unit reading the account environment file, with quoted paths', () => {
    const u = templateUnitFile('/opt/t d/twake-sync', ['--verbose']);
    expect(u).toContain('EnvironmentFile=%E/twake-desktop-ng/accounts/%i.env');
    expect(u).toContain('ExecStart="/opt/t d/twake-sync" "--verbose" --instance ${TWAKE_INSTANCE} --data-dir ${TWAKE_DATA_DIR} --cache-dir ${TWAKE_CACHE_DIR} mount ${TWAKE_MOUNT}');
    expect(u).toContain('ExecStopPost=-fusermount3 -u -z ${TWAKE_MOUNT}');
    expect(u).toContain('WantedBy=default.target');
    expect(systemdQuote('50% "a"')).toBe('"50%% \\"a\\""');
    const e = accountEnvFile(acct('/h'), '/home/b/Twake Drive "Pro"');
    expect(e).toContain('TWAKE_MOUNT="/home/b/Twake Drive \\"Pro\\""');
    expect(e).toContain('TWAKE_INSTANCE="https://ben.twake.app"');
    expect(e).toContain('TWAKE_DATA_DIR="/h/data/ben.twake.app"');
  });
  it('systemd: env file per account, own template without package, legacy unit migrated, template removed with the last account', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-sd-'));
    const calls: string[] = [];
    let legacyEnabled = true;
    const run = async (_cmd: string, args: string[]) => {
      calls.push(args.join(' '));
      if (args[1] === 'is-enabled') return { code: 0, out: legacyEnabled ? 'enabled' : 'disabled' };
      if (args[1] === 'is-active') return { code: 0, out: 'inactive' };
      if (args[1] === 'disable' && args[3] === 'twake-sync.service') legacyEnabled = false;
      return { code: 0, out: '' };
    };
    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(dir, 'cfg');
    try {
      const a = acct(dir), b = acct(dir, 'pro.example.org');
      const legacy = path.join(dir, 'cfg', 'systemd', 'user', 'twake-sync.service');
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.writeFileSync(legacy, '# Installed by Twake Desktop NG\n[Service]\n');
      const ma = new ServiceManager({ bin: '/usr/bin/twake-sync', userData: dir, account: a, mode: 'systemd', home: dir, systemUnitDirs: [path.join(dir, 'lib')], run });
      const mb = new ServiceManager({ bin: '/usr/bin/twake-sync', userData: dir, account: b, mode: 'systemd', home: dir, systemUnitDirs: [path.join(dir, 'lib')], run });
      await ma.install(path.join(dir, 'Twake Drive'));
      expect(calls).toContain('--user disable --now twake-sync.service');
      expect(fs.existsSync(legacy)).toBe(false);
      expect(fs.readFileSync(ma.templatePath, 'utf8')).toContain('%i.env');
      expect(calls).toContain('--user enable twake-sync@ben.twake.app.service');
      expect(calls).toContain('--user restart twake-sync@ben.twake.app.service');
      await mb.install(path.join(dir, 'Twake Pro'));
      expect(fs.readFileSync(b.envFile, 'utf8')).toContain('TWAKE_MOUNT="' + path.join(dir, 'Twake Pro') + '"');
      // Unchanged files: start, not restart.
      calls.length = 0;
      await ma.install(path.join(dir, 'Twake Drive'));
      expect(calls).toContain('--user start twake-sync@ben.twake.app.service');
      expect(calls.filter(c => c.includes('disable --now twake-sync.service'))).toEqual([]);
      await ma.uninstall();
      expect(fs.existsSync(a.envFile)).toBe(false);
      expect(fs.existsSync(ma.templatePath)).toBe(true);
      await mb.uninstall();
      expect(fs.existsSync(mb.templatePath)).toBe(false);
      // A packaged template (deb/rpm): only the environment file is written.
      fs.mkdirSync(path.join(dir, 'lib'));
      fs.writeFileSync(path.join(dir, 'lib', 'twake-sync@.service'), '[Service]\n');
      expect(ma.packagedUnit()).toBe(path.join(dir, 'lib', 'twake-sync@.service'));
      await ma.install(path.join(dir, 'Twake Drive'));
      expect(fs.existsSync(ma.templatePath)).toBe(false);
      expect(fs.existsSync(a.envFile)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev;
      fs.rmSync(dir, { recursive: true });
    }
  });
  it('finds the binary (explicit, then ~/.local/bin)', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-home-'));
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    const b = path.join(home, '.local', 'bin', 'twake-sync');
    fs.writeFileSync(b, '#!/bin/sh\n', { mode: 0o755 });
    expect(findSyncBinary(undefined, undefined, home)).toBe(b);
    expect(findSyncBinary('/nonexistent/twake-sync', undefined, home)).toBe(b);
    fs.rmSync(home, { recursive: true });
  });
  it('spawn mode: starts, restarts and stops a detached service', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-svc-'));
    const bin = path.join(dir, 'twake-sync');
    // Stand-in service: records its arguments, then waits for SIGTERM.
    fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${dir}/args"\ntrap 'exit 0' TERM\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 });
    const a = acct(dir);
    const m = new ServiceManager({ bin, userData: path.join(dir, 'ud'), account: a, mode: 'spawn', home: dir });
    // Wait for each service to run its first line before stopping it (a service killed earlier leaves no trace).
    const lines = () => { try { return fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const started = async (n: number) => {
      for (let t = Date.now(); lines().length < n;) {
        if (Date.now() - t > 10_000) throw new Error(`service #${n} never started: args=${JSON.stringify(lines())}`);
        await new Promise(r => setTimeout(r, 20));
      }
    };
    await m.install(path.join(dir, 'Twake Drive'));
    await started(1);
    expect(fs.existsSync(path.join(dir, 'Twake Drive'))).toBe(true);
    expect(await m.state()).toMatch(/^running/);
    const pid1 = Number(fs.readFileSync(m.pidFile, 'utf8'));
    await m.restart(path.join(dir, 'Twake Drive'));
    await started(2);
    const pid2 = Number(fs.readFileSync(m.pidFile, 'utf8'));
    expect(pid2).not.toBe(pid1);
    expect(() => process.kill(pid1, 0)).toThrow();
    await m.uninstall();
    expect(await m.state()).toBe('inactive');
    expect(lines()).toEqual([spawnLine(a, `${dir}/Twake Drive`), spawnLine(a, `${dir}/Twake Drive`)]);
    fs.rmSync(dir, { recursive: true });
  }, 20_000);
});

describe('service lifecycle: spawn mode keeps a running service (A.2)', () => {
  // Each fake service appends its arguments once its shell runs. A service stopped before that line ran leaves no
  // trace (cause of the former flakiness on GitHub runners: the third service was SIGTERMed by uninstall() before
  // /bin/sh had executed its first line). So every step waits for the service it started to report in.
  it('relaunching the app keeps the service; another mount point or an updated binary restarts it', { timeout: 20_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-keep-'));
    const bin = path.join(dir, 'twake-sync');
    const argsFile = path.join(dir, 'args');
    const script = `#!/bin/sh\necho "$@" >> "${argsFile}"\ntrap 'exit 0' TERM\nwhile :; do sleep 0.1; done\n`;
    fs.writeFileSync(bin, script, { mode: 0o755 });
    const a = acct(dir);
    const opts = { bin, userData: path.join(dir, 'ud'), account: a, mode: 'spawn' as const, home: dir };
    const readArgs = () => { try { return fs.readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const diag = () => {
      const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return String(e); } };
      return `args=${JSON.stringify(readArgs())} pid=${read(path.join(a.runDir, 'twake-sync.pid'))} `
        + `spawn=${read(path.join(a.runDir, 'twake-sync.spawn.json'))} log=${read(a.serviceLog)}`;
    };
    /** Waits until `n` services have started (state, not a fixed delay); diagnostics on timeout. */
    const started = async (n: number) => {
      for (let t = Date.now(); readArgs().length < n;) {
        if (Date.now() - t > 10_000) throw new Error(`service #${n} never started: ${diag()}`);
        await new Promise(r => setTimeout(r, 20));
      }
    };
    const pidOf = (m: ServiceManager) => Number(fs.readFileSync(m.pidFile, 'utf8'));
    const mp = path.join(dir, 'Twake Drive');
    const m1 = new ServiceManager(opts);
    await m1.install(mp);
    await started(1);
    const pid1 = pidOf(m1);
    // A new app process (new manager) on the same mount point: same service.
    const m2 = new ServiceManager(opts);
    await m2.install(mp);
    expect(pidOf(m2)).toBe(pid1);
    expect(() => process.kill(pid1, 0)).not.toThrow();
    // Another mount point: restarted (stopSpawned() returns once the old process is gone and reaped).
    const mp2 = path.join(dir, 'Autre');
    await new ServiceManager(opts).install(mp2);
    await started(2);
    const pid2 = pidOf(m2);
    expect(pid2).not.toBe(pid1);
    expect(() => process.kill(pid1, 0)).toThrow();
    // Binary replaced (package update: new file, different size): restarted.
    fs.rmSync(bin);
    fs.writeFileSync(bin, script + '# v2\n', { mode: 0o755 });
    await new ServiceManager(opts).install(mp2);
    await started(3);
    const pid3 = pidOf(m2);
    expect(pid3).not.toBe(pid2);
    // Pid file naming an unrelated live process (pid reuse): not kept, a service is started.
    fs.writeFileSync(m2.pidFile, String(process.pid));
    const info = JSON.parse(fs.readFileSync(m2.spawnInfoFile, 'utf8'));
    fs.writeFileSync(m2.spawnInfoFile, JSON.stringify({ ...info, pid: process.pid }));
    // (told by /proc: without it, these files are trusted)
    expect((m2 as unknown as { spawnedMatches(p: number, m: string): boolean }).spawnedMatches(process.pid, mp2)).toBe(process.platform !== 'linux');
    fs.writeFileSync(m2.pidFile, String(pid3));
    fs.writeFileSync(m2.spawnInfoFile, JSON.stringify(info));
    await new ServiceManager(opts).uninstall();
    expect(() => process.kill(pid3, 0)).toThrow();
    expect(readArgs(), diag()).toEqual([spawnLine(a, mp), spawnLine(a, mp2), spawnLine(a, mp2)]);
    fs.rmSync(dir, { recursive: true });
  });
});

describe('icons', () => {
  it('draws PNG tray icons', () => {
    const png = iconPng(22, 'conflict');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(22);
  });
  it('draws the Twake mark (transparent corners, white shapes) and the state badge', () => {
    const px = (b: Buffer, x: number, y: number) => [...b.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)];
    const plain = drawIcon(64), badge = drawIcon(64, 'conflict');
    expect(px(plain, 0, 0)[3]).toBe(0);
    expect(px(plain, 32, 12)).toEqual([255, 255, 255, 255]); // top white shape
    expect(px(plain, 6, 32)[3]).toBe(255); // gradient square
    const [r, g, b] = px(badge, 50, 50); // red badge (#FF3347) at the bottom right
    expect(r).toBeGreaterThan(220); expect(g).toBeLessThan(90); expect(b).toBeLessThan(110);
  });
});

describe('autostart', () => {
  it('quotes the command of the desktop entry', () => {
    expect(autostartEntry(['/opt/Twake Desktop NG/twake-desktop-ng'])).toContain('Exec="/opt/Twake Desktop NG/twake-desktop-ng" --hidden\n');
    expect(autostartEntry(['/home/u/Apps/twake.AppImage'])).toContain('Exec=/home/u/Apps/twake.AppImage --hidden\n');
  });
});
