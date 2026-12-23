// Applications kept read-only offline (P37: the Home application, « Accueil »): copies kept online, answers offline,
// writes refused, no token kept.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResponseCache } from '../../src/apps/cache';
import { KeptApp, keptPath } from '../../src/apps/app-offline';
import { WRITE_REFUSED } from '../../src/apps/drive-offline';
import type { PlainRequest } from '../../src/apps/drive-offline';
import { spaceHosts } from '../../src/apps/hosts';
import { appFilesOf, contentTypeOf } from '../../src/apps/prefetch';

const S = spaceHosts('https://alice.twake.app');
const HOME = 'https://alice-home.twake.app';
const TOKEN = 'eyJhbGciOiJIUzUxMiJ9.secret-app-token.sig';
const req = (method: string, url: string, body = '', headers: Record<string, string> = {}): PlainRequest => ({ method, url, headers, body });
const json = { 'content-type': 'application/json' };

describe('kept application (Home, P37)', () => {
  let dir: string;
  let notices: unknown[];
  let app: KeptApp;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-'));
    notices = [];
    app = new KeptApp({ space: S, appOrigin: HOME, cache: new ResponseCache(dir), notice: n => notices.push(n), log: () => {} });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps the page (without its token), its files and the reads of the space; never credentials nor contents', () => {
    const page = `<div role="application" data-cozy="{&#34;token&#34;:&#34;${TOKEN}&#34;,&#34;domain&#34;:&#34;alice.twake.app&#34;}"></div>`;
    expect(app.record(req('GET', `${HOME}/`), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }, Buffer.from(page))).toBe(true);
    expect(app.hasShell()).toBe(true);
    expect(app.record(req('GET', `${HOME}/static/app.js?v=1`), { status: 200, headers: { 'content-type': 'application/javascript' } }, Buffer.from('js'))).toBe(true);
    expect(app.record(req('GET', `${S.origin}/apps/`), { status: 200, headers: json }, Buffer.from('{"data":[{"slug":"drive"}]}'))).toBe(true);
    expect(app.record(req('POST', `${S.origin}/data/io.cozy.triggers/_find`, '{"selector":{}}'), { status: 200, headers: json }, Buffer.from('{"docs":[{"_id":"t1"}]}'))).toBe(true);
    // A JSON answer with a token is kept without it.
    expect(app.record(req('GET', `${S.origin}/settings/context`), { status: 200, headers: json }, Buffer.from(`{"token":"${TOKEN}","x":1}`))).toBe(true);
    // Never kept: sign-in, realtime, one-time open tokens, downloads, writes, errors.
    for (const p of ['/auth/login', '/apps/drive/open', '/konnectors/x/open', '/files/download/abc', '/files/downloads/s/name.pdf', '/realtime/']) {
      expect(keptPath('GET', p)).toBe(false);
      expect(app.record(req('GET', `${S.origin}${p}`), { status: 200, headers: json }, Buffer.from('{}'))).toBe(false);
    }
    expect(app.record(req('PUT', `${S.origin}/settings/instance`, '{}'), { status: 200, headers: json }, Buffer.from('{}'))).toBe(false);
    expect(app.record(req('GET', `${S.origin}/apps/`), { status: 500, headers: json }, Buffer.from('{}'))).toBe(false);
    // Nothing on disk holds the token.
    for (const f of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, f), 'utf8')).not.toContain(TOKEN);
  });

  it('answers offline from the copies: page for every route, files, reads of the space with CORS', () => {
    app.record(req('GET', `${HOME}/`), { status: 200, headers: { 'content-type': 'text/html' } }, Buffer.from('<html>home</html>'));
    app.record(req('GET', `${HOME}/static/app.js`), { status: 200, headers: { 'content-type': 'application/javascript' } }, Buffer.from('js'));
    app.record(req('GET', `${S.origin}/apps/`), { status: 200, headers: json }, Buffer.from('{"data":[]}'));
    app.record(req('POST', `${S.origin}/data/io.cozy.triggers/_find`, '{"selector":{}}'), { status: 200, headers: json }, Buffer.from('{"docs":[1]}'));
    expect(String(app.respond(req('GET', `${HOME}/connected`)).body)).toBe('<html>home</html>');
    expect(String(app.respond(req('GET', `${HOME}/static/app.js?v=2`)).body)).toBe('js');
    const apps = app.respond(req('GET', `${S.origin}/apps/`, '', { origin: HOME }));
    expect(apps.status).toBe(200);
    expect(apps.headers['access-control-allow-origin']).toBe(HOME);
    expect(String(app.respond(req('POST', `${S.origin}/data/io.cozy.triggers/_find`, '{"selector":{}}')).body)).toBe('{"docs":[1]}');
    // Never seen online: empty answers for the data API, 503 otherwise.
    expect(JSON.parse(String(app.respond(req('GET', `${S.origin}/data/io.cozy.home.settings/_all_docs`)).body)).rows).toEqual([]);
    expect(JSON.parse(String(app.respond(req('POST', `${S.origin}/data/io.cozy.x/_find`, '{"a":1}')).body)).docs).toEqual([]);
    expect(app.respond(req('GET', `${S.origin}/jobs/triggers`)).status).toBe(503);
    expect(app.respond(req('GET', `${HOME}/static/missing.js`)).status).toBe(503);
    expect(app.respond(req('OPTIONS', `${S.origin}/settings/instance`, '', { origin: HOME })).status).toBe(204);
    expect(notices).toEqual([]);
  });

  it('refuses every write offline: « disponible au retour du réseau » and a notice', () => {
    for (const [m, p] of [['POST', '/jobs/triggers/abc/launch'], ['PUT', '/settings/instance'], ['POST', '/apps/photos'], ['DELETE', '/data/io.cozy.x/1']]) {
      const r = app.respond(req(m, `${S.origin}${p}`, '{}'));
      expect(r.status).toBe(503);
      expect(JSON.parse(String(r.body)).errors[0].detail).toBe(WRITE_REFUSED);
    }
    expect(notices).toHaveLength(4);
    expect(app.stats.refused).toBe(4);
  });

  it('Contacts (ADR 033): its index service launched at each opening is refused without a notice', () => {
    const contacts = new KeptApp({ space: S, appOrigin: 'https://alice-contacts.twake.app', cache: new ResponseCache(dir),
      notice: n => notices.push(n), log: () => {}, quietWrites: /^\/jobs\/triggers\/[^/]+\/launch$/ });
    expect(contacts.respond(req('POST', `${S.origin}/jobs/triggers/abc/launch`, '{}')).status).toBe(503);
    expect(notices).toEqual([]);
    expect(contacts.respond(req('PUT', `${S.origin}/data/io.cozy.contacts/c1`, '{}')).status).toBe(503);
    expect(notices).toHaveLength(1);
  });
});

describe('Home prefetch (P56): package files and page in the kept copies', () => {
  it('serves package files put by the prefetch, with or without a version string; offline start needs the page', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-prefetch-'));
    try {
      const cache = new ResponseCache(dir);
      const app = new KeptApp({ space: S, appOrigin: HOME, cache, notice: () => {}, log: () => {} });
      // A minimal home package (tar, ustar headers): the page template and intents are not kept, static/ and assets/ are.
      const header = (name: string, size: number) => {
        const h = Buffer.alloc(512);
        h.write(name, 0); h.write('0000644\0', 100); h.write(size.toString(8).padStart(11, '0') + '\0', 124);
        h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263); h.fill(' ', 148, 156);
        let sum = 0; for (const b of h) sum += b;
        h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
        return h;
      };
      const files: Record<string, string> = { 'index.html': '<html>{{.Token}}', 'intents/index.html': 'i', 'static/js/home.1.js': 'home()', 'assets/fonts/a.woff2': 'F', 'favicon.ico': 'I' };
      const blocks: Buffer[] = [];
      for (const [n, c] of Object.entries(files)) { const d = Buffer.from(c); blocks.push(header(n, d.length), d, Buffer.alloc((512 - (d.length % 512)) % 512)); }
      const kept = appFilesOf(zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))).files;
      expect(kept.map(f => f.path).sort()).toEqual(['assets/fonts/a.woff2', 'favicon.ico', 'static/js/home.1.js']);
      for (const f of kept) cache.put('GET', `${HOME}/${f.path}`, '', { status: 200, headers: { 'content-type': contentTypeOf(f.path) } }, f.data);
      // Files only: the window still shows « a besoin du réseau » (no page).
      expect(app.hasShell()).toBe(false);
      const js = app.respond(req('GET', `${HOME}/static/js/home.1.js?abc123`));
      expect([js.status, String(js.body)]).toEqual([200, 'home()']);
      // The hidden visit keeps the page (token removed): offline start possible.
      app.record(req('GET', `${HOME}/`), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        Buffer.from(`<div data-cozy="{&#34;token&#34;:&#34;${TOKEN}&#34;}"></div>`));
      expect(app.hasShell()).toBe(true);
      const page = app.respond(req('GET', `${HOME}/#/connected`));
      expect(page.status).toBe(200);
      expect(String(page.body)).not.toContain(TOKEN);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
