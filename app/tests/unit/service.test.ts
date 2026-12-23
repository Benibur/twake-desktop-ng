// Service client against the mock service, over a real Unix socket (same wire protocol as twake-sync).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServiceClient, RpcError } from '../../src/service/client';
import { SocketTransport } from '../../src/service/transport';
import { MockService, serveMock } from '../../src/service/mock/server';
import type { ServiceEvent } from '../../src/service/contract';

let dir: string, sock: string, mock: MockService, srv: { close: () => Promise<void> }, client: ServiceClient;

const waitFor = async (pred: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 20)); }
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-test-'));
  sock = path.join(dir, 'run', 'svc.sock');
  mock = new MockService({ scenario: 'conflict' });
  srv = await serveMock(sock, mock);
  client = new ServiceClient(new SocketTransport(sock), { reconnectMs: 50 });
});
afterEach(async () => {
  client.stop(); mock.dispose(); await srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('mock service + client', () => {
  it('creates the socket with mode 600', () => {
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
  });

  it('answers status with the twake-sync fields', async () => {
    const s = await client.call('status');
    expect(s.state).toBe('up_to_date');
    expect(s.conflicts).toBe(2);
    for (const k of ['pending_ops', 'offline', 'paused', 'cache_bytes', 'cache_files', 'cache_limit_bytes']) expect(s).toHaveProperty(k);
  });

  it('returns activity newest first, and after_id in order', async () => {
    const recent = await client.call('activity', { limit: 10 });
    expect(recent.length).toBe(3);
    expect(recent[0].id).toBeGreaterThan(recent[1].id);
    const after = await client.call('activity', { after_id: recent[2].id });
    expect(after.map(a => a.id)).toEqual([recent[1].id, recent[0].id]);
  });

  it('resolves a conflict and rejects unknown ids / methods with JSON-RPC codes', async () => {
    const list = await client.call('conflicts.list');
    expect(list.map(c => c.id)).toEqual([7, 8]);
    expect(await client.call('conflicts.resolve', { id: 7, choice: 'keep_both' })).toEqual({ resolved: 7 });
    expect((await client.call('conflicts.list')).map(c => c.id)).toEqual([8]);
    await expect(client.call('conflicts.resolve', { id: 7, choice: 'mine' })).rejects.toMatchObject({ code: -32004 });
    await expect(client.call('conflicts.resolve', { id: 8, choice: 'nope' as never })).rejects.toMatchObject({ code: -32602 });
    const err = await client.call('nope' as never).catch(e => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe(-32601);
  });

  it('pushes status and activity events on a subscribed connection', async () => {
    const events: ServiceEvent[] = [];
    client.on('event', e => events.push(e));
    client.start();
    await waitFor(() => client.connected && events.some(e => e.type === 'status'));
    await client.call('pause');
    await waitFor(() => events.some(e => e.type === 'status' && e.status.state === 'paused'));
    expect(events.some(e => e.type === 'activity' && e.entry.kind === 'pause')).toBe(true);
    await client.call('resume');
    await waitFor(() => events.some(e => e.type === 'activity' && e.entry.kind === 'resume'));
    const last = [...events].reverse().find(e => e.type === 'status');
    expect(last?.type === 'status' && last.status.paused).toBe(false);
  });

  it('reconnects after a service restart and replays missed activity (after_id)', async () => {
    const events: ServiceEvent[] = [];
    const conn: boolean[] = [];
    client.on('event', e => events.push(e));
    client.on('connection', c => conn.push(c));
    client.start();
    await waitFor(() => client.connected);
    await client.call('pin', { path: '/Photos' });
    await waitFor(() => events.some(e => e.type === 'activity' && e.entry.kind === 'pin'));
    await srv.close();
    await waitFor(() => !client.connected);
    mock.addActivity('online', {}); // happens while the UI is disconnected
    srv = await serveMock(sock, mock);
    await waitFor(() => client.connected);
    await waitFor(() => events.some(e => e.type === 'activity' && e.entry.kind === 'online'));
    expect(conn).toEqual([true, false, true]);
  });

  it('pins and lists the tree with partial states', async () => {
    let roots = await client.call('tree.list', { path: '/' });
    expect(roots.find(r => r.name === 'Projets')?.partially_pinned).toBe(true);
    expect(roots.find(r => r.name === 'Documents')?.pinned).toBe(true);
    const r = await client.call('pin', { path: '/Photos' });
    expect(r).toMatchObject({ path: '/Photos', pinned: true });
    roots = await client.call('tree.list', { path: '/' });
    expect(roots.find(n => n.name === 'Photos')?.offline_state).toBe('downloading');
    await expect(client.call('pin', { path: '/Nope' })).rejects.toMatchObject({ code: -32004 });
  });

  it('applies the cache limit with immediate eviction', async () => {
    const r = await client.call('settings.set', { cache_limit_bytes: 1024 ** 3 });
    expect(r.cache_limit_bytes).toBe(1024 ** 3);
    expect(r.evicted_bytes).toBeGreaterThan(0);
    expect((await client.call('settings.get')).cache_limit_bytes).toBe(1024 ** 3);
    await expect(client.call('settings.set', { cache_limit_bytes: -1 })).rejects.toMatchObject({ code: -32602 });
  });

  it('search.query merges names and contents, with highlighted snippets (ADR 028)', async () => {
    client.start();
    // Found by its text only (accents and case ignored), not available offline: the snippet highlights the words.
    const r = await client.call('search.query', { q: 'COMITE pilotage', type: 'file' });
    const plan = r.items.find(i => i.name === 'Plan de lancement.docx');
    expect(plan?.match).toBe('content');
    expect(plan?.snippet?.filter(p => p.hl).map(p => p.text)).toEqual(['comité', 'pilotage']);
    // Name and text: « both ».
    const both = await client.call('search.query', { q: 'rapport' });
    expect(both.items.find(i => i.name === 'Rapport annuel 2025.pdf')?.match).toBe('both');
    expect((await client.call('search.status')).available).toBe(true);
  });

    it('fails fast when the service is not running', async () => {
    const c = new ServiceClient(new SocketTransport(path.join(dir, 'absent.sock')));
    await expect(c.call('status')).rejects.toThrow();
  });
});
