// Twake applications in windows (lot 8): hosts and navigation rules, Mango subset, offline answers of the Drive window.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DocsIndex, ResponseCache, scrubAppToken } from '../../src/apps/cache';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { bufferSource, DriveOffline, fileSource, highlightOf, isWrite, mountFiles, parseRange, resourceOf, ROOT_ID, searchCursorOffset, statusOfFsError, validName,
  viewOfQuery, withFlags, WRITE_REFUSED } from '../../src/apps/drive-offline';
import type { Notice, PlainRequest, PlainResponse, ServiceItem, ServiceQuery, ServiceSearchHit, SharingResource } from '../../src/apps/drive-offline';
import { appFilesOf, contentTypeOf, isAppAsset, readTar } from '../../src/apps/prefetch';
import { appUrl, classifyNavigation, fileRouteOf, isBlockedHost, itemUrl, slugOfHost, spaceHosts } from '../../src/apps/hosts';
import { matchSelector, runQuery, selectorDirId, UnsupportedQuery } from '../../src/apps/mango';

const S = spaceHosts('https://alice.twake.app');
/** Body of a local answer (buffer, text or stream). */
const bodyOf = async (r: PlainResponse): Promise<Buffer> => {
  if (r.body instanceof Readable) { const parts: Buffer[] = []; for await (const c of r.body) parts.push(Buffer.from(c)); return Buffer.concat(parts); }
  return Buffer.from(r.body);
};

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
  it('gives the address of an item in Drive, and of its sharing', () => {
    for (const [item, route] of [
      [{ id: ROOT_ID, type: 'directory' }, `folder/${ROOT_ID}`],
      [{ id: 'd1', type: 'directory', dir: ROOT_ID, drive: '' }, 'folder/d1'],
      [{ id: 'f1', type: 'file', dir: 'd1' }, 'folder/d1/file/f1'],
      [{ id: 'r1', type: 'directory', drive: 's1' }, 'shareddrive/s1/r1'],
      [{ id: 'f1', type: 'file', dir: 'r1', drive: 's1' }, 'shareddrive/s1/r1/file/f1'],
      [{ id: 'f1', type: 'file', dir: '', drive: 's1' }, 'shareddrive/s1/file/f1'], // shared alone
      [{ id: 'a/b?c#d', type: 'directory' }, 'folder/a%2Fb%3Fc%23d'],
    ] as const) {
      expect(itemUrl(S, item)).toBe(`https://alice-drive.twake.app/#/${route}`);
      expect(itemUrl(S, item, true)).toBe(`https://alice-drive.twake.app/#/${route}/share`);
    }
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
    { id: 'p1', path: '/Photos/Photo été — 日本.png', name: 'Photo été — 日本.png', type: 'file', dir_id: 'd9', rev: '3-p', size: 10, mime: 'image/png',
      mtime: 1797300300, available: true, local_path: '/mnt/Twake/Photos/Photo été — 日本.png', favorite: true,
      referenced_by: [{ type: 'io.cozy.sharings', id: 's1' }] },
  ];
  // What files.query gives (already in the view's order, like twake-sync).
  const views: Record<ServiceQuery['view'], ServiceItem[]> = {
    recent: [items[5], items[3], items[2]],
    favorites: [items[5], { ...items[1], favorite: true }],
    referenced: [items[5], { ...items[1], referenced_by: [{ type: 'io.cozy.apps', id: 'io.cozy.apps/downloads' }] }],
  };
  const req = (method: string, p: string, body = '', host = 'alice.twake.app'): PlainRequest => ({ method, url: `https://${host}${p}`, headers: { origin: 'https://alice-drive.twake.app' }, body });
  const json = (b: PlainResponse['body']) => JSON.parse(String(b));
  let queries: ServiceQuery[];
  let thumbs: string[];
  // Sharings kept by the service (P6 b); null: the service cannot tell (never read, or no such method).
  const sh = (id: string, attrs: Record<string, unknown>): SharingResource => ({ type: 'io.cozy.sharings', id, meta: { rev: '1-' + id },
    links: { self: `/sharings/${id}` }, attributes: { description: `Partage ${id}`, active: true, rules: [{ doctype: 'io.cozy.files', values: [`dir-${id}`] }], ...attrs } });
  let kept: SharingResource[] | null;
  // What search.query gives (best first); null: no index (twake-vfs for now).
  let found: ServiceSearchHit[] | null;
  let searches: { q: string; limit: number }[];

  beforeEach(() => {
    searches = [];
    found = [
      { ...items[2], match: 'content', snippet: [{ text: '… le rapport annuel des ', hl: false }, { text: 'ventes', hl: true }, { text: ' 日本 et des ', hl: false }, { text: 'achats', hl: true }] },
      { ...items[1], match: 'name' },
      { ...items[4], match: 'name' },
      { ...items[5], match: 'name' },
    ];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-test-'));
    queries = []; thumbs = [];
    kept = [sh('0123456789abcdef01', { owner: true }), sh('0123456789abcdef02', { owner: false, members: [{ status: 'owner', public_name: 'Alice' }, { status: 'ready', read_only: true }] }),
      sh('0123456789abcdef03', { owner: false, drive: true })];
    notices = [];
    cache = new ResponseCache(path.join(dir, 'c'));
    drive = new DriveOffline({
      space: S, driveOrigin: 'https://alice-drive.twake.app', cache, docs: new DocsIndex(path.join(dir, 'c', 'docs.json')),
      service: {
        children: async id => items.filter(i => i.dir_id === id),
        item: async q => items.find(i => (q.id && i.id === q.id) || (q.path && i.path === q.path)) ?? null,
        content: async () => bufferSource(Buffer.from('%PDF-1.7 0123456789')),
        query: async q => { queries.push(q); return views[q.view].filter(i => !q.ref_type || i.referenced_by?.some(r => r.type === q.ref_type)).slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 50)); },
        sharings: async f => kept && kept.filter(x => f === 'all' || (x.attributes.drive && x.attributes.active)),
        sharing: async id => kept?.find(x => x.id === id) ?? null,
        search: async (q, limit) => { searches.push({ q, limit }); return found && found.slice(0, limit); },
      },
      thumbnail: async (p, width) => { thumbs.push(`${p}@${width}`); return Buffer.from('JPEG'); },
      notice: n => notices.push(n), log: () => {},
    });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('answers /files/search from the index of this device, in the platform\'s shape, page by page', async () => {
    expect(isWrite('POST', '/files/search')).toBe(false);
    const r = await drive.respond(req('POST', '/files/search?page%5Blimit%5D=2', JSON.stringify({ q: 'ventes' })));
    expect(r.status).toBe(200);
    const b = json(r.body);
    // Local-only folders are left out; a match in the text has its snippet, ranges in UTF-16 code units.
    expect(b.data.map((d: { id: string }) => d.id)).toEqual(['f1', 'd1']);
    expect(b.data[0].attributes).toMatchObject({ name: 'Rapport.pdf', path: '/Documents/Rapport.pdf', dir_id: 'd1', mime: 'application/pdf' });
    const h = b.data[0].meta.highlights[0];
    expect(h.field).toBe('content');
    expect(h.ranges.map(([a, n]: [number, number]) => h.text.slice(a, a + n))).toEqual(['ventes', 'achats']);
    expect(b.data[1].meta.highlights).toBeUndefined();
    expect(b.meta.count).toBe(2);
    expect(searches[0]).toEqual({ q: 'ventes', limit: 11 });
    // Next page through links.next (same q).
    const next = new URL(b.links.next, 'https://alice.twake.app');
    expect(next.pathname).toBe('/files/search');
    const b2 = json((await drive.respond(req('POST', next.pathname + next.search, JSON.stringify({ q: 'ventes' })))).body);
    expect(b2.data.map((d: { id: string }) => d.id)).toEqual(['p1']);
    expect(b2.links.next).toBeUndefined();
  });

  it('refuses a bad /files/search, and answers 503 without an index (Drive then searches its own way)', async () => {
    expect((await drive.respond(req('POST', '/files/search', JSON.stringify({ q: '' })))).status).toBe(400);
    expect((await drive.respond(req('POST', '/files/search', JSON.stringify({ q: 'x'.repeat(257) })))).status).toBe(400);
    expect((await drive.respond(req('POST', '/files/search?page%5Blimit%5D=0', JSON.stringify({ q: 'a' })))).status).toBe(400);
    expect((await drive.respond(req('POST', '/files/search?page%5Bcursor%5D=zz', JSON.stringify({ q: 'a' })))).status).toBe(400);
    expect(searchCursorOffset('zz')).toBeNull();
    found = null;
    expect((await drive.respond(req('POST', '/files/search', JSON.stringify({ q: 'ventes' })))).status).toBe(503);
  });

  it('sets the search flag in the Drive page served offline', async () => {
    const data = { token: 'offline', domain: 'alice.twake.app', flags: { 'drive.office.enabled': true }, app: { slug: 'drive' } };
    const attr = JSON.stringify(data).replace(/"/g, '&#34;').replace(/\+/g, '&#43;');
    const page = `<html><body><div role="application" data-cozy="${attr}"></div></body></html>`;
    cache.put('GET', 'https://alice-drive.twake.app/', '', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }, Buffer.from(page));
    const r = await drive.respond(req('GET', '/folder/d1', '', 'alice-drive.twake.app'));
    const html = String(await bodyOf(r));
    const m = /data-cozy="([^"]*)"/.exec(html)!;
    const d = JSON.parse(m[1].replace(/&#(\d+);/g, (_x, n) => String.fromCharCode(Number(n))));
    expect(d.flags).toEqual({ 'drive.office.enabled': true, 'cozy.search.stack.enabled': true });
    expect(d.domain).toBe('alice.twake.app');
    // Other pages, and a page without the attribute, are left as they are.
    expect(withFlags('<html></html>', { a: true })).toBe('<html></html>');
    expect(withFlags('<div data-cozy="{{.CozyData}}">', { a: true })).toBe('<div data-cozy="{{.CozyData}}">');
    expect(highlightOf([{ text: 'é', hl: false }, { text: '日本', hl: true }])).toEqual({ field: 'content', text: 'é日本', ranges: [[1, 2]] });
  });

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

  it('answers the sharings views from the sharings kept by the service (P6 b), else the kept answer', async () => {
    const online = { data: [sh('0123456789abcdef09', { owner: true })], meta: { count: 1 } };
    const url = 'https://alice.twake.app/sharings/doctype/io.cozy.files?shared_docs=false';
    cache.put('GET', url, '', { status: 200, headers: { 'content-type': 'application/vnd.api+json' } }, Buffer.from(JSON.stringify(online)));
    const all = json((await drive.respond(req('GET', '/sharings/doctype/io.cozy.files?shared_docs=false'))).body);
    expect(all.data.map((x: SharingResource) => x.id)).toEqual(kept!.map(x => x.id));
    expect(all.meta.count).toBe(3);
    expect(all.data[1].attributes.members[1].read_only).toBe(true);
    const drives = json((await drive.respond(req('GET', '/sharings/drives'))).body);
    expect(drives.data.map((x: SharingResource) => x.id)).toEqual(['0123456789abcdef03']);
    const one = await drive.respond(req('GET', '/sharings/0123456789abcdef02'));
    expect(json(one.body).data.attributes.description).toBe('Partage 0123456789abcdef02');
    expect((await drive.respond(req('GET', '/sharings/0123456789abcdef77'))).status).toBe(404);
    // The service cannot tell (older service, never read): the answer kept online.
    kept = null;
    const fallback = json((await drive.respond(req('GET', '/sharings/doctype/io.cozy.files?shared_docs=false'))).body);
    expect(fallback.data[0].id).toBe('0123456789abcdef09');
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
    const many = json((await drive.respond(req('POST', '/files/_all_docs?include_docs=true', JSON.stringify({ keys: ['f1', 'nope', 'd1'] })))).body);
    expect(many.data.map((d: { id: string }) => d.id)).toEqual(['f1', 'd1']);
  });

  it('downloads available contents and refuses the others with a notice', async () => {
    const link = json((await drive.respond(req('POST', '/files/downloads?Id=f1&Filename=Rapport.pdf'))).body);
    const r = await drive.respond(req('GET', link.links.related));
    expect(r.status).toBe(200);
    expect(String(await bodyOf(r))).toBe('%PDF-1.7 0123456789');
    expect(r.headers['accept-ranges']).toBe('bytes');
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

  it('answers the recent files, favourites and references views from the service (files.query + Mango)', async () => {
    // Drive's recent files query (selector and partial filter merged by cozy-client).
    const recent = { selector: { updated_at: { $gt: null }, type: 'file', trashed: false, dir_id: { $nin: ['io.cozy.files.trash-dir'] } },
      sort: [{ updated_at: 'desc' as const }], limit: 2, skip: 0 };
    expect(viewOfQuery(recent)).toEqual({ view: 'recent' });
    const r = json((await drive.respond(req('POST', '/files/_find', JSON.stringify(recent)))).body);
    expect(r.data.map((d: { id: string }) => d.id)).toEqual(['p1', 'f2']);
    expect(r.links.next).toBe('/files/_find');
    expect(queries.at(-1)).toEqual({ view: 'recent', limit: 3 });
    const page2 = json((await drive.respond(req('POST', '/files/_find', JSON.stringify({ ...recent, skip: 2 })))).body);
    expect(page2.data.map((d: { id: string }) => d.id)).toEqual(['f1']);
    expect(page2.links.next).toBeUndefined();
    // Favourites (Drive: sorted by name, path not in the trash, not in a shared drive).
    const fav = { selector: { name: { $gt: null }, 'cozyMetadata.favorite': true, path: { $or: [{ $exists: false }, { $regex: '^(?!\\x2F\\.cozy_trash(\\x2F|$))' }] },
      trashed: { $or: [{ $exists: false }, { $eq: false }] }, driveId: { $exists: false } }, sort: [{ name: 'desc' as const }] };
    expect(viewOfQuery(fav)).toEqual({ view: 'favorites' });
    const f = json((await drive.respond(req('POST', '/files/_find', JSON.stringify(fav)))).body);
    expect(f.data.map((d: { attributes: { name: string } }) => d.attributes.name)).toEqual(['Photo été — 日本.png', 'Documents']);
    expect(f.data[0].attributes.cozyMetadata).toEqual({ favorite: true });
    // References (the Downloads folder query of Drive), of one type.
    const dl = { selector: { type: 'directory', referenced_by: { $elemMatch: { type: 'io.cozy.apps', id: 'io.cozy.apps/downloads' } } } };
    expect(viewOfQuery(dl)).toEqual({ view: 'referenced', ref_type: 'io.cozy.apps' });
    const d = json((await drive.respond(req('POST', '/files/_find', JSON.stringify(dl)))).body);
    expect(d.data.map((x: { id: string }) => x.id)).toEqual(['d1']);
    // Not covered by a view: the answer kept online, else an empty list.
    expect(viewOfQuery({ selector: { name: { $gt: null }, 'cozyMetadata.createdByApp': 'nextcloud' } })).toBeNull();
    expect(viewOfQuery({ selector: { updated_at: { $gt: null }, type: 'directory' } })).toBeNull();
  });

  it('fills favourite and references from the service, fresher than the last online answer', () => {
    const seen = { type: 'io.cozy.files' as const, id: 'p1', attributes: { name: 'x', cozyMetadata: { favorite: true, createdAt: 'c' } }, meta: { rev: '3-p' },
      relationships: { referenced_by: { data: [{ type: 'io.cozy.sharings', id: 'old' }] } } };
    const r = resourceOf({ ...items[5], favorite: false, referenced_by: [] }, seen);
    expect(r.attributes.cozyMetadata).toEqual({ createdAt: 'c' });
    expect(r.attributes.referenced_by).toBeUndefined();
    expect(r.relationships?.referenced_by).toBeUndefined();
    const r2 = resourceOf(items[5]);
    expect(r2.attributes.referenced_by).toEqual([{ type: 'io.cozy.sharings', id: 's1' }]);
    expect((r2.relationships?.referenced_by as { data: unknown[] }).data).toHaveLength(1);
    // A service without these fields (older twake-vfs): the last online answer stays.
    const r3 = resourceOf({ ...items[5], favorite: undefined, referenced_by: undefined }, seen);
    expect(r3.attributes.cozyMetadata).toEqual({ favorite: true, createdAt: 'c' });
  });

  it('serves byte ranges of a content (206, suffix, 416, HEAD)', async () => {
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange('bytes=2-5', 10)).toEqual([2, 5]);
    expect(parseRange('bytes=8-', 10)).toEqual([8, 9]);
    expect(parseRange('bytes=-3', 10)).toEqual([7, 9]);
    expect(parseRange('bytes=5-100', 10)).toEqual([5, 9]);
    expect(parseRange('bytes=10-', 10)).toBe('invalid');
    expect(parseRange('bytes=0-1,4-5', 10)).toBeNull();
    const r = await drive.respond({ ...req('GET', '/files/download/f1'), headers: { range: 'bytes=9-12' } });
    expect(r.status).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 9-12/19');
    expect(r.headers['content-length']).toBe('4');
    expect(String(await bodyOf(r))).toBe('0123');
    const bad = await drive.respond({ ...req('GET', '/files/download/f1'), headers: { range: 'bytes=50-' } });
    expect(bad.status).toBe(416);
    expect(bad.headers['content-range']).toBe('bytes */19');
    const head = await drive.respond(req('HEAD', '/files/download/f1'));
    expect([head.status, head.headers['content-length'], String(head.body)]).toEqual([200, '19', '']);
  });

  it('thumbnails: kept server ones, else made from an image available on this device', async () => {
    const r = resourceOf(items[5]);
    expect(r.links?.tiny).toBe('/files/p1/thumbnails/local-3-p/tiny');
    expect(resourceOf(items[2]).links?.tiny).toBeUndefined(); // a PDF: no local thumbnail
    expect(resourceOf({ ...items[5], available: false }).links?.small).toBeUndefined();
    const t = await drive.respond(req('GET', r.links!.small));
    expect([t.status, t.headers['content-type'], String(t.body)]).toEqual([200, 'image/jpeg', 'JPEG']);
    expect(thumbs).toEqual(['/mnt/Twake/Photos/Photo été — 日本.png@640']);
    // A server thumbnail kept online is preferred.
    drive.record(req('GET', '/files/p1/thumbnails/abc/small'), { status: 200, headers: { 'content-type': 'image/jpeg' } }, Buffer.from('SERVER'));
    expect(String((await drive.respond(req('GET', '/files/p1/thumbnails/abc/small'))).body)).toBe('SERVER');
    expect((await drive.respond(req('GET', '/files/f1/thumbnails/x/small'))).status).toBe(404);
    // A server thumbnail link of the last online answer is kept only when its copy was kept (else Drive would show an
    // empty image instead of the icon of the type).
    const seenPdf = { type: 'io.cozy.files' as const, id: 'f1', attributes: {}, meta: { rev: '2-f' }, links: { tiny: '/files/f1/thumbnails/s3/tiny', small: '/files/f1/thumbnails/s3/small' } };
    expect(resourceOf(items[2], seenPdf, () => false).links?.tiny).toBeUndefined();
    expect(resourceOf(items[2], seenPdf, l => l.endsWith('tiny')).links).toMatchObject({ tiny: '/files/f1/thumbnails/s3/tiny' });
    expect(resourceOf(items[2], seenPdf, l => l.endsWith('tiny')).links?.small).toBeUndefined();
    drive.docs.ingest({ data: seenPdf });
    drive.record(req('GET', '/files/f1/thumbnails/s3/tiny'), { status: 200, headers: { 'content-type': 'image/jpeg' } }, Buffer.from('PDFTHUMB'));
    const listed = json((await drive.respond(req('GET', '/files/d1'))).body).included.find((x: { id: string }) => x.id === 'f1');
    expect(listed.links).toEqual({ self: '/files/f1', tiny: '/files/f1/thumbnails/s3/tiny' });
  });

  it('scrubs the application token from kept pages', () => {
    expect(scrubAppToken('{"token":"abc","x":1}')).toBe('{"token":"offline","x":1}');
  });
});

// Offline writes (lot 8, step 2): operations in the Twake Drive folder, read back from the service. The "mount" is a
// temporary directory and the fake service describes it (ids kept by inode, like twake-sync: `tmp-…` for new items).
describe('Drive offline writes (through the Twake Drive folder)', () => {
  let dir: string;
  let mnt: string;
  let notices: Notice[];
  let drive: DriveOffline;
  const ids = new Map<number, string>();
  let n = 0;
  const idOf = (p: string) => {
    const st = fs.statSync(p);
    if (path.resolve(p) === path.resolve(mnt)) return ROOT_ID;
    if (!ids.has(st.ino)) ids.set(st.ino, `tmp-${++n}`);
    return ids.get(st.ino)!;
  };
  const walk = (p: string): string[] => [p, ...(fs.statSync(p).isDirectory() ? fs.readdirSync(p).flatMap(c => walk(path.join(p, c))) : [])];
  const info = (p: string): ServiceItem => {
    const st = fs.statSync(p);
    const rel = '/' + path.relative(mnt, p).split(path.sep).filter(Boolean).join('/');
    const id = idOf(p);
    return { id, path: rel, local_path: p, name: rel === '/' ? '' : path.basename(p), type: st.isDirectory() ? 'directory' : 'file',
      size: st.isDirectory() ? 0 : st.size, dir_id: rel === '/' ? null : idOf(path.dirname(p)), rev: id.startsWith('tmp-') ? undefined : '1-x',
      mtime: Math.floor(st.mtimeMs / 1000), available: true };
  };
  const req = (method: string, p: string, body: string | Buffer = '', headers: Record<string, string> = {}): PlainRequest =>
    ({ method, url: `https://alice.twake.app${p}`, headers: { origin: 'https://alice-drive.twake.app', ...headers }, body: String(body), raw: Buffer.isBuffer(body) ? body : undefined });
  const json = (b: PlainResponse['body']) => JSON.parse(String(b));
  const patch = (id: string, attributes: Record<string, unknown>) => req('PATCH', `/files/${id}`, JSON.stringify({ data: { type: 'io.cozy.files', id, attributes } }));
  const find = async (dirId: string) => json((await drive.respond(req('POST', '/files/_find', JSON.stringify({ selector: { dir_id: dirId }, sort: [{ name: 'asc' }] })))).body)
    .data.map((d: { attributes: { name: string } }) => d.attributes.name);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-writes-'));
    mnt = path.join(dir, 'Twake');
    fs.mkdirSync(path.join(mnt, 'Documents'), { recursive: true });
    fs.mkdirSync(path.join(mnt, 'Partagé (lecture)'));
    fs.writeFileSync(path.join(mnt, 'Documents', 'Note.txt'), 'hello');
    ids.clear(); n = 0;
    ids.set(fs.statSync(path.join(mnt, 'Documents')).ino, 'd1');
    ids.set(fs.statSync(path.join(mnt, 'Documents', 'Note.txt')).ino, 'f1');
    ids.set(fs.statSync(path.join(mnt, 'Partagé (lecture)')).ino, 'ro');
    notices = [];
    const byId = (id: string) => walk(mnt).find(p => idOf(p) === id);
    const files = mountFiles(() => mnt);
    drive = new DriveOffline({
      space: S, driveOrigin: 'https://alice-drive.twake.app', cache: new ResponseCache(path.join(dir, 'c')), docs: new DocsIndex(path.join(dir, 'c', 'docs.json')),
      service: {
        children: async id => { const p = byId(id); return p ? fs.readdirSync(p).map(c => info(path.join(p, c))) : null; },
        item: async q => { const p = q.local_path ?? (q.id ? byId(q.id) : q.path ? path.join(mnt, q.path) : undefined); return p && fs.existsSync(p) ? info(p) : null; },
        content: async it => fileSource(it.local_path!),
      },
      // Read-only shared folder: the mount answers EACCES (twake-sync's check_writable).
      files: { ...files, mkdir: async p => { if (p.includes('Partagé (lecture)')) throw Object.assign(new Error('ro'), { code: 'EACCES' }); return files.mkdir(p); } },
      notice: x => notices.push(x), log: () => {},
    });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('creates a folder (temporary id from the service), visible in the next reads', async () => {
    const r = await drive.respond(req('POST', `/files/d1?Name=${encodeURIComponent('Nouveau dossier')}&Type=directory&MetadataID=`));
    expect(r.status).toBe(201);
    const b = json(r.body).data;
    expect(b.id).toMatch(/^tmp-/);
    expect(b.attributes).toMatchObject({ type: 'directory', name: 'Nouveau dossier', dir_id: 'd1', path: '/Documents/Nouveau dossier' });
    expect(fs.statSync(path.join(mnt, 'Documents', 'Nouveau dossier')).isDirectory()).toBe(true);
    expect(await find('d1')).toEqual(['Note.txt', 'Nouveau dossier']);
    expect(json((await drive.respond(req('GET', `/files/${b.id}`))).body).data.attributes.name).toBe('Nouveau dossier');
    expect(notices).toEqual([{ kind: 'written', action: 'mkdir', name: 'Nouveau dossier' }]);
    // Same name again: 409, like the platform (Drive shows its own message).
    expect((await drive.respond(req('POST', `/files/d1?Name=${encodeURIComponent('Nouveau dossier')}&Type=directory`))).status).toBe(409);
    expect((await drive.respond(req('POST', '/files/d1?Name=..&Type=directory'))).status).toBe(422);
    expect((await drive.respond(req('POST', '/files/d1?Name=a%2Fb&Type=directory'))).status).toBe(422);
  });

  it('uploads a file (body bytes), and a new version with PUT', async () => {
    const data = Buffer.from([0, 1, 2, 255, 10]);
    const r = await drive.respond(req('POST', '/files/d1?Name=photo.png&Type=file&Executable=false&Encrypted=false&MetadataID=&Size=5', data, { 'content-type': 'image/png' }));
    expect(r.status).toBe(201);
    const b = json(r.body).data;
    expect(b.attributes).toMatchObject({ type: 'file', name: 'photo.png', size: '5', mime: 'image/png', class: 'image', dir_id: 'd1', trashed: false });
    expect(b.attributes.md5sum).toBe(crypto.createHash('md5').update(data).digest('base64'));
    expect(fs.readFileSync(path.join(mnt, 'Documents', 'photo.png'))).toEqual(data);
    // Name taken: 409, then Drive's « replace » sends the content as a new version of the existing file.
    expect((await drive.respond(req('POST', '/files/d1?Name=Note.txt&Type=file', Buffer.from('x')))).status).toBe(409);
    expect(fs.readFileSync(path.join(mnt, 'Documents', 'Note.txt'), 'utf8')).toBe('hello');
    const u = await drive.respond(req('PUT', '/files/f1?Name=Note.txt&Type=file', Buffer.from('hello world')));
    expect(u.status).toBe(200);
    expect(json(u.body).data).toMatchObject({ id: 'f1', attributes: { size: '11' } });
    expect(fs.readFileSync(path.join(mnt, 'Documents', 'Note.txt'), 'utf8')).toBe('hello world');
    expect((await drive.respond(req('PUT', '/files/f1?Name=Note.txt&Type=file', Buffer.from('x'), { 'if-match': '9-old' }))).status).toBe(412);
  });

  it('answers a rename with what was done when the service records it later (twake-vfs: at its next scan)', async () => {
    const asked: unknown[] = [];
    const before = info(path.join(mnt, 'Documents', 'Note.txt'));
    const d2 = new DriveOffline({
      space: S, driveOrigin: 'https://alice-drive.twake.app', cache: new ResponseCache(path.join(dir, 'c2')), docs: new DocsIndex(path.join(dir, 'c2', 'docs.json')),
      service: {
        children: async () => [],
        // Still the old name and place: the rename on disk is not recorded yet.
        item: async q => { asked.push(q); return q.id === 'f1' ? before : q.id === ROOT_ID ? info(mnt) : null; },
        content: async () => bufferSource(Buffer.alloc(0)),
      },
      files: mountFiles(() => mnt), notice: () => {}, log: () => {},
    });
    const r = await d2.respond(patch('f1', { name: 'Notes.txt' }));
    expect(r.status).toBe(200);
    expect(json(r.body).data).toMatchObject({ id: 'f1', attributes: { name: 'Notes.txt', dir_id: 'd1', path: '/Documents/Notes.txt' } });
    expect(asked).toContainEqual({ id: 'f1', settle: true });
    expect(fs.existsSync(path.join(mnt, 'Documents', 'Notes.txt'))).toBe(true);
  });

  it('streams an upload to the Twake Drive folder (no buffer), removes a new file cut short', async () => {
    const chunk = Buffer.alloc(1 << 20, 7);
    const body = Readable.from((function* () { for (let i = 0; i < 8; i++) yield chunk; })());
    const r = await drive.respond({ ...req('POST', '/files/d1?Name=gros.bin&Type=file', '', { 'content-length': String(8 << 20) }), stream: body });
    expect(r.status).toBe(201);
    const want = crypto.createHash('md5'); for (let i = 0; i < 8; i++) want.update(chunk);
    expect(json(r.body).data.attributes).toMatchObject({ size: String(8 << 20), md5sum: want.digest('base64') });
    expect(fs.statSync(path.join(mnt, 'Documents', 'gros.bin')).size).toBe(8 << 20);
    // The page went away: fewer bytes than announced, nothing left behind.
    const cut = await drive.respond({ ...req('POST', '/files/d1?Name=coupé.bin&Type=file', '', { 'content-length': '100' }), stream: Readable.from([Buffer.from('abc')]) });
    expect(cut.status).toBe(503);
    expect(fs.existsSync(path.join(mnt, 'Documents', 'coupé.bin'))).toBe(false);
    // Very long and non-ASCII names, an empty file.
    const long = `${'é'.repeat(60)} — 日本語 ${'x'.repeat(40)}.txt`;
    const e = await drive.respond({ ...req('POST', `/files/d1?Name=${encodeURIComponent(long)}&Type=file`), stream: Readable.from([]) });
    expect([e.status, json(e.body).data.attributes.size, json(e.body).data.attributes.name]).toEqual([201, '0', long]);
  });

  it('renames and moves (same id), refuses to replace an item or to move a folder into itself', async () => {
    const r = await drive.respond(patch('f1', { name: 'Notes.txt' }));
    expect(r.status).toBe(200);
    expect(json(r.body).data).toMatchObject({ id: 'f1', attributes: { name: 'Notes.txt', dir_id: 'd1', path: '/Documents/Notes.txt' } });
    // Move (Drive sends only dir_id), into the root.
    const m = await drive.respond(patch('f1', { dir_id: ROOT_ID }));
    expect(json(m.body).data).toMatchObject({ id: 'f1', attributes: { name: 'Notes.txt', dir_id: ROOT_ID, path: '/Notes.txt' } });
    expect(await find(ROOT_ID)).toEqual(['Documents', 'Notes.txt', 'Partagé (lecture)']);
    expect(await find('d1')).toEqual([]);
    expect(notices.map(x => x.kind === 'written' && x.action)).toEqual(['rename', 'move']);
    fs.writeFileSync(path.join(mnt, 'Autre.txt'), 'x');
    expect((await drive.respond(patch('f1', { name: 'Autre.txt' }))).status).toBe(409);
    expect(fs.readFileSync(path.join(mnt, 'Autre.txt'), 'utf8')).toBe('x');
    expect((await drive.respond(patch('d1', { dir_id: 'd1' }))).status).toBe(422);
    // Unchanged attributes are ignored; any other change (favourite…) waits for the network.
    expect((await drive.respond(patch('d1', { name: 'Documents', dir_id: ROOT_ID, path: '/Documents' }))).status).toBe(200);
    // cozy-client's save() sends the whole document it holds (normalized: nested attributes, meta, links…).
    const held = json((await drive.respond(req('GET', '/files/f1'))).body).data;
    const whole = await drive.respond(patch('f1', { ...held.attributes, _id: 'f1', _type: 'io.cozy.files', id: 'f1', attributes: held.attributes, meta: held.meta,
      links: held.links, relationships: held.relationships, name: 'Renommé.txt' }));
    expect(whole.status).toBe(200);
    expect(json(whole.body).data.attributes.name).toBe('Renommé.txt');
    const fav = await drive.respond(patch('d1', { cozyMetadata: { favorite: true } }));
    expect(fav.status).toBe(503);
    expect(notices.at(-1)).toMatchObject({ kind: 'write-refused' });
  });

  it('trashes a file or a whole folder (one operation), answered like the platform', async () => {
    const r = await drive.respond(req('DELETE', '/files/d1'));
    expect(r.status).toBe(200);
    expect(json(r.body).data).toMatchObject({ id: 'd1', attributes: { trashed: true, dir_id: 'io.cozy.files.trash-dir', path: '/.cozy_trash/Documents', restore_path: '/' } });
    expect(fs.existsSync(path.join(mnt, 'Documents'))).toBe(false);
    expect(await find(ROOT_ID)).toEqual(['Partagé (lecture)']);
    expect((await drive.respond(req('DELETE', '/files/d1'))).status).toBe(404);
  });

  it('maps errors of the Twake Drive folder (read-only share → 403) and refuses what is not supported offline', async () => {
    const r = await drive.respond(req('POST', '/files/ro?Name=X&Type=directory'));
    expect(r.status).toBe(403);
    expect(notices.at(-1)).toMatchObject({ kind: 'write-failed', status: 403 });
    for (const [m, p] of [['POST', '/files/trash/f1'], ['DELETE', '/files/trash'], ['POST', '/files/f1/copy'], ['POST', '/sharings/'], ['PATCH', '/files/metadata?Path=/x'],
      ['POST', '/files/upload/metadata'], ['DELETE', `/files/${ROOT_ID}`], ['POST', '/files/d1?Name=x&Type=file&SourceURL=https%3A%2F%2Fexample.org']]) {
      const x = await drive.respond(req(m, p, '{}'));
      expect([m, p, x.status]).toEqual([m, p, 503]);
      expect(json(x.body).errors[0].detail).toBe(WRITE_REFUSED);
    }
    expect(statusOfFsError(Object.assign(new Error(), { code: 'ENOSPC' })).status).toBe(413);
    expect(validName('a.txt') && !validName('') && !validName('.') && !validName('a/b')).toBe(true);
  });

  it('never writes outside the Twake Drive folder', async () => {
    const files = mountFiles(() => mnt);
    await expect(files.mkdir(path.join(dir, 'outside'))).rejects.toMatchObject({ code: 'EACCES' });
    await expect(files.remove(mnt)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(files.write(path.join(mnt, '..', 'x'), Buffer.from('x'), true)).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('Drive prefetch (application package)', () => {
  /** A tar archive (ustar headers, plus one GNU long name). */
  const tar = (files: Record<string, string>) => {
    const blocks: Buffer[] = [];
    const header = (name: string, size: number, type = '0') => {
      const h = Buffer.alloc(512);
      h.write(name.slice(0, 99), 0); h.write('0000644\0', 100); h.write(size.toString(8).padStart(11, '0') + '\0', 124);
      h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
      h.fill(' ', 148, 156);
      let sum = 0; for (const b of h) sum += b;
      h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
      return h;
    };
    const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
    for (const [name, content] of Object.entries(files)) {
      const data = Buffer.from(content);
      if (name.length > 99) { const n = Buffer.from(name); blocks.push(header('././@LongLink', n.length, 'L'), pad(n)); }
      blocks.push(header(name, data.length), pad(data));
    }
    return Buffer.concat([...blocks, Buffer.alloc(1024)]);
  };

  it('reads the package and keeps only the files the page loads, within a bound', () => {
    const longName = `static/js/async/${'a'.repeat(120)}.js`;
    const pkg = zlib.gzipSync(tar({ 'index.html': '<html>{{.Token}}', 'static/js/main.1.js': 'main()', 'static/css/x.css': 'a{}', [longName]: 'chunk()',
      'static/js/main.1.js.LICENSE.txt': 'MIT', 'static/pdfium.wasm': 'W'.repeat(1000), 'services/x.js': 's', 'manifest.webapp': '{}', 'assets/icon.svg': '<svg/>' }));
    expect(readTar(zlib.gunzipSync(pkg)).map(e => e.path)).toContain(longName);
    const r = appFilesOf(pkg);
    expect(r.files.map(f => f.path).sort()).toEqual(['assets/icon.svg', 'static/css/x.css', longName, 'static/js/main.1.js', 'static/pdfium.wasm'].sort());
    // Bounded: scripts and styles first, a file that does not fit is skipped.
    const small = appFilesOf(pkg, 100);
    expect(small.files.map(f => f.path)).not.toContain('static/pdfium.wasm');
    expect(small.skipped).toBeGreaterThan(0);
    expect([isAppAsset('static/js/a.js.map'), isAppAsset('favicon.ico'), contentTypeOf('x.wasm'), contentTypeOf('a.woff2')]).toEqual([false, true, 'application/wasm', 'font/woff2']);
  });

  it('serves prefetched files without their query string, prunes an older version', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-prefetch-'));
    try {
      const cache = new ResponseCache(dir);
      const drive = new DriveOffline({ space: S, driveOrigin: 'https://alice-drive.twake.app', cache, docs: new DocsIndex(path.join(dir, 'docs.json')),
        service: { children: async () => null, item: async () => null, content: async () => bufferSource(Buffer.alloc(0)) }, notice: () => {}, log: () => {} });
      cache.put('GET', 'https://alice-drive.twake.app/static/css/main.abc.css', '', { status: 200, headers: { 'content-type': 'text/css' } }, Buffer.from('a{}'));
      cache.put('GET', 'https://alice-drive.twake.app/static/js/old.js', '', { status: 200, headers: { 'content-type': 'text/javascript' } }, Buffer.from('old'));
      const r = await drive.respond({ method: 'GET', url: 'https://alice-drive.twake.app/static/css/main.abc.css?2cc21b99', headers: {}, body: '' });
      expect([r.status, String(r.body)]).toEqual([200, 'a{}']);
      expect(cache.prune(u => u.endsWith('old.js'))).toBe(1);
      expect(cache.get('GET', 'https://alice-drive.twake.app/static/js/old.js')).toBeNull();
      expect(cache.usage().entries).toBe(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
