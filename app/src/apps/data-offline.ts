// Local data server of a Twake application window offline (stream « apps-hors-ligne », ADR 033): the `/data/:doctype`
// reads of the application are answered from the replica the sync service keeps of that doctype (`replica.docs`),
// like cozy-stack would answer them: `GET :id`, `_all_docs` (GET and POST), `_normal_docs`, `_find` (Mango subset of
// mango.ts), with the stack's own errors (403 outside the manifest, 404 for a doctype never written on the server or
// a missing document). Whatever it cannot answer exactly (a doctype not replicated yet, an operator outside the
// subset, a write, a bookmark of the server…) is left to the kept copies (`null`): never a wrong answer.
// Writes stay refused offline until step 3 (by KeptApp). No Electron import: unit-tested (tests/unit/data-offline.test.ts).
import type { ReplicaDocs } from '../service/contract';
import type { PlainRequest, PlainResponse } from './drive-offline';
import { collate, getField, runQuery, UnsupportedQuery } from './mango';
import type { MangoQuery } from './mango';

type Doc = Record<string, unknown>;

/** A permission of an application manifest (`permissions` of manifest.webapp, as `GET /apps/:slug` gives it). */
export interface ManifestPermission { type?: string; verbs?: string[]; values?: unknown[]; selector?: string }

/** Default and largest page of `_find` and `_normal_docs` (cozy-stack: `consts.MaxItemsPerPageForMango`). */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
/** Bookmarks we hand out: an offset in our own order. A bookmark of the server is not ours (left to the copies). */
const BOOKMARK = 'tdesk-offline-';

/** Whether the manifest lets the application read every document of `doctype`: yes, no (the stack answers 403), or
 *  partial (rules restricted to some values or a selector: left to the copies, never guessed). */
export function readRight(perms: ManifestPermission[], doctype: string): 'yes' | 'no' | 'partial' {
  let partial = false;
  for (const p of perms) {
    const t = p.type ?? '';
    const matches = t === doctype || (t.endsWith('.*') && doctype.startsWith(t.slice(0, -1)));
    if (!matches) continue;
    const verbs = (p.verbs ?? ['ALL']).map(v => v.toUpperCase());
    if (!verbs.includes('ALL') && !verbs.includes('GET')) continue;
    if ((p.values && p.values.length) || p.selector) { partial = true; continue; }
    return 'yes';
  }
  return partial ? 'partial' : 'no';
}

export interface ReplicaSource {
  /** The replica of a doctype (`replica.docs`), or null (no service, a service without replicas). */
  docs(doctype: string): Promise<ReplicaDocs | null>;
}

export interface DataOfflineDeps {
  replica: ReplicaSource;
  /** The application's manifest permissions, null while unknown (then nothing is served from the replica). */
  permissions: () => ManifestPermission[] | null;
  log: (event: string, data?: Record<string, unknown>) => void;
}

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };
const answer = (status: number, body: unknown): PlainResponse => ({ status, headers: { ...JSON_TYPE }, body: JSON.stringify(body) });
// cozy-stack's errors, as it sends them (checked on the stack of the test platform, 2026-12-23).
const FORBIDDEN = () => answer(403, { error: 'code=403, message=Forbidden' });
const NO_DB = () => answer(404, { error: 'not_found', ok: false, reason: 'Database does not exist.', status: '404' });
const NO_DB_GET = () => answer(404, { error: 'not_found', ok: false, reason: 'wrong_doctype', status: '404' });
const NO_DB_ALL_DOCS = () => answer(404, { error: 'not_found', reason: 'Database does not exist.' });
const MISSING = () => answer(404, { error: 'not_found', ok: false, reason: 'missing', status: '404' });

/** The documents ordered by id, CouchDB's order for `_all_docs` and for Mango without `sort`. */
const byId = (a: Doc, b: Doc) => collate(a._id, b._id);

function project(doc: Doc, fields?: string[]): Doc {
  if (!fields || !fields.length) return doc;
  const out: Doc = {};
  for (const f of fields) {
    const v = getField(doc, f);
    if (v === undefined) continue;
    const parts = f.split('.');
    let o = out;
    for (const p of parts.slice(0, -1)) o = (o[p] ??= {}) as Doc;
    o[parts[parts.length - 1]] = v;
  }
  return out;
}

const pageLimit = (v: unknown) => typeof v === 'number' && v >= 0 && v <= MAX_LIMIT ? Math.floor(v) : DEFAULT_LIMIT;

export class DataOffline {
  readonly stats = { served: 0, forbidden: 0, notFound: 0, fallback: 0 };
  /** Last replica read per doctype (a page asks the same doctype many times in a row; the replica does not move
   *  offline, and a few seconds of delay online would not matter). */
  private recent = new Map<string, { at: number; r: ReplicaDocs | null }>();

  constructor(private d: DataOfflineDeps) {}

  private async replica(doctype: string): Promise<ReplicaDocs | null> {
    const hit = this.recent.get(doctype);
    if (hit && Date.now() - hit.at < 3000) return hit.r;
    const r = await this.d.replica.docs(doctype).catch(() => null);
    this.recent.set(doctype, { at: Date.now(), r });
    return r;
  }

  /** The answer to a `/data` read of the application, or null: not a request it answers (the caller then uses the
   *  kept copies, and refuses writes). */
  async respond(req: PlainRequest): Promise<PlainResponse | null> {
    const r = await this.answer(req);
    if (r === null) this.stats.fallback++;
    return r;
  }

  private async answer(req: PlainRequest): Promise<PlainResponse | null> {
    const u = new URL(req.url);
    const m = /^\/data\/([^/]+)\/(.*)$/.exec(u.pathname);
    if (!m) return null;
    const method = req.method.toUpperCase();
    let doctype: string, rest: string;
    try { doctype = decodeURIComponent(m[1]); rest = decodeURIComponent(m[2]); } catch { return null; }
    const route = method === 'GET' && rest === '_all_docs' ? 'all_docs'
      : method === 'POST' && rest === '_all_docs' ? 'all_docs'
        : method === 'GET' && rest === '_normal_docs' ? 'normal_docs'
          : method === 'POST' && rest === '_find' ? 'find'
            : method === 'GET' && rest !== '' && !rest.startsWith('_') && !rest.includes('/') ? 'get'
              : null;
    if (!route) return null;
    // As the stack: the manifest first (403), then the database (404).
    const perms = this.d.permissions();
    if (!perms) return null;
    const right = readRight(perms, doctype);
    if (right === 'partial') return null;
    if (right === 'no') {
      this.stats.forbidden++;
      this.d.log('data-offline-forbidden', { doctype, route });
      return FORBIDDEN();
    }
    const rep = await this.replica(doctype);
    if (!rep) return null;
    if (rep.status === 'missing') {
      this.stats.notFound++;
      return route === 'get' ? NO_DB_GET() : route === 'all_docs' ? NO_DB_ALL_DOCS() : NO_DB();
    }
    const servable = rep.status === 'ok' || (rep.status === 'error' && rep.synced_at !== null);
    if (!servable) return null;
    const docs = rep.docs as Doc[];
    let out: PlainResponse | null;
    try {
      out = route === 'get' ? this.getDoc(docs, rest)
        : route === 'all_docs' ? this.allDocs(docs, u, method === 'POST' ? req.body : '')
          : route === 'normal_docs' ? this.normalDocs(docs, u)
            : this.find(docs, req.body);
    } catch (e) {
      if (!(e instanceof UnsupportedQuery) && !(e instanceof SyntaxError)) throw e;
      this.d.log('data-offline-unsupported', { doctype, route, error: String(e) });
      return null;
    }
    if (out) {
      this.stats.served++;
      this.d.log('data-offline-answer', { doctype, route, status: out.status });
    }
    return out;
  }

  private getDoc(docs: Doc[], id: string): PlainResponse {
    const doc = docs.find(d => d._id === id);
    if (!doc) { this.stats.notFound++; return MISSING(); }
    return answer(200, doc);
  }

  /** `_all_docs`: CouchDB's answer (the stack proxies it). Keys in the query (`keys`, JSON) or in the POST body. */
  private allDocs(docs: Doc[], u: URL, body: string): PlainResponse | null {
    const q = u.searchParams;
    // Fields and DesignDocs: the stack's own filtered variant, not seen from the applications: left to the copies.
    if (q.get('Fields')) return null;
    const json = (s: string | null) => s === null ? undefined : JSON.parse(s) as unknown;
    const b = body ? JSON.parse(body) as { keys?: unknown } : {};
    const keys = (b.keys ?? json(q.get('keys'))) as string[] | undefined;
    const includeDocs = q.get('include_docs') === 'true';
    const row = (d: Doc) => ({ id: d._id, key: d._id, value: { rev: d._rev }, ...(includeDocs ? { doc: d } : {}) });
    const sorted = [...docs].sort(byId);
    if (Array.isArray(keys)) {
      const byKey = new Map(docs.map(d => [d._id as string, d]));
      const rows = keys.map(k => { const d = byKey.get(k); return d ? row(d) : { key: k, error: 'not_found' }; });
      return answer(200, { total_rows: docs.length, offset: null, rows });
    }
    const desc = q.get('descending') === 'true';
    const base = desc ? [...sorted].reverse() : sorted;
    const start = json(q.get('startkey') ?? q.get('start_key')), end = json(q.get('endkey') ?? q.get('end_key'));
    // Rows before the start key: CouchDB counts them in `offset`.
    const before = start === undefined ? 0 : base.filter(d => desc ? collate(d._id, start) > 0 : collate(d._id, start) < 0).length;
    let list = base.slice(before);
    if (end !== undefined) list = list.filter(d => desc ? collate(d._id, end) >= 0 : collate(d._id, end) <= 0);
    const skip = Math.max(0, Number(q.get('skip') ?? 0) || 0);
    const limit = q.get('limit') !== null ? Math.max(0, Number(q.get('limit')) || 0) : Infinity;
    const offset = before + skip;
    return answer(200, { total_rows: docs.length, offset, rows: list.slice(skip, skip + limit).map(row) });
  }

  /** `_normal_docs` (cozy-stack): the documents without the design documents, by id, paged by skip or bookmark. */
  private normalDocs(docs: Doc[], u: URL): PlainResponse | null {
    const q = u.searchParams;
    const bookmark = q.get('bookmark');
    if (bookmark && !bookmark.startsWith(BOOKMARK)) return null;
    const limit = pageLimit(q.get('limit') === null ? undefined : Number(q.get('limit')));
    const skip = bookmark ? Number(bookmark.slice(BOOKMARK.length)) || 0 : Math.max(0, Number(q.get('skip') ?? 0) || 0);
    const rows = [...docs].sort(byId).slice(skip, skip + limit);
    return answer(200, { total_rows: docs.length, rows, bookmark: `${BOOKMARK}${skip + rows.length}` });
  }

  /** `_find`: limit 100 by default and at most 1000 (the stack), `next` when the page is full, our own bookmark. */
  private find(docs: Doc[], body: string): PlainResponse | null {
    const q = JSON.parse(body || '{}') as MangoQuery & { bookmark?: string };
    if (q.bookmark && !q.bookmark.startsWith(BOOKMARK)) return null;
    const limit = pageLimit(q.limit);
    const skip = q.bookmark ? Number(q.bookmark.slice(BOOKMARK.length)) || 0 : Math.max(0, q.skip ?? 0);
    // Without a sort, CouchDB walks the index chosen: the applications seen page on `_id` (Contacts).
    const sort = q.sort && q.sort.length ? q.sort : ['_id'];
    const r = runQuery([...docs].sort(byId), { selector: q.selector ?? {}, sort, limit, skip });
    const page = r.docs.map(d => project(d, q.fields));
    return answer(200, { docs: page, limit, next: page.length >= limit, bookmark: `${BOOKMARK}${skip + page.length}` });
  }
}
