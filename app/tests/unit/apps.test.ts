// Twake applications in windows (lot 8): hosts and navigation rules, Mango subset, offline answers of the Drive window.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DocsIndex, ResponseCache, scrubAppToken } from '../../src/apps/cache';
import { DriveOffline, isWrite, resourceOf, ROOT_ID, WRITE_REFUSED } from '../../src/apps/drive-offline';
import type { Notice, PlainRequest, ServiceItem } from '../../src/apps/drive-offline';
import { appUrl, classifyNavigation, fileRouteOf, isBlockedHost, slugOfHost, spaceHosts } from '../../src/apps/hosts';
import { matchSelector, runQuery, selectorDirId, UnsupportedQuery } from '../../src/apps/mango';

const S = spaceHosts('https://alice.twake.app');

describe('hosts', () => {
  it('maps hosts to applications of the space (flat sub-domains)', () => {
    expect(appUrl(S, 'drive')).toBe('https://alice-drive.twake.app/');
    expect(slugOfHost(S, 'alice-drive.twake.app')).toBe('drive');
    expect(slugOfHost(S, 'alice.twake.app')).toBe('');
    expect(slugOfHost(S, 'bob-drive.twake.app')).toBeNull();
    expect(slugOfHost(S, 'alice-drive.twake.app.evil.com')).toBeNull();
    expect(slugOfHost(S, 'x.alice-drive.twake.app')).toBeNull();
    expect(slugOfHost(spaceHosts('https://alice.cozy.example.net:8443'), 'alice-notes.cozy.example.net:8443')).toBe('notes');
  });
  it('classifies navigations: same window, other application window, browser', () => {
    expect(classifyNavigation(S, 'drive', 'https://alice-drive.twake.app/#/folder/x')).toEqual({ kind: 'same' });
    expect(classifyNavigation(S, 'drive', 'https://alice.twake.app/auth/login?redirect=x')).toEqual({ kind: 'same' });
    expect(classifyNavigation(S, 'drive', 'https://alice-settings.twake.app/#/profile')).toEqual({ kind: 'app', slug: 'settings' });
    expect(classifyNavigation(S, 'drive', 'https://linagora.com/')).toEqual({ kind: 'external' });
    expect(classifyNavigation(S, 'drive', 'http://alice-drive.twake.app/')).toEqual({ kind: 'external' });
    expect(classifyNavigation(S, 'drive', 'mailto:bob@example.org')).toEqual({ kind: 'external' });
  });
  it('recognises the office route of Drive and the blocked error reports', () => {
    expect(fileRouteOf('https://alice-drive.twake.app/#/onlyoffice/abc123?redirectLink=drive')).toEqual({ id: 'abc123', kind: 'onlyoffice' });
    expect(fileRouteOf('https://alice-drive.twake.app/#/onlyoffice/drv/abc123')).toEqual({ id: 'abc123', kind: 'onlyoffice' });
    expect(fileRouteOf('https://alice-drive.twake.app/#/onlyoffice/abc123/paywall')).toEqual({ id: 'abc123', kind: 'onlyoffice' });
    expect(fileRouteOf('https://alice-drive.twake.app/#/onlyoffice/create/dir/text')).toBeNull();
    expect(fileRouteOf('https://alice-drive.twake.app/#/folder/dir1/file/f1')).toEqual({ id: 'f1', kind: 'viewer' });
    expect(fileRouteOf('https://alice-drive.twake.app/#/folder/dir1')).toBeNull();
    expect(isBlockedHost('errors.cozycloud.cc')).toBe(true);
    expect(isBlockedHost('alice.twake.app')).toBe(false);
  });
});

describe('mango subset', () => {
  const docs = [
    { _id: 'a', type: 'directory', name: 'B', dir_id: 'r', path: '/B' },
    { _id: 'b', type: 'file', name: 'a.txt', dir_id: 'r', path: '/a.txt', trashed: false, cozyMetadata: { favorite: true }, referenced_by: [{ type: 'io.cozy.apps', id: 'io.cozy.apps/x' }] },
    { _id: 'c', type: 'file', name: 'C.pdf', dir_id: 'r', path: '/.cozy_trash/C.pdf', trashed: true },
    { _id: 'io.cozy.files.trash-dir', type: 'directory', name: '.cozy_trash', dir_id: 'r' },
  ];
  it('evaluates the selectors Drive sends', () => {
    const q = { selector: { dir_id: 'r', type: 'file', name: { $gt: null }, _id: { $nin: ['io.cozy.files.trash-dir'] } }, sort: [{ dir_id: 'asc' }, { type: 'asc' }, { name: 'asc' }] as Record<string, 'asc' | 'desc'>[], limit: 100 };
    expect(runQuery(docs, q).docs.map(d => d._id)).toEqual(['b', 'c']);
    expect(matchSelector(docs[1], { 'cozyMetadata.favorite': true, path: { $or: [{ $exists: false }, { $regex: '^(?!/.cozy_trash)' }] }, trashed: { $or: [{ $exists: false }, { $eq: false }] }, driveId: { $exists: false } })).toBe(true);
    expect(matchSelector(docs[2], { path: { $regex: '^(?!/.cozy_trash)' } })).toBe(false);
    expect(matchSelector(docs[1], { referenced_by: { $elemMatch: { type: 'io.cozy.apps', id: 'io.cozy.apps/x' } } })).toBe(true);
    expect(matchSelector(docs[0], { referenced_by: { $elemMatch: { type: 'io.cozy.apps' } } })).toBe(false);
    expect(selectorDirId(q.selector)).toBe('r');
    expect(selectorDirId({ dir_id: { $eq: 'x' } })).toBe('x');
  });
  it('sorts like CouchDB (case-insensitive first), pages, refuses unknown operators', () => {
    const r = runQuery(docs.filter(d => d.type === 'file'), { selector: {}, sort: [{ name: 'asc' }], limit: 1, skip: 1 });
    expect(r.total).toBe(2);
    expect(r.docs.map(d => d.name)).toEqual(['C.pdf']);
    expect(() => matchSelector(docs[0], { name: { $mod: [2, 0] } })).toThrow(UnsupportedQuery);
  });
});

describe('Drive offline answers', () => {
  let dir: string;
  let notices: Notice[];
  let drive: DriveOffline;
  let cache: ResponseCache;
  const items: ServiceItem[] = [
    { id: ROOT_ID, path: '/', name: '', type: 'directory', dir_id: null, rev: '1-r', mtime: 1797300000 },
    { id: 'd1', path: '/Documents', name: 'Documents', type: 'directory', dir_id: ROOT_ID, rev: '1-d', mtime: 1797300000 },
    { id: 'f1', path: '/Documents/Rapport.pdf', name: 'Rapport.pdf', type: 'file', dir_id: 'd1', rev: '2-f', size: 4, md5: 'x==', mime: 'application/pdf', mtime: 1797300100, available: true },
    { id: 'f2', path: '/Documents/Gros.mp4', name: 'Gros.mp4', type: 'file', dir_id: 'd1', rev: '1-g', size: 9e9, mime: 'video/mp4', mtime: 1797300200, available: false },
    { id: 'local.shared-drives-dir', path: '/Drives partagés', name: 'Drives partagés', type: 'directory', dir_id: ROOT_ID },
  ];
  const req = (method: string, p: string, body = '', host = 'alice.twake.app'): PlainRequest => ({ method, url: `https://${host}${p}`, headers: { origin: 'https://alice-drive.twake.app' }, body });
  const json = (b: Buffer | string) => JSON.parse(String(b));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-test-'));
    notices = [];
    cache = new ResponseCache(path.join(dir, 'c'));
    drive = new DriveOffline({
      space: S, driveOrigin: 'https://alice-drive.twake.app', cache, docs: new DocsIndex(path.join(dir, 'c', 'docs.json')),
      service: {
        children: async id => items.filter(i => i.dir_id === id),
        item: async q => items.find(i => (q.id && i.id === q.id) || (q.path && i.path === q.path)) ?? null,
        content: async () => Buffer.from('%PDF'),
      },
      notice: n => notices.push(n), log: () => {},
    });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists a folder from the service through /files/_find (Mango), without local-only folders', async () => {
    const body = JSON.stringify({ selector: { dir_id: ROOT_ID, type: 'directory', name: { $gt: null }, _id: { $nin: ['io.cozy.files.trash-dir'] } }, sort: [{ name: 'asc' }], limit: 100 });
    const r = await drive.respond(req('POST', '/files/_find', body));
    expect(r.status).toBe(200);
    expect(r.headers['access-control-allow-origin']).toBe('https://alice-drive.twake.app');
    const b = json(r.body);
    expect(b.data.map((d: { id: string }) => d.id)).toEqual(['d1']);
    expect(b.data[0].attributes).toMatchObject({ type: 'directory', name: 'Documents', dir_id: ROOT_ID, path: '/Documents' });
    const files = json((await drive.respond(req('POST', '/files/_find', JSON.stringify({ selector: { dir_id: 'd1', type: 'file' }, sort: [{ name: 'asc' }] })))).body);
    expect(files.data.map((d: { attributes: { name: string } }) => d.attributes.name)).toEqual(['Gros.mp4', 'Rapport.pdf']);
    expect(files.data[1].attributes).toMatchObject({ size: '4', md5sum: 'x==', mime: 'application/pdf', class: 'pdf', updated_at: new Date(1797300100e3).toISOString() });
  });

  it('keeps the attributes of the last online version (same revision) and updates the others', () => {
    const seen = { type: 'io.cozy.files' as const, id: 'f1', attributes: { name: 'Old.pdf', cozyMetadata: { uploadedBy: { slug: 'drive' } }, created_at: '2026-01-01T00:00:00Z' }, meta: { rev: '1-old' } };
    const r = resourceOf(items[2], seen);
    expect(r.attributes).toMatchObject({ name: 'Rapport.pdf', cozyMetadata: { uploadedBy: { slug: 'drive' } }, created_at: '2026-01-01T00:00:00Z', size: '4' });
    expect(r.meta?.rev).toBe('2-f');
  });

  it('serves folder documents, metadata by path and _all_docs', async () => {
    const d = json((await drive.respond(req('GET', '/files/d1'))).body);
    expect(d.data.relationships.contents.data.map((x: { id: string }) => x.id)).toEqual(['f1', 'f2']);
    expect(d.included).toHaveLength(2);
    const m = json((await drive.respond(req('GET', `/files/metadata?Path=${encodeURIComponent('/Documents/Rapport.pdf')}`))).body);
    expect(m.data.id).toBe('f1');
    const all = json((await drive.respond(req('GET', `/data/io.cozy.files/_all_docs?include_docs=true&keys=${encodeURIComponent('["f1","nope"]')}`))).body);
    expect(all.rows[0]).toMatchObject({ id: 'f1', doc: { _id: 'f1', _rev: '2-f', name: 'Rapport.pdf' } });
    expect(all.rows[1]).toMatchObject({ key: 'nope', error: 'not_found' });
  });

  it('downloads available contents and refuses the others with a notice', async () => {
    const link = json((await drive.respond(req('POST', '/files/downloads?Id=f1&Filename=Rapport.pdf'))).body);
    const r = await drive.respond(req('GET', link.links.related));
    expect(r.status).toBe(200);
    expect(String(r.body)).toBe('%PDF');
    expect(r.headers['content-type']).toBe('application/pdf');
    const no = await drive.respond(req('GET', '/files/download/f2'));
    expect(no.status).toBe(503);
    expect(notices).toEqual([{ kind: 'not-available', name: 'Gros.mp4' }]);
  });

  it('refuses writes (create, rename, move, delete, upload) with « disponible au retour du réseau »', async () => {
    for (const [m, p] of [['POST', '/files/d1?Type=directory&Name=X'], ['PATCH', '/files/f1'], ['DELETE', '/files/f1'], ['PUT', '/files/f1'], ['POST', '/files/trash/f1']]) {
      expect(isWrite(m, p.split('?')[0])).toBe(true);
      const r = await drive.respond(req(m, p, 'x'));
      expect(r.status).toBe(503);
      expect(json(r.body).errors[0].detail).toBe(WRITE_REFUSED);
    }
    expect(notices.every(n => n.kind === 'write-refused')).toBe(true);
    expect(isWrite('POST', '/files/_find')).toBe(false);
    expect(isWrite('POST', '/files/downloads')).toBe(false);
  });

  it('keeps copies online (shell without the app token, settings, _find) and replays them offline', async () => {
    const page = '<div data-cozy="{&#34;token&#34;:&#34;eyJSECRET&#34;,&#34;locale&#34;:&#34;fr&#34;}"></div>';
    drive.record(req('GET', '/', '', 'alice-drive.twake.app'), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }, Buffer.from(page));
    drive.record(req('GET', '/settings/instance'), { status: 200, headers: { 'content-type': 'application/vnd.api+json' } }, Buffer.from('{"data":{"id":"io.cozy.settings.instance"}}'));
    const shell = await drive.respond(req('GET', '/folder/x', '', 'alice-drive.twake.app'));
    expect(shell.status).toBe(200);
    expect(String(shell.body)).not.toContain('SECRET');
    expect(String(shell.body)).toContain('&#34;token&#34;:&#34;offline&#34;');
    expect(json((await drive.respond(req('GET', '/settings/instance'))).body).data.id).toBe('io.cozy.settings.instance');
    expect((await drive.respond(req('GET', '/settings/unknown'))).status).toBe(503);
    expect(drive.hasShell()).toBe(true);
    // No copy of downloads.
    drive.record(req('GET', '/files/downloads/abc/x.pdf'), { status: 200, headers: {} }, Buffer.from('x'));
    expect(cache.get('GET', 'https://alice.twake.app/files/downloads/abc/x.pdf')).toBeNull();
  });

  it('answers CORS preflights locally', async () => {
    const r = await drive.respond({ ...req('OPTIONS', '/files/_find'), headers: { origin: 'https://alice-drive.twake.app', 'access-control-request-headers': 'authorization,content-type' } });
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-headers']).toBe('authorization,content-type');
  });

  it('scrubs the application token from kept pages', () => {
    expect(scrubAppToken('{"token":"abc","x":1}')).toBe('{"token":"offline","x":1}');
  });
});
