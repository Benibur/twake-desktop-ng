// « Modifications refusées » (P26): French reasons, and the ops.retry / ops.revert contract over a real socket.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeActivity, describeDriveRefused, describeRefused, droppedText, refusalReason, statusView } from '../../src/shared/present';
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

describe('shared drives: refusals (P48), unreachable (P49), dropped changes (P51)', () => {
  const base = { state: 'up_to_date' as const, pending_ops: 0, conflicts: 0, offline: false, paused: false, cache_bytes: 0, cache_files: 0, cache_limit_bytes: 0 };
  it('a drive unreachable while the rest is synchronized: warning (orange), the drive named', () => {
    const v = statusView({ ...base, state: 'warning', warning_kind: 'drive_unavailable',
      drives_unavailable: [{ sharing_id: 's', name: 'Drive Équipe', status: 502, since: 0, error: '' }] }, true);
    expect(v).toMatchObject({ kind: 'warning', title: 'Drive partagé injoignable', sub: 'Le reste est à jour' });
    expect(v.banner).toMatchObject({ tone: 'warn' });
    expect(v.banner?.text).toMatch(/« Drive Équipe »/);
    // Changes still waiting elsewhere: the service says syncing / error, not warning.
    expect(statusView({ ...base, state: 'syncing', pending_ops: 2 }, true).kind).toBe('sync');
  });
  it('a drive that Twake refuses (404, 403) is not said to be down', () => {
    const drive = (name: string, status: number) => ({ sharing_id: name, name, status, since: 0, error: '' });
    const view = (...drives_unavailable: ReturnType<typeof drive>[]) => {
      const v = statusView({ ...base, state: 'warning', warning_kind: 'drive_unavailable', drives_unavailable }, true);
      return [v.title, v.banner?.text.split(' pour le moment')[0]];
    };
    expect(view(drive('A', 404))).toEqual(['Drive partagé inaccessible', 'Twake refuse l\'accès à « A »']);
    expect(view(drive('A', 404), drive('B', 403))).toEqual(['Drives partagés inaccessibles', 'Twake refuse l\'accès à « A », « B »']);
    expect(view(drive('A', 502), drive('B', 404))).toEqual(['Drives partagés injoignables', '« A » ne répond pas, Twake refuse l\'accès à « B »']);
    expect(view(drive('A', 502), drive('B', 503))).toEqual(['Drives partagés injoignables', '« A », « B » ne répondent pas']);
    expect(view()).toEqual(['Drive partagé injoignable', 'Un drive partagé ne répond pas']);
    const row = (status?: number) => describeActivity({ id: 1, at: 0, kind: 'drive_unavailable', data: { drive: 'A', status } }).meta;
    expect(row(404)).toMatch(/^Accès refusé par Twake/);
    expect(row(502)).toMatch(/^Drive partagé injoignable/);
  });
  it('changes refused by a drive: orange header leading to the list, grouped by drive', () => {
    const d = { sharing_id: 's', name: 'Drive Équipe', read_only: true, ops: 3, items: ['/Drives partagés/Drive Équipe/a.txt', '/Drives partagés/Drive Équipe/B'], next_retry: 1000 + 300 };
    const v = statusView({ ...base, refused_ops: 3, drives_refused: [d] }, true);
    expect(v).toMatchObject({ kind: 'warning', banner: { tone: 'warn', action: { id: 'refused' } } });
    expect(v.title).toBe('3 modifications refusées par un drive partagé');
    const g = describeDriveRefused(d, 1000);
    expect(g).toMatchObject({ sharingId: 's', items: ['a.txt', 'B'], more: 0, title: '3 modifications refusées par « Drive Équipe » (lecture seule)' });
    expect(g.next).toMatch(/^nouvel essai dans 5/);
    // Failed for good (red) comes first.
    expect(statusView({ ...base, refused_ops: 3, failed_ops: 1 }, true).kind).toBe('error');
  });
  it('activity: removed drive with folders and renames made here (P51), read-only drive', () => {
    const e = { id: 1, at: 0, kind: 'drive_changes_dropped', data: { drive: 'Projet', folders: ['/Drives partagés/Projet/Nouveau'],
      renames: [{ path: '/Drives partagés/Projet/b.txt', from: 'a.txt' }], recovered: 1 } };
    const r = describeActivity(e);
    expect(r.name).toBe('Projet');
    expect(r.meta).toMatch(/^Drive retiré : 1 dossier créé \(Nouveau\) et 1 renommage \(a\.txt → b\.txt\) faits ici non envoyés · les fichiers modifiés sont dans « Récupérés »/);
    expect(droppedText({ ...e, data: { drive: 'P', folders: [], renames: [] } })).toMatch(/^Drive retiré : modifications/);
    expect(describeActivity({ id: 2, at: 0, kind: 'drive_read_only', data: { drive: 'Projet', held: 2 } }).meta).toMatch(/^Passé en lecture seule · 2 modifications conservées ici/);
    expect(describeActivity({ id: 3, at: 0, kind: 'drive_unavailable', data: { drive: 'Projet' } }).icon).toBe('error');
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
    expect(all.map(o => o.state)).toEqual(['failed', 'failed', 'failed', 'refused', 'refused']);
    expect((await client.call('status')).failed_ops).toBe(3);
  });
  it('lists the refusals of a shared drive (P48): send now, cancel', async () => {
    expect((await client.call('status')).refused_ops).toBe(2);
    const by = await client.call('drives.refused');
    expect(by).toEqual([expect.objectContaining({ sharing_id: 'sh-equipe', name: 'Drive Équipe', ops: 2, read_only: true })]);
    expect((await client.call('ops.list')).some(o => o.state === 'refused')).toBe(false);
    expect(await client.call('drives.refused.cancel', { sharing_id: 'sh-equipe' })).toEqual({ cancelled: 2, recovered: 1 });
    expect(await client.call('drives.refused')).toEqual([]);
    await expect(client.call('drives.refused.send', {} as never)).rejects.toMatchObject({ code: -32602 });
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
