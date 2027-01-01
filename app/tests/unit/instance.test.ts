// Single instance on Linux (src/main/instance.ts): the running instance receives the command line of later launches,
// a stale socket is replaced, only the owner removes the socket, simultaneous launches give exactly one instance.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimInstance, instanceSocketPath } from '../../src/main/instance';
import type { InstanceGuard } from '../../src/main/instance';

let dir = '';
let sock = '';
const guards: InstanceGuard[] = [];
const claim = async (argv: string[], onMessage: (argv: string[]) => void = () => {}) => {
  const g = await claimInstance(sock, argv, onMessage, { timeoutMs: 2000 });
  guards.push(g);
  return g;
};
const waitFor = async (pred: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 10));
  return pred();
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-instance-'));
  sock = path.join(dir, 'app.sock');
});
afterEach(() => {
  for (const g of guards.splice(0)) g.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('instanceSocketPath', () => {
  it('one socket per data folder, in the runtime directory when there is one', () => {
    const a = instanceSocketPath('/home/u/.config/Twake Desktop NG', dir);
    expect(path.dirname(a)).toBe(dir);
    expect(path.basename(a)).toMatch(/^twake-desktop-ng-[0-9a-f]{16}\.sock$/);
    expect(instanceSocketPath('/tmp/other-profile', dir)).not.toBe(a);
    expect(instanceSocketPath('/home/u/.config/Twake Desktop NG', dir)).toBe(a);
  });
  it('without a runtime directory: in the data folder', () => {
    expect(instanceSocketPath('/home/u/.config/Twake Desktop NG', null)).toBe('/home/u/.config/Twake Desktop NG/instance.sock');
    expect(instanceSocketPath('/home/u/.config/Twake Desktop NG', path.join(dir, 'missing'))).toBe('/home/u/.config/Twake Desktop NG/instance.sock');
  });
});

describe('claimInstance', () => {
  it('the first launch runs, a later one hands its command line over', async () => {
    const got: string[][] = [];
    const first = await claim(['app', '--hidden'], a => got.push(a));
    expect(first).toMatchObject({ role: 'primary', note: null });
    const second = await claim(['app', '--launcher']);
    expect(second.role).toBe('forwarded');
    expect(await waitFor(() => got.length === 1)).toBe(true);
    expect(got[0]).toEqual(['app', '--launcher']);
  });

  it('after the running instance releases, the next launch runs', async () => {
    const first = await claim(['app']);
    first.release();
    expect(fs.existsSync(sock)).toBe(false);
    expect((await claim(['app'])).role).toBe('primary');
  });

  it('a socket left by a crashed instance (nobody listens) is replaced', async () => {
    fs.writeFileSync(sock, ''); // not listening: connection refused
    const g = await claim(['app']);
    expect(g).toMatchObject({ role: 'primary', note: null });
    expect(fs.statSync(sock).isSocket()).toBe(true);
  });

  it('an instance only removes its own socket (the failure of Electron\'s lock)', async () => {
    const first = await claim(['app']);
    // Another instance's socket now sits at the path (e.g. after a stale replacement).
    fs.rmSync(sock);
    const other = net.createServer().listen(sock);
    await new Promise(r => other.once('listening', r));
    first.release();
    expect(fs.existsSync(sock)).toBe(true);
    await new Promise(r => other.close(r));
  });

  it('simultaneous launches: exactly one instance, the others hand over to it', async () => {
    const got: string[][] = [];
    const all = await Promise.all([0, 1, 2, 3, 4].map(i => claim(['app', `--n=${i}`], a => got.push(a))));
    expect(all.filter(g => g.role === 'primary')).toHaveLength(1);
    expect(all.filter(g => g.role === 'forwarded')).toHaveLength(4);
    expect(await waitFor(() => got.length === 4)).toBe(true);
  });

  it('a running instance that does not answer: the launch gives up instead of starting a second one', async () => {
    const conns: net.Socket[] = [];
    const mute = net.createServer(c => { conns.push(c); /* accepts, never answers */ }).listen(sock);
    await new Promise(r => mute.once('listening', r));
    const g = await claimInstance(sock, ['app'], () => {}, { timeoutMs: 200 });
    expect(g).toMatchObject({ role: 'forwarded', note: 'the running instance did not answer' });
    for (const c of conns) c.destroy();
    await new Promise(r => mute.close(r));
  });

  it('an invalid message is ignored, the instance keeps serving', async () => {
    const got: string[][] = [];
    await claim(['app'], a => got.push(a));
    await new Promise<void>(resolve => {
      const c = net.connect(sock, () => c.end('{"argv": 42}\n'));
      c.on('close', () => resolve());
      c.on('error', () => resolve());
    });
    expect((await claim(['app', '--open=panel'])).role).toBe('forwarded');
    expect(await waitFor(() => got.length === 1)).toBe(true);
    expect(got[0]).toEqual(['app', '--open=panel']);
  });

  it('a path too long for a Unix socket: runs without the guard, says why', async () => {
    const g = await claimInstance(path.join(dir, 'x'.repeat(120)), ['app'], () => {});
    expect(g.role).toBe('primary');
    expect(g.note).toMatch(/too long/);
  });
});
