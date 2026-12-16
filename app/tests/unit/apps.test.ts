// Twake applications in windows (lot 8): hosts and navigation rules, Mango subset, offline answers of the Drive window.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DocsIndex, ResponseCache, scrubAppToken } from '../../src/apps/cache';
import { DriveOffline, isWrite, mountFiles, resourceOf, ROOT_ID, statusOfFsError, validName, WRITE_REFUSED } from '../../src/apps/drive-offline';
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
    const many = json((await drive.respond(req('POST', '/files/_all_docs?include_docs=true', JSON.stringify({ keys: ['f1', 'nope', 'd1'] })))).body);
    expect(many.data.map((d: { id: string }) => d.id)).toEqual(['f1', 'd1']);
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
  const json = (b: Buffer | string) => JSON.parse(String(b));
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
        content: async it => fs.readFileSync(it.local_path!),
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
        content: async () => Buffer.alloc(0),
      },
      files: mountFiles(() => mnt), notice: () => {}, log: () => {},
    });
    const r = await d2.respond(patch('f1', { name: 'Notes.txt' }));
    expect(r.status).toBe(200);
    expect(json(r.body).data).toMatchObject({ id: 'f1', attributes: { name: 'Notes.txt', dir_id: 'd1', path: '/Documents/Notes.txt' } });
    expect(asked).toContainEqual({ id: 'f1', settle: true });
    expect(fs.existsSync(path.join(mnt, 'Documents', 'Notes.txt'))).toBe(true);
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
