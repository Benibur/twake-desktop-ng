// « Modifications refusées » (P26): French reasons, and the ops.retry / ops.revert contract over a real socket.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeActivity, describeRefused, refusalReason, statusView } from '../../src/shared/present';
import { ServiceClient } from '../../src/service/client';
import { SocketTransport } from '../../src/service/transport';
import { MockService, serveMock } from '../../src/service/mock/server';
import type { PendingOp } from '../../src/service/contract';

describe('refused changes: texts', () => {
  it('gives the reason in French from the service error', () => {
    expect(refusalReason('HTTP 403: {"errors":[]}')).toMatch(/^Accès en lecture seule/);
    expect(refusalReason('404: item or destination not found on the server', 'move')).toMatch(/dossier de destination/);
    expect(refusalReason('HTTP 404: gone', 'upload')).toBe('L\'élément n\'existe plus sur le serveur.');
    expect(refusalReason('HTTP 413: quota')).toMatch(/Espace Twake plein/);
    expect(refusalReason('HTTP 422: Invalid file name')).toMatch(/refuse ce nom/);
    expect(refusalReason('HTTP 500 (server unavailable, retried later): x')).toMatch(/erreur à chaque essai/);
    expect(refusalReason('server md5 differs after upload')).toMatch(/contenu reçu/);
    expect(refusalReason(null)).toBe('Refusée par le serveur.');
  });
  it('describes a refused op (what, where, whether it can be undone)', () => {
    const op: PendingOp = { id: 7, kind: 'mkdir', state: 'failed', attempts: 1, last_error: 'HTTP 403: x', item_path: '/Partagés/Compta/Nouveau', revertible: true };
    expect(describeRefused(op)).toMatchObject({ id: 7, name: 'Nouveau', where: '/Partagés/Compta', action: 'Création du dossier', kind: 'folder', revertible: true });
    expect(describeRefused({ ...op, revertible: undefined }).revertible).toBe(false);
    expect(describeRefused({ ...op, item_path: '/a.txt' }).where).toBe('Racine du Drive');
  });
  it('header banner leads to the list; reverted changes in the activity', () => {
    const v = statusView({ state: 'up_to_date', pending_ops: 0, conflicts: 0, offline: false, paused: false, cache_bytes: 0, cache_files: 0, cache_limit_bytes: 0, failed_ops: 2 }, true);
    expect(v.banner?.action).toEqual({ id: 'refused', label: 'Voir les modifications refusées' });
    expect(describeActivity({ id: 1, at: 0, kind: 'sync_reverted', data: { path: '/a.txt', recovered_path: '/Récupérés/a.txt' } }).meta).toMatch(/^Modification annulée.*Récupérés/);
  });
});

describe('refused changes: mock service contract', () => {
  let dir: string, mock: MockService, srv: { close: () => Promise<void> }, client: ServiceClient;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-refused-'));
    mock = new MockService({ scenario: 'refused' });
    srv = await serveMock(path.join(dir, 's.sock'), mock);
    client = new ServiceClient(new SocketTransport(path.join(dir, 's.sock')), { reconnectMs: 50 });
  });
  afterEach(async () => { client.stop(); mock.dispose(); await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('lists failed ops only with `all`, counts them in the status', async () => {
    expect(await client.call('ops.list')).toEqual([]);
    const all = await client.call('ops.list', { all: true });
    expect(all.map(o => o.state)).toEqual(['failed', 'failed', 'failed']);
    expect((await client.call('status')).failed_ops).toBe(3);
  });
  it('retries one, reverts one (local version to « Récupérés »), retries the rest', async () => {
    expect(await client.call('ops.retry', { id: 82 })).toEqual({ retried: 1 });
    expect(await client.call('ops.revert', { id: 81 })).toEqual({ reverted: 81, kind: 'upload', recovered_path: '/Récupérés/Budget révisé.xlsx' });
    expect((await client.call('status')).failed_ops).toBe(1);
    expect(await client.call('ops.retry')).toEqual({ retried: 1 });
    expect((await client.call('status')).failed_ops).toBe(0);
    await expect(client.call('ops.revert', { id: 81 })).rejects.toMatchObject({ code: -32004 });
  });
});
