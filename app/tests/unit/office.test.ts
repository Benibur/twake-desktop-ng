// Office editor (lot 7): the pure parts — asset build detection and cache, D2 bis heuristic, journal, names, x2t rule.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyServerChange, settleAndClassify } from '../../src/office/heuristic';
import { Journal } from '../../src/office/journal';
import { drivePathOf, EditLock, keepFresh, parseGetfattr, setSyncService } from '../../src/office/mount';
import { ApiStore, MountStore } from '../../src/office/stores';
import { AssetCache, assetPath, parseApiJs, parseFontFiles } from '../../src/office/engines/onlyoffice/assets';
import { binContains, internalFormatOf } from '../../src/office/engines/onlyoffice/format';
import { authorOf, conflictName, md5b64, OO_SERVER_SLUG } from '../../src/office/platform';
import type { PlatformApi } from '../../src/office/platform';
import type { FileMeta } from '../../src/office/platform';
import { FONTS, FontPack, fontsDir, isFontAsset } from '../../src/office/fonts';
import { x2tCompat } from '../../src/office/x2t';

const API_JS = `function getAppParameters(config) {\n var params = "?_dc=10.0.0-169";\n }\n function extendAppPath(config, path) {\n if ( !config.isLocalFile ) {\n const ver = '/10.0.0-89fc36437ca37cbf71f25a60940342aa';\n }}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tdo-'));
const meta = (rev: string, slug?: string): FileMeta => ({ id: 'f', rev, md5: '', name: 'a.docx', dirId: 'd', mime: '', size: 0, uploadedBy: slug ? { slug } : null, updatedAt: '' });

describe('editor assets from the platform (§ 9 ter)', () => {
  it('detects the editor build from api.js', () => {
    const b = parseApiJs(API_JS, 'https://oo.example/');
    expect(b).toMatchObject({ engine: 'onlyoffice', version: '10.0.0-169', hash: '89fc36437ca37cbf71f25a60940342aa', id: '10.0.0-169-89fc3643', serverUrl: 'https://oo.example' });
    expect(() => parseApiJs('nothing', 'x')).toThrow();
  });
  it('lists the fonts of AllFonts.js', () => {
    expect(parseFontFiles('window["__fonts_files"] = [\n"000",\n"001",\n"../x"\n];')).toEqual(['000', '001']);
  });
  it('maps asset URLs (build prefix stripped, nothing outside the editor trees)', () => {
    expect(assetPath('/10.0.0-89fc3643/web-apps/apps/api/documents/api.js')).toBe('web-apps/apps/api/documents/api.js');
    expect(assetPath('/sdkjs/word/sdk-all-min.js')).toBe('sdkjs/word/sdk-all-min.js');
    expect(assetPath('/fonts/012')).toBe('fonts/012');
    expect(assetPath('/sdkjs/../../etc/passwd')).toBeNull();
    expect(assetPath('/local/editor.html')).toBeNull();
  });
  it('prefetches once per build, then serves offline; fetch-through only when online', async () => {
    const root = tmp();
    const served: string[] = [];
    const fetcher = async (url: string) => {
      const p = new URL(url).pathname.slice(1);
      served.push(p);
      const body = p.endsWith('api.js') ? API_JS : p.endsWith('AllFonts.js') ? 'window["__fonts_files"] = ["000"];' : p === 'sdkjs/word/sdk-all-min.js' || p === 'fonts/000' || p === 'extra.js' ? `content of ${p}` : null;
      return { ok: body !== null, status: body === null ? 404 : 200, text: async () => body ?? '', arrayBuffer: async () => new TextEncoder().encode(body ?? '').buffer as ArrayBuffer };
    };
    const c = new AssetCache(root, fetcher, () => {});
    const b = await c.detect('https://oo.example');
    expect(c.cachedBuild()).toBeNull();
    const r = await c.prefetch(b);
    expect(r.fonts).toBe(1);
    expect(r.files).toBe(4); // api.js, AllFonts.js, sdk-all-min.js, font 000 (the rest of the manifest is 404 here)
    expect(c.cachedBuild('https://oo.example')?.id).toBe(b.id);
    const n = served.length;
    expect((await c.prefetch(b)).files).toBe(4);
    expect(served.length).toBe(n); // complete: nothing fetched again
    expect((await c.read(b, 'sdkjs/word/sdk-all-min.js', false))?.toString()).toBe('content of sdkjs/word/sdk-all-min.js');
    expect(await c.read(b, 'web-apps/extra.js', false)).toBeNull(); // offline miss
    fs.rmSync(root, { recursive: true });
  });
  it('with the app\'s font pack, downloads no font file from the server', async () => {
    const root = tmp();
    const served: string[] = [];
    const fetcher = async (url: string) => {
      const p = new URL(url).pathname.slice(1);
      served.push(p);
      const body = p.endsWith('api.js') ? API_JS : p.endsWith('AllFonts.js') ? 'window["__fonts_files"] = ["000"];' : `content of ${p}`;
      return { ok: true, status: 200, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer };
    };
    const c = new AssetCache(root, fetcher, () => {}, true);
    const r = await c.prefetch(await c.detect('https://oo.example'));
    expect(r.fonts).toBe(0);
    expect(served.filter(p => isFontAsset(p))).toEqual([]);
    expect(served.some(p => p.startsWith('sdkjs/word/'))).toBe(true);
    fs.rmSync(root, { recursive: true });
  });
});

describe('free font pack (src/office/fonts.ts)', () => {
  it('recognises the font assets it replaces', () => {
    for (const p of ['sdkjs/common/AllFonts.js', 'fonts/000', 'fonts/123', 'sdkjs/common/Images/fonts_thumbnail.png', 'sdkjs/common/Images/fonts_thumbnail_ea@2x.png.bin'])
      expect(isFontAsset(p)).toBe(true);
    for (const p of ['sdkjs/common/AllFonts2.js', 'sdkjs/word/sdk-all.js', 'fonts/a/b', 'sdkjs/common/Images/cursors.png', 'web-apps/fonts/x'])
      expect(isFontAsset(p)).toBe(false);
  });
  it('serves only pack files, and is found where the app looks for it', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'sdkjs/common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fonts'));
    fs.writeFileSync(path.join(dir, 'sdkjs/common/AllFonts.js'), 'window["__fonts_files"] = ["000"];');
    fs.writeFileSync(path.join(dir, 'fonts/000'), 'ttf');
    const p = new FontPack(dir);
    expect((await p.read('fonts/000'))?.toString()).toBe('ttf');
    expect(await p.read('fonts/001')).toBeNull();
    expect(await p.read('NOTICE.md')).toBeNull(); // not an editor font asset
    expect(p.info()).toMatchObject({ version: FONTS.version, files: 1 });
    const old = process.env.TDESK_FONTS_DIR;
    try {
      process.env.TDESK_FONTS_DIR = dir;
      expect(fontsDir('/nowhere')).toBe(dir);
      process.env.TDESK_FONTS_DIR = path.join(dir, 'missing');
      expect(fontsDir('/nowhere', dir)).toBeNull(); // explicit setting wins (TDESK_FONTS_DIR= disables the pack)
      delete process.env.TDESK_FONTS_DIR;
      const res = tmp();
      fs.renameSync(dir, path.join(res, 'fonts'));
      expect(fontsDir('/nowhere', res)).toBe(path.join(res, 'fonts')); // packaged: resources/fonts
      fs.rmSync(res, { recursive: true });
    } finally {
      if (old === undefined) delete process.env.TDESK_FONTS_DIR; else process.env.TDESK_FONTS_DIR = old;
    }
  });
  it('has the version of infra/fonts/versions.env', () => {
    const env = fs.readFileSync(path.join(__dirname, '../../../infra/fonts/versions.env'), 'utf8');
    expect(/^FONTS_VERSION=(.*)$/m.exec(env)?.[1]).toBe(FONTS.version);
  });
});

describe('D2 bis heuristic (isolated, to be replaced by the session API)', () => {
  const ctx = { baseRev: '2-a', switched: true, cutAt: 0, aloneAtCut: true };
  it('classifies the server change', () => {
    expect(classifyServerChange(ctx, meta('2-a')).change).toBe('unchanged');
    expect(classifyServerChange(ctx, meta('3-b', 'onlyoffice-server'))).toEqual({ change: 'own-session-save', uploadBase: '3-b' });
    expect(classifyServerChange({ ...ctx, aloneAtCut: false }, meta('3-b', 'onlyoffice-server')).change).toBe('modified-by-others');
    expect(classifyServerChange(ctx, meta('3-b', 'drive')).change).toBe('modified-by-others');
    expect(classifyServerChange({ ...ctx, switched: false }, meta('3-b', 'onlyoffice-server')).change).toBe('modified-by-others');
  });
  it('waits for the final save of our own session before deciding', async () => {
    let now = 10000;
    const revs = ['2-a', '2-a', '2-a', '3-b'];
    const d = await settleAndClassify({ ...ctx, cutAt: 9000 }, {
      meta: async () => meta(revs.shift() ?? '3-b', 'onlyoffice-server'), forceSaveRead: async () => {},
      now: () => now, sleep: async ms => { now += ms; }, settleMs: 55000,
    });
    expect(d.change).toBe('own-session-save');
    expect(d.waitedMs).toBe(3000);
  });
  it('does not wait after the settle window', async () => {
    const d = await settleAndClassify({ ...ctx, cutAt: 0 }, { meta: async () => meta('2-a'), forceSaveRead: async () => {}, now: () => 100000, sleep: async () => { throw new Error('no wait'); } });
    expect(d.change).toBe('unchanged');
  });
});

describe('crash-safety journal', () => {
  it('keeps the latest snapshot and media, private, until cleared', () => {
    const j = new Journal(path.join(tmp(), 'journal'));
    j.begin({ fileId: 'abc', name: 'a.docx', ext: 'docx', mime: 'x', store: 'mount', mountPath: '/m/a.docx', origin: 'switched', baseRev: '1-a', cutAt: 5, aloneAtCut: true }, { 'image1.png': new Uint8Array([1, 2]) });
    j.snapshot('abc', 'DOCY;v5;3;QUJD');
    j.snapshot('abc', 'DOCY;v5;3;REVG');
    expect((fs.statSync(j.root).mode & 0o777).toString(8)).toBe('700');
    const l = j.load('abc')!;
    expect(Buffer.from(l.bin!).toString('latin1')).toBe('DOCY;v5;3;REVG');
    expect(Object.keys(l.media)).toEqual(['image1.png']);
    expect(l.entry).toMatchObject({ state: 'editing', origin: 'switched', baseRev: '1-a', snapshotChars: 14 });
    j.update('abc', { state: 'pending' });
    expect(j.list().map(e => e.state)).toEqual(['pending']);
    j.clear('abc');
    expect(j.list()).toEqual([]);
  });
});

describe('helpers', () => {
  it('names conflict copies like the sync engine, with the local date', () => {
    const d = new Date(2026, 11, 15, 10, 0);
    expect(conflictName('Plan de lancement.docx', 'Claire', d)).toBe('Plan de lancement (conflit Claire 2026-12-15).docx');
    expect(conflictName('Plan.docx', 'Claire', d, 2)).toBe('Plan (conflit Claire 2026-12-15 2).docx');
    // Late in the evening, local time: the local day, not the UTC one.
    expect(conflictName('a.docx', 'C', new Date(2026, 11, 15, 23, 59))).toBe('a (conflit C 2026-12-15).docx');
    expect(conflictName('a.docx', 'C', new Date(2026, 11, 16, 0, 1))).toBe('a (conflit C 2026-12-16).docx');
  });
  it('author of the server version (« Modifié par <nom> »)', () => {
    expect(authorOf({ uploadedBy: { slug: 'drive', oauthClient: { name: 'Twake Desktop NG (PC de Bob)' } } }, 'https://c.example')).toBe('Twake Desktop NG (PC de Bob)');
    expect(authorOf({ uploadedBy: { slug: 'drive' } }, 'https://c.example')).toBe('Twake Drive');
    expect(authorOf({ uploadedBy: { slug: OO_SERVER_SLUG } }, null)).toBeNull();
    expect(authorOf({ uploadedBy: null, uploadedOn: 'https://bob.example/' }, 'https://c.example')).toBe('bob.example');
    expect(authorOf({ uploadedBy: null, uploadedOn: 'https://c.example/' }, 'https://c.example')).toBeNull();
  });
  it('dates conflict copies in local time, not UTC (2.2)', () => {
    const saved = process.env.TZ;
    try {
      const d = new Date('2026-12-15T23:30:00Z');
      process.env.TZ = 'Europe/Paris'; // 00:30 on the 16th
      expect(conflictName('Plan.docx', 'Claire', d)).toBe('Plan (conflit Claire 2026-12-16).docx');
      process.env.TZ = 'America/New_York'; // 18:30 on the 15th
      expect(conflictName('Plan.docx', 'Claire', d)).toBe('Plan (conflit Claire 2026-12-15).docx');
      process.env.TZ = 'Pacific/Kiritimati'; // UTC+14
      expect(conflictName('Plan.docx', 'Claire', new Date('2026-12-31T12:00:00Z'))).toBe('Plan (conflit Claire 2027-01-01).docx');
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });
  it('x2t version-matching rule', () => {
    expect(x2tCompat('10.0.0-169', 'DOCY;v5')).toEqual({ ok: true, level: 'format' });
    expect(x2tCompat('9.3.1', 'XLSY;v2')).toEqual({ ok: true, level: 'exact' });
    expect(x2tCompat('10.0.0', 'DOCY;v6').ok).toBe(false);
    expect(x2tCompat('10.0.0', null).ok).toBe(false);
  });
  it('reads the sync xattrs and mount paths', () => {
    expect(parseGetfattr('# file: /m/a.docx\nuser.twake.id="abc"\nuser.twake.rev="2-x"\nuser.twake.state="cached"\n')).toEqual({ id: 'abc', rev: '2-x', state: 'cached' });
    expect(drivePathOf('/home/c/Twake Drive/Projets/a.docx', '/home/c/Twake Drive')).toBe('/Projets/a.docx');
    expect(drivePathOf('/tmp/a.docx', '/home/c/Twake Drive')).toBeNull();
  });
  it('internal format of extracted documents', () => {
    const text = Buffer.concat([Buffer.from('xx'), Buffer.from('Bonjour', 'utf16le')]).toString('base64');
    const bin = `DOCY;v5;20;${text}`;
    expect(internalFormatOf(bin)).toBe('DOCY;v5');
    expect(internalFormatOf('PK\u0003\u0004')).toBeNull();
    expect(binContains(bin, 'Bonjour')).toBe(true);
    expect(binContains(bin, 'Bonsoir')).toBe(false);
  });
});

// Office editor <-> sync service (ADR 016; Ben's decisions B.3, B.4, F.1, F.3 of 2026-12-15), with a fake service.
describe('editor and sync service', () => {
  type Item = { id: string; rev: string; state: string };
  const fake = (items: Record<string, Item>) => {
    const calls: [string, Record<string, unknown>][] = [];
    setSyncService({
      call: async (m, p) => {
        calls.push([m, p]);
        const it = p.local_path ? items[p.local_path as string] : Object.values(items).find(i => i.id === p.id);
        if (!it) throw Object.assign(new Error('no such item'), { code: -32004 });
        if (m === 'item.info') return { ...it, held_rev: null };
        if (m === 'edit.begin') return { id: it.id, rev: it.rev, locked: true };
        if (m === 'edit.end') return { id: it.id, released: true, held_rev: '3-held' };
        if (m === 'cache.keep_fresh') return { id: it.id, until: 1 };
        throw Object.assign(new Error('method not found'), { code: -32601 });
      },
    });
    return calls;
  };
  const noApi = {} as PlatformApi;
  const MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  it('edit lock: begin by path, renewed (lease), released with edit.end', async () => {
    const calls = fake({ '/m/a.docx': { id: 'A', rev: '1-a', state: 'cached' } });
    const logs: string[] = [];
    const l = await EditLock.begin({ local_path: '/m/a.docx' }, e => logs.push(e), 3);
    expect(l?.id).toBe('A');
    await new Promise(r => setTimeout(r, 1200)); // renewed every lease / 3
    expect(calls.filter(c => c[0] === 'edit.begin').length).toBeGreaterThanOrEqual(2);
    expect(calls[0]).toEqual(['edit.begin', { local_path: '/m/a.docx', lease_s: 3 }]);
    expect(await l!.end()).toBe('3-held');
    expect(calls.at(-1)).toEqual(['edit.end', { id: 'A' }]);
    const n = calls.length;
    await new Promise(r => setTimeout(r, 1200));
    expect(calls.length).toBe(n); // no renewal after the end
    expect(logs).toContain('edit-lock');
    setSyncService(null);
    expect(await EditLock.begin({ local_path: '/m/a.docx' }, () => {})).toBeNull(); // no service: nothing locked
  });

  it('keep fresh only for a document whose content is on this computer (B.4)', async () => {
    const calls = fake({ '/m/a.docx': { id: 'A', rev: '1', state: 'cached' }, '/m/b.docx': { id: 'B', rev: '1', state: 'online' } });
    await new MountStore('/m/a.docx', 'A', '1', MIME, noApi).keepFresh(() => {});
    await new MountStore('/m/b.docx', 'B', '1', MIME, noApi).keepFresh(() => {});
    expect(calls.filter(c => c[0] === 'cache.keep_fresh')).toEqual([['cache.keep_fresh', { id: 'A' }]]);
    await keepFresh('A', () => {}, 0);
    expect(calls.at(-1)).toEqual(['cache.keep_fresh', { id: 'A', duration_s: 0 }]);
    setSyncService(null);
  });

  it('always local + server change: the next save goes into OUR conflict copy, never over the server version (F.3)', async () => {
    const dir = tmp();
    const P = path.join(dir, 'Plan.docx'), C = path.join(dir, `Plan (conflit Claire ${conflictName('x', 'x').match(/\d{4}-\d{2}-\d{2}/)![0]}).docx`);
    fs.writeFileSync(P, 'v1');
    const items: Record<string, Item> = { [P]: { id: 'P', rev: '1-p', state: 'cached' } };
    fake(items);
    const s = new MountStore(P, 'P', '1-p', MIME, noApi);
    expect(await s.saveLocal(Buffer.from('mine 1'), 'cold')).toEqual({ where: 'mount' });
    expect(fs.readFileSync(P, 'utf8')).toBe('mine 1');
    // The service: server change held by the edit lock, then our save → planner → copy = ours, original = theirs.
    fs.writeFileSync(C, 'mine 1'); fs.writeFileSync(P, 'theirs');
    items[P] = { id: 'P', rev: '3-p', state: 'conflict' };
    items[C] = { id: 'C', rev: '1-c', state: 'conflict' };
    const r = await s.saveLocal(Buffer.from('mine 2'), 'cold');
    expect(r).toMatchObject({ where: 'conflict-copy', retargeted: true, copyPath: C, origId: 'P', origPath: P });
    expect(fs.readFileSync(P, 'utf8')).toBe('theirs');
    expect(fs.readFileSync(C, 'utf8')).toBe('mine 2');
    expect([s.id, s.mountPath, s.name]).toEqual(['C', C, path.basename(C)]);
    // Next saves: into the copy, normally.
    items[C] = { id: 'C', rev: '2-c', state: 'cached' };
    s.baseRev = '2-c';
    expect(await s.saveLocal(Buffer.from('mine 3'), 'cold')).toEqual({ where: 'mount' });
    expect([fs.readFileSync(P, 'utf8'), fs.readFileSync(C, 'utf8')]).toEqual(['theirs', 'mine 3']);
    setSyncService(null);
  });

  it('our own upload is not a conflict', async () => {
    const dir = tmp();
    const P = path.join(dir, 'Plan.docx');
    fs.writeFileSync(P, 'v1');
    const items: Record<string, Item> = { [P]: { id: 'P', rev: '1-p', state: 'cached' } };
    fake(items);
    const s = new MountStore(P, 'P', '1-p', MIME, noApi);
    await s.saveLocal(Buffer.from('mine 1'), 'cold');
    items[P] = { id: 'P', rev: '2-p', state: 'cached' }; // uploaded by the service
    expect(await s.saveLocal(Buffer.from('mine 2'), 'cold')).toEqual({ where: 'mount' });
    expect(s.baseRev).toBe('2-p');
    expect(md5b64(fs.readFileSync(P))).toBe(md5b64(Buffer.from('mine 2')));
    setSyncService(null);
  });

  it('F.1: a document without a file in the Twake Drive folder is never opened offline (the editor uploads only after a switch)', async () => {
    const s = new ApiStore(meta('1-a'), noApi);
    await expect(s.readOffline()).rejects.toMatchObject({ code: 'ONLINE_ONLY' });
    expect(await s.saveLocal()).toEqual({ where: 'journal' }); // after a switch: journal only, sent at the return
  });
});
