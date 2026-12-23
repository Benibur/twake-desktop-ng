// Offline answers for a Twake application kept read-only (P37: the Home application, « Accueil » of Twake Desktop NG;
// applications-pwa.md § 5 bis). Same interception as the Drive window (windows.ts), simpler rule: online, the
// application's own files and its answers from the space are kept (ResponseCache, one directory per application);
// offline, every read is answered with the last copy seen online, every write (install an application, run a
// connector, change a setting…) is refused with « disponible au retour du réseau » and a notice for the window's band.
// Nothing is ever sent from here. The application token is removed from every kept page and JSON answer
// (`scrubAppToken`): offline the page carries the placeholder token "offline", which the answers below ignore.
// No Electron import here: unit-tested with plain requests (tests/unit/app-offline.test.ts).
import type { ResponseCache } from './cache';
import { scrubAppToken } from './cache';
import { isWrite, WRITE_REFUSED } from './drive-offline';
import type { PlainRequest, PlainResponse } from './drive-offline';
import type { SpaceHosts } from './hosts';

const JSONAPI = 'application/vnd.api+json';

/** Space requests never kept: sign-in pages and their redirects, realtime, one-time tokens and links, file contents
 *  (a wallpaper or an avatar is kept through its own route), anything that could carry a credential. */
const NEVER_KEPT = /^\/(auth|realtime|oidc|apps\/[^/]+\/open|konnectors\/[^/]+\/open|files\/downloads?\/|files\/download|sharings\/[^/]+\/discovery|public\/(?!avatar)|intents|jobs\/queue|remote)/;

export interface KeptAppDeps {
  space: SpaceHosts;
  /** https://alice-home.twake.app (no trailing slash). */
  appOrigin: string;
  cache: ResponseCache;
  notice: (n: { kind: 'write-refused'; method: string; path: string }) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Writes this application sends by itself, not on a user's action (Contacts launches its index service at each
   *  opening): refused offline without a notice. In Home, the same route runs a connector on a click: not quiet. */
  quietWrites?: RegExp;
}

/** Whether an answer of the space to this application is worth a copy (GET or read-only POST, 200). */
export function keptPath(method: string, pathname: string): boolean {
  if (NEVER_KEPT.test(pathname)) return false;
  return method.toUpperCase() === 'GET' || (method.toUpperCase() === 'POST' && !isWrite('POST', pathname));
}

export class KeptApp {
  readonly stats = { recorded: 0, kept: 0, missing: 0, refused: 0 };

  constructor(private d: KeptAppDeps) {}

  get cache() { return this.d.cache; }
  get origin() { return this.d.appOrigin; }

  /** The application's page was kept online (the window can start offline). */
  hasShell() { return this.d.cache.has('GET', `${this.d.appOrigin}/`); }

  /** Key of an application host resource: the routes without extension all share the page `/` (hash router). */
  private shellKey(u: URL): string {
    const last = u.pathname.split('/').pop() ?? '';
    return u.pathname === '/' || !last.includes('.') ? `${u.origin}/` : u.origin + u.pathname + u.search;
  }

  // ------------------------------------------------------------ online: keep copies
  /** Called for every successful online answer of the application window (its host, or the space). */
  record(req: PlainRequest, res: { status: number; headers: Headers | Record<string, string> }, body: Buffer): boolean {
    if (res.status !== 200) return false;
    const u = new URL(req.url);
    const method = req.method.toUpperCase();
    const ctype = (res.headers instanceof Headers ? res.headers.get('content-type') : res.headers['content-type']) ?? '';
    if (u.origin === this.d.appOrigin) {
      if (method !== 'GET') return false;
      this.stats.recorded++;
      return this.d.cache.put('GET', this.shellKey(u), '', res, body);
    }
    if (u.origin !== this.d.space.origin || !keptPath(method, u.pathname)) return false;
    // A JSON answer carrying a token (`"token": "…"`) is kept without it.
    const out = /json/.test(ctype) ? Buffer.from(scrubAppToken(body.toString('utf8'))) : body;
    this.stats.recorded++;
    return this.d.cache.put(method, u.href, method === 'POST' ? req.body : '', res, out);
  }

  // ------------------------------------------------------------ offline: answer locally
  respond(req: PlainRequest): PlainResponse {
    const u = new URL(req.url);
    const method = req.method.toUpperCase();
    if (u.origin === this.d.appOrigin) {
      const kept = method === 'GET' || method === 'HEAD'
        ? this.d.cache.get('GET', this.shellKey(u)) ?? (u.search ? this.d.cache.get('GET', u.origin + u.pathname) : null) : null;
      if (kept) { this.stats.kept++; return { status: kept.status, headers: kept.headers, body: kept.body }; }
      this.stats.missing++;
      return { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'Hors ligne : ressource non disponible.' };
    }
    const cors = { 'access-control-allow-origin': req.headers.origin || this.d.appOrigin, 'access-control-allow-credentials': 'true', vary: 'Origin' };
    if (method === 'OPTIONS') {
      return { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || 'authorization, content-type, accept', 'access-control-max-age': '600' }, body: '' };
    }
    if (isWrite(method, u.pathname)) {
      this.stats.refused++;
      if (!this.d.quietWrites?.test(u.pathname)) this.d.notice({ kind: 'write-refused', method, path: u.pathname });
      this.d.log('app-offline-write-refused', { origin: this.d.appOrigin, method, path: u.pathname });
      return { status: 503, headers: { ...cors, 'content-type': JSONAPI }, body: JSON.stringify({ errors: [{ status: '503', title: WRITE_REFUSED, detail: WRITE_REFUSED }] }) };
    }
    const k = this.d.cache.get(method === 'HEAD' ? 'GET' : method, u.href, method === 'POST' ? req.body : '');
    if (k) { this.stats.kept++; return { status: k.status, headers: { ...cors, ...k.headers }, body: k.body }; }
    this.stats.missing++;
    // Empty CouchDB answers for the data API (a document never read online): the application treats them as "nothing yet".
    if (u.pathname.startsWith('/data/') && method === 'GET') {
      return { status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ total_rows: 0, offset: 0, rows: [] }) };
    }
    if (method === 'POST' && /\/_find$/.test(u.pathname)) {
      return { status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ docs: [], next: false }) };
    }
    return { status: 503, headers: { ...cors, 'content-type': JSONAPI }, body: JSON.stringify({ errors: [{ status: '503', title: 'Hors ligne', detail: 'Non disponible hors ligne' }] }) };
  }
}
