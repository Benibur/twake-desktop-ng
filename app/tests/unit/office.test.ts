// Office editor (lot 7): the pure parts — asset build detection and cache, D2 bis heuristic, journal, names, x2t rule.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyServerChange, settleAndClassify } from '../../src/office/heuristic';
import { Journal } from '../../src/office/journal';
import { drivePathOf, parseGetfattr } from '../../src/office/mount';
import { AssetCache, assetPath, parseApiJs, parseFontFiles } from '../../src/office/onlyoffice/assets';
import { binContains, internalFormatOf } from '../../src/office/onlyoffice/format';
import { conflictName } from '../../src/office/platform';
import type { FileMeta } from '../../src/office/platform';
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
  it('names conflict copies like the sync engine', () => {
    const d = new Date('2026-12-15T10:00:00Z');
    expect(conflictName('Plan de lancement.docx', 'Claire', d)).toBe('Plan de lancement (conflit Claire 2026-12-15).docx');
    expect(conflictName('Plan.docx', 'Claire', d, 2)).toBe('Plan (conflit Claire 2026-12-15 2).docx');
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
