// Offline answers for the Twake Drive window (lot 8, step 1: READ-ONLY; option C of ADR 018, applications-pwa.md § 5).
// The Drive web app is used unmodified: its requests to the platform are intercepted by the window's session
// (windows.ts). Online they go to the server and the useful answers are kept (`record`); offline `respond` builds
// them from:
//   - the sync service (JSON-RPC): folder children (`tree.list`), one item (`item.info`), contents through the
//     Drive mount (what the service has in its cache: same rule as the file explorer);
//   - the documents last seen online (DocsIndex), for the attributes the service does not keep;
//   - the responses kept online (ResponseCache): application shell, settings, sharings, thumbnails…
// Write requests (create, rename, move, delete, upload…) are refused with a JSON:API error and a notice: writes will
// go through the service's queue in a later step (questions-en-attente 1.2).
// No Electron import here: unit-tested with fake service and requests (tests/unit/apps.test.ts).
import crypto from 'node:crypto';
import type { DocsIndex, FileResource, ResponseCache } from './cache';
import type { SpaceHosts } from './hosts';
import { runQuery, selectorDirId, UnsupportedQuery } from './mango';
import type { MangoQuery } from './mango';

export const ROOT_ID = 'io.cozy.files.root-dir';
export const TRASH_ID = 'io.cozy.files.trash-dir';

/** An item as the sync service describes it (`tree.list` entry or `item.info`). */
export interface ServiceItem {
  id: string;
  path: string;
  name: string;
  type: 'directory' | 'file';
  size?: number;
  dir_id?: string | null;
  rev?: string;
  md5?: string | null;
  mime?: string | null;
  /** Unix seconds (remote updated_at, or the local edit). */
  mtime?: number;
  available?: boolean;
  offline_state?: string;
}

export interface OfflineService {
  /** Children of a folder (files and folders), null when the service does not know the folder. */
  children(dirId: string): Promise<ServiceItem[] | null>;
  /** One item by id or Drive path, null when unknown. */
  item(q: { id?: string; path?: string }): Promise<ServiceItem | null>;
  /** Content of a file, from the service's cache (throws when it is not available on this device). */
  content(item: ServiceItem): Promise<Buffer>;
}

export type Notice = { kind: 'write-refused'; method: string; path: string } | { kind: 'not-available'; name: string };

export interface PlainRequest { method: string; url: string; headers: Record<string, string>; body: string }
export interface PlainResponse { status: number; headers: Record<string, string>; body: Buffer | string }

export interface DriveOfflineDeps {
  space: SpaceHosts;
  /** https://alice-drive.twake.app */
  driveOrigin: string;
  cache: ResponseCache;
  docs: DocsIndex;
  service: OfflineService;
  notice: (n: Notice) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
}

/** Message shown by Drive for a refused write (its alert shows the error's detail or title when it can). */
export const WRITE_REFUSED = 'Hors ligne : action disponible au retour du réseau.';

const JSONAPI = 'application/vnd.api+json';

/** POST requests that only read. */
const READ_POSTS = [/^\/files\/_find$/, /^\/files\/downloads$/, /^\/files\/_all_docs$/, /^\/data\/[^/]+\/_find$/, /^\/data\/[^/]+\/_index$/,
  /^\/data\/[^/]+\/_all_docs$/, /^\/sharings\/drives\/[^/]+\/_find$/, /^\/sharings\/drives\/[^/]+\/downloads$/];

export function isWrite(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false;
  if (m === 'POST' && READ_POSTS.some(r => r.test(pathname))) return false;
  return true;
}

/** Instance requests worth a copy while online (GET, 200). The file tree itself comes from the service offline:
 *  /files answers are only mined for their documents (DocsIndex) and kept as a fallback. */
export function worthKeeping(pathname: string): boolean {
  return /^\/(assets|settings|apps|sharings|permissions|data|public\/avatar|files\/[^/]+\/thumbnails|files\/(io\.cozy\.files\.root-dir|metadata|[0-9a-f-]{16,}$)|registry)/.test(pathname)
    && !/^\/files\/downloads?\//.test(pathname);
}

/** Class of a file from its MIME type (cozy-stack `vfs.ExtractMimeAndClass`). */
export function classOf(mime: string): string {
  switch (mime) {
    case 'application/octet-stream': return 'files';
    case 'application/pdf': return 'pdf';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation': case 'application/vnd.ms-powerpoint':
    case 'application/vnd.oasis.opendocument.presentation': return 'slide';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': case 'application/vnd.ms-excel':
    case 'application/vnd.oasis.opendocument.spreadsheet': return 'spreadsheet';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': case 'application/msword':
    case 'application/vnd.oasis.opendocument.text': return 'text';
    case 'application/zip': case 'application/gzip': case 'application/x-tar': case 'application/x-7z-compressed': return 'zip';
    case 'text/html': case 'text/css': case 'text/xml': return 'code';
    default: return mime.split('/')[0] || 'files';
  }
}

const EXT_MIME: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', mp3: 'audio/mpeg', mp4: 'video/mp4', zip: 'application/zip', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
};
export const mimeOfName = (name: string) => EXT_MIME[(name.split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream';

const iso = (unixS?: number) => (unixS ? new Date(unixS * 1000).toISOString() : undefined);

/** JSON:API resource of an item: the document last seen online when it is the same revision, otherwise that
 *  document (or a new one) updated with what the service knows (name, folder, size, checksum, date). */
export function resourceOf(item: ServiceItem, seen?: FileResource): FileResource {
  const isRoot = item.id === ROOT_ID;
  const attrs: Record<string, unknown> = { ...(seen?.attributes ?? {}) };
  const same = !!seen && !!item.rev && seen.meta?.rev === item.rev;
  attrs.type = item.type;
  attrs.path = isRoot ? '/' : item.path;
  if (!isRoot) { attrs.name = item.name; attrs.dir_id = item.dir_id ?? seen?.attributes.dir_id ?? ROOT_ID; }
  if (!same) {
    const updated = iso(item.mtime);
    if (updated) attrs.updated_at = updated;
    attrs.created_at ??= updated ?? new Date(0).toISOString();
    if (item.type === 'file') {
      const mime = item.mime || (attrs.mime as string | undefined) || mimeOfName(item.name);
      attrs.size = String(item.size ?? 0);
      if (item.md5) attrs.md5sum = item.md5;
      attrs.mime = mime;
      attrs.class = classOf(mime);
      attrs.executable ??= false;
      attrs.encrypted ??= false;
    }
  }
  if (item.type === 'file') attrs.trashed = false;
  const rev = item.rev || seen?.meta?.rev || '1-offline';
  const links: Record<string, string> = { self: `/files/${item.id}` };
  // Thumbnail links stay those of the last online answer (served from the kept copies, else 404).
  if (same && seen?.links) for (const k of ['tiny', 'small', 'medium', 'large']) if (seen.links[k]) links[k] = seen.links[k];
  return {
    type: 'io.cozy.files', id: item.id, attributes: attrs, meta: { rev }, links,
    relationships: isRoot ? {} : { parent: { links: { related: `/files/${attrs.dir_id}` }, data: { id: attrs.dir_id, type: 'io.cozy.files' } },
      ...(seen?.relationships?.referenced_by ? { referenced_by: seen.relationships.referenced_by } : {}) },
  };
}

/** The same document as CouchDB returns it (`/data/io.cozy.files/_all_docs`). */
export function couchDocOf(r: FileResource): Record<string, unknown> {
  return { _id: r.id, _rev: r.meta?.rev, ...r.attributes };
}

/** Flattened document for the Mango evaluator (CouchDB fields: _id, attributes at the top). */
const mangoDoc = (r: FileResource) => ({ _id: r.id, ...r.attributes });

export class DriveOffline {
  /** Download secrets handed out offline (`POST /files/downloads` → `GET /files/downloads/<secret>/<name>`). */
  private secrets = new Map<string, string>();
  readonly stats = { local: 0, kept: 0, refused: 0, missing: 0 };

  constructor(private d: DriveOfflineDeps) {}

  get cache() { return this.d.cache; }
  get docs() { return this.d.docs; }
  /** The Drive application shell was kept online (the window can start offline). */
  hasShell() { return !!this.d.cache.get('GET', `${this.d.driveOrigin}/`); }

  // ------------------------------------------------------------ online: keep copies
  /** Called for every successful online answer of the Drive window to the space or Drive hosts. */
  record(req: PlainRequest, res: { status: number; headers: Headers | Record<string, string> }, body: Buffer) {
    if (res.status !== 200) return;
    const u = new URL(req.url);
    const method = req.method.toUpperCase();
    const ctype = (res.headers instanceof Headers ? res.headers.get('content-type') : res.headers['content-type']) ?? '';
    if (u.origin === this.d.driveOrigin) {
      if (method === 'GET') this.d.cache.put('GET', this.shellKey(u), '', res, body);
      return;
    }
    if (u.origin !== this.d.space.origin) return;
    if (/json/.test(ctype) && /^\/files\//.test(u.pathname)) {
      try { this.d.docs.ingest(JSON.parse(body.toString('utf8'))); } catch { /* not JSON */ }
    }
    if (method === 'GET' && worthKeeping(u.pathname)) this.d.cache.put('GET', u.href, '', res, body);
    else if (method === 'POST' && /^\/(files|data\/[^/]+)\/_find$/.test(u.pathname)) this.d.cache.put('POST', u.href, req.body, res, body);
  }

  /** Key of a Drive host resource: the application routes (no extension) all share the page `/`. */
  private shellKey(u: URL): string {
    const last = u.pathname.split('/').pop() ?? '';
    return u.pathname === '/' || !last.includes('.') ? `${u.origin}/` : u.origin + u.pathname + u.search;
  }

  // ------------------------------------------------------------ offline: answer locally
  async respond(req: PlainRequest): Promise<PlainResponse> {
    const u = new URL(req.url);
    const method = req.method.toUpperCase();
    try {
      if (u.origin === this.d.driveOrigin) {
        const kept = this.d.cache.get('GET', this.shellKey(u));
        if (method === 'GET' && kept) { this.stats.kept++; return { status: kept.status, headers: kept.headers, body: kept.body }; }
        this.stats.missing++;
        return { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'Twake Drive hors ligne : ressource non disponible.' };
      }
      const r = await this.respondApi(method, u, req);
      return { ...r, headers: { ...this.cors(req), ...r.headers } };
    } catch (e) {
      this.d.log('drive-offline-error', { method, path: u.pathname, error: String(e) });
      return { status: 503, headers: { ...this.cors(req), 'content-type': JSONAPI }, body: this.error(503, 'Hors ligne', String((e as Error).message)) };
    }
  }

  private cors(req: PlainRequest): Record<string, string> {
    return { 'access-control-allow-origin': req.headers.origin || this.d.driveOrigin, 'access-control-allow-credentials': 'true', vary: 'Origin' };
  }

  private error(status: number, title: string, detail: string) {
    return JSON.stringify({ errors: [{ status: String(status), title, detail }] });
  }

  private json(body: unknown, type = JSONAPI): PlainResponse {
    this.stats.local++;
    return { status: 200, headers: { 'content-type': type }, body: JSON.stringify(body) };
  }

  private async resource(id: string): Promise<FileResource | null> {
    const it = await this.d.service.item({ id });
    if (it) return resourceOf(it, this.d.docs.get(id));
    // Unknown to the service (trash, another drive…): last online version.
    return this.d.docs.get(id) ?? null;
  }

  private async children(dirId: string): Promise<FileResource[] | null> {
    const kids = await this.d.service.children(dirId);
    if (!kids) return null;
    // Local-only folders of the service (e.g. "Drives partagés") are not part of the Drive tree.
    return kids.filter(k => !k.id.startsWith('local.')).map(k => resourceOf({ ...k, dir_id: k.dir_id ?? dirId }, this.d.docs.get(k.id)));
  }

  private async respondApi(method: string, u: URL, req: PlainRequest): Promise<PlainResponse> {
    const p = u.pathname;
    if (method === 'OPTIONS') {
      this.stats.local++;
      return { status: 204, headers: { 'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || 'authorization, content-type, accept', 'access-control-max-age': '600' }, body: '' };
    }
    if (isWrite(method, p)) {
      this.stats.refused++;
      this.d.notice({ kind: 'write-refused', method, path: p });
      this.d.log('drive-offline-write-refused', { method, path: p });
      return { status: 503, headers: { 'content-type': JSONAPI }, body: this.error(503, WRITE_REFUSED, WRITE_REFUSED) };
    }
    // ---- files
    if (method === 'POST' && p === '/files/_find') return this.find(u, req);
    if (method === 'GET' && p === '/files/metadata') {
      const it = await this.d.service.item({ path: u.searchParams.get('Path') ?? '/' });
      if (!it) return this.notFound();
      return this.json({ data: resourceOf(it, this.d.docs.get(it.id)), links: {} });
    }
    if (method === 'POST' && p === '/files/downloads') return this.downloadLink(u);
    let m = /^\/files\/downloads\/([^/]+)\/[^/]+$/.exec(p);
    if (method === 'GET' && m) {
      const id = this.secrets.get(m[1]);
      return id ? this.content(id, u.searchParams.get('Dl') === '1') : this.notFound();
    }
    m = /^\/files\/download\/([^/]+)$/.exec(p);
    if (method === 'GET' && m) return this.content(decodeURIComponent(m[1]), true);
    if (method === 'GET' && /^\/files\/[^/]+\/thumbnails\//.test(p)) return this.kept(u, req, 404);
    m = /^\/files\/([^/_][^/]*)$/.exec(p);
    if (method === 'GET' && m) return this.file(decodeURIComponent(m[1]), u, req);
    // ---- data API on io.cozy.files
    if (p === '/data/io.cozy.files/_all_docs') return this.allDocs(u, method === 'POST' ? req.body : '');
    if (method === 'POST' && /^\/data\/[^/]+\/_index$/.test(p)) {
      return this.json({ result: 'exists', id: '_design/offline', name: 'offline' }, 'application/json');
    }
    // ---- everything else: the copy kept online, or an error Drive reports as usual.
    return this.kept(u, req, 503);
  }

  private notFound(): PlainResponse {
    this.stats.missing++;
    return { status: 404, headers: { 'content-type': JSONAPI }, body: this.error(404, 'Not Found', 'not found') };
  }

  private kept(u: URL, req: PlainRequest, otherwise: number): PlainResponse {
    const k = this.d.cache.get(req.method.toUpperCase(), u.href, req.method.toUpperCase() === 'POST' ? req.body : '');
    if (k) { this.stats.kept++; return { status: k.status, headers: k.headers, body: k.body }; }
    this.stats.missing++;
    // Empty CouchDB answers for the data API (banners, settings documents…): Drive treats them as "nothing yet".
    if (u.pathname.startsWith('/data/') && req.method.toUpperCase() === 'GET' && otherwise === 503) {
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ total_rows: 0, offset: 0, rows: [] }) };
    }
    return { status: otherwise, headers: { 'content-type': JSONAPI }, body: this.error(otherwise, 'Hors ligne', 'Non disponible hors ligne') };
  }

  private async file(id: string, u: URL, req: PlainRequest): Promise<PlainResponse> {
    const r = await this.resource(id);
    if (!r) return this.kept(u, req, 404);
    if (r.attributes.type !== 'directory') return this.json({ data: r, links: {} });
    const kids = (await this.children(id)) ?? [];
    const shown = kids.slice(0, 100);
    r.relationships = { ...r.relationships, contents: { links: { self: `/files/${id}/relationships/contents` }, meta: { count: kids.length },
      data: shown.map(k => ({ id: k.id, type: 'io.cozy.files' })) } };
    return this.json({ data: r, links: {}, included: shown });
  }

  private async find(u: URL, req: PlainRequest): Promise<PlainResponse> {
    let q: MangoQuery;
    try { q = JSON.parse(req.body || '{}'); } catch { return { status: 400, headers: { 'content-type': JSONAPI }, body: this.error(400, 'Bad Request', 'invalid JSON') }; }
    const dirId = selectorDirId(q.selector);
    if (dirId) {
      const kids = await this.children(dirId);
      if (kids) {
        try {
          const byId = new Map(kids.map(k => [k.id, k]));
          const res = runQuery(kids.map(mangoDoc), q);
          const data = res.docs.map(d => byId.get(d._id as string)!);
          const skip = q.skip ?? 0;
          const more = skip + data.length < res.total;
          return this.json({ data, links: more ? { next: '/files/_find' } : {}, meta: { count: res.total } });
        } catch (e) {
          if (!(e instanceof UnsupportedQuery)) throw e;
          this.d.log('drive-offline-unsupported', { selector: q.selector, error: e.message });
        }
      }
    }
    // Other queries (favourites, recent files…): the answer kept online, else an empty list.
    const k = this.d.cache.get('POST', u.href, req.body);
    if (k) { this.stats.kept++; return { status: k.status, headers: k.headers, body: k.body }; }
    return this.json({ data: [], links: {}, meta: { count: 0 } });
  }

  private async allDocs(u: URL, body: string): Promise<PlainResponse> {
    let keys: unknown = null;
    try { keys = u.searchParams.has('keys') ? JSON.parse(u.searchParams.get('keys')!) : body ? JSON.parse(body).keys : null; } catch { keys = null; }
    // Without keys (the search reads every document): the answer kept online, if any.
    if (!Array.isArray(keys)) return this.kept(u, { method: body ? 'POST' : 'GET', url: u.href, headers: {}, body }, 503);
    const rows = [];
    for (const id of keys as string[]) {
      const r = await this.resource(id);
      rows.push(r ? { id, key: id, value: { rev: r.meta?.rev }, doc: couchDocOf(r) } : { key: id, error: 'not_found' });
    }
    return this.json({ total_rows: rows.length, offset: null, rows }, 'application/json');
  }

  private async downloadLink(u: URL): Promise<PlainResponse> {
    const id = u.searchParams.get('Id');
    const it = id ? await this.d.service.item({ id }) : await this.d.service.item({ path: u.searchParams.get('Path') ?? '' });
    if (!it || it.type !== 'file') return this.notFound();
    const secret = crypto.randomBytes(8).toString('hex');
    this.secrets.set(secret, it.id);
    const r = resourceOf(it, this.d.docs.get(it.id));
    return this.json({ data: r, links: { related: `/files/downloads/${secret}/${encodeURIComponent(it.name)}` } });
  }

  private async content(id: string, attachment: boolean): Promise<PlainResponse> {
    const it = await this.d.service.item({ id });
    if (!it || it.type !== 'file') return this.notFound();
    if (it.available === false) {
      this.stats.missing++;
      this.d.notice({ kind: 'not-available', name: it.name });
      return { status: 503, headers: { 'content-type': JSONAPI }, body: this.error(503, 'Hors ligne', `« ${it.name} » n'est pas disponible hors ligne.`) };
    }
    let data: Buffer;
    try { data = await this.d.service.content(it); }
    catch (e) {
      this.stats.missing++;
      this.d.notice({ kind: 'not-available', name: it.name });
      this.d.log('drive-offline-content-failed', { id, error: String(e) });
      return { status: 503, headers: { 'content-type': JSONAPI }, body: this.error(503, 'Hors ligne', `« ${it.name} » n'est pas disponible hors ligne.`) };
    }
    this.stats.local++;
    this.d.log('drive-offline-content', { id, bytes: data.length });
    const mime = it.mime || mimeOfName(it.name);
    return { status: 200, headers: { 'content-type': mime, 'content-length': String(data.length),
      'content-disposition': `${attachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(it.name)}` }, body: data };
  }
}
