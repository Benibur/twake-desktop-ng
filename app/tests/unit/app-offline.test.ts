// Applications kept read-only offline (P37: the Home application, « Accueil »): copies kept online, answers offline,
// writes refused, no token kept.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResponseCache } from '../../src/apps/cache';
import { KeptApp, keptPath } from '../../src/apps/app-offline';
import { WRITE_REFUSED } from '../../src/apps/drive-offline';
import type { PlainRequest } from '../../src/apps/drive-offline';
import { spaceHosts } from '../../src/apps/hosts';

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
});
