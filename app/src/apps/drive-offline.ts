// Offline answers for the Twake Drive window (lot 8; option C of ADR 018, applications-pwa.md § 5).
// The Drive web app is used unmodified: its requests to the platform are intercepted by the window's session
// (windows.ts). Online they go to the server and the useful answers are kept (`record`); offline `respond` builds
// them from:
//   - the sync service (JSON-RPC): folder children (`tree.list`), one item (`item.info`), the views that are not a
//     folder (`files.query`: recent files, favourites, items with references such as sharings), contents through the
//     Drive mount (what the service has in its cache: same rule as the file explorer), streamed, with HTTP ranges;
//   - the documents last seen online (DocsIndex), for the attributes the service does not keep;
//   - the responses kept online (ResponseCache): application shell, settings, sharings, thumbnails…
// Writes (lot 8, step 2): creating a folder, uploading a file or a new version, renaming, moving and deleting (to the
// Twake trash) are done offline as operations in the Twake Drive folder (the mount), exactly like the same actions in
// the file explorer: the service records them, gives temporary ids (`tmp-…`) to new items and sends them when the
// network is back (single sender, ADR 016). The answer is the item as the service then describes it. Every other
// write (sharing, restoring from the trash, copies…) is refused with a JSON:API error and a notice. Uploads are
// streamed to the Twake Drive folder (no copy of the content in memory, no size limit).
// Thumbnails: the server's ones kept online, else made from the content on this device (images).
// No Electron import here: unit-tested with fake service and requests (tests/unit/apps.test.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
  /** Path in the Twake Drive folder (local names), from `item.info`. */
  local_path?: string | null;
  /** `cozyMetadata.favorite` of the server document (twake-sync since 2026-12-16; absent: unknown). */
  favorite?: boolean;
  /** `referenced_by` of the server document (sharings, applications…; absent: unknown). */
  referenced_by?: { type: string; id: string }[];
}

/** The views of Twake Drive that are not a folder, as the service lists them (`files.query`). */
export interface ServiceQuery { view: 'recent' | 'favorites' | 'referenced'; limit?: number; offset?: number; ref_type?: string }

/** Content of a file on this device: its size, and its bytes from `start` to `end` (inclusive), streamed. */
export interface ContentSource { size: number; read(start: number, end: number): Readable }

/** A content held in memory (tests). */
export const bufferSource = (b: Buffer): ContentSource => ({ size: b.length, read: (start, end) => Readable.from([b.subarray(start, end + 1)]) });

/** A content read from a file (the Twake Drive folder), never loaded whole in memory. */
export async function fileSource(p: string): Promise<ContentSource> {
  const st = await fs.promises.stat(p);
  if (!st.isFile()) throw fsError('EISDIR', 'not a file');
  return { size: st.size, read: (start, end) => fs.createReadStream(p, { start, end, highWaterMark: 1 << 20 }) };
}

export interface OfflineService {
  /** Children of a folder (files and folders), null when the service does not know the folder. */
  children(dirId: string): Promise<ServiceItem[] | null>;
  /** One item by id, Drive path or path in the Twake Drive folder, null when unknown. */
  item(q: { id?: string; path?: string; local_path?: string; settle?: boolean }): Promise<ServiceItem | null>;
  /** Content of a file, from the service's cache (throws when it is not available on this device). */
  content(item: ServiceItem): Promise<ContentSource>;
  /** Recent files, favourites, items with references (`files.query`); null when the service cannot answer (not
   *  connected, or a service without this method). */
  query?(q: ServiceQuery): Promise<ServiceItem[] | null>;
  /** Sharings kept by the service (P6 b: `sharings.list`), as the platform lists them; null when it cannot answer (not
   *  connected, never read them, or a service without this method). */
  sharings?(filter: 'all' | 'drives'): Promise<SharingResource[] | null>;
  /** One sharing kept by the service (`sharings.get`), null when unknown. */
  sharing?(id: string): Promise<SharingResource | null>;
  /** Names of the whole tree and texts indexed on this device (`search.query`, ADR 028), best first; null when the
   *  service cannot answer (not connected, or a service without the index). */
  /** `from`: snippets for the results from that rank on only (the earlier pages are not shown). */
  search?(q: string, limit: number, from?: number): Promise<ServiceSearchHit[] | null>;
}

/** A result of the service's search: the item, and for a match in its text, the fragment (`hl`: a matched word). */
export interface ServiceSearchHit extends ServiceItem {
  match?: 'name' | 'content' | 'both';
  snippet?: { text: string; hl: boolean }[];
}

/** A sharing as the platform lists it (JSON:API object of io.cozy.sharings). */
export interface SharingResource { type: string; id: string; attributes: Record<string, unknown>; meta?: { rev?: string }; links?: Record<string, string>; relationships?: Record<string, unknown> }

/** Operations in the Twake Drive folder (the mount: FUSE, Cloud Files…), absolute local paths. Errors carry the
 *  system `code` (EEXIST, EACCES…). */
export interface LocalFiles {
  mkdir(p: string): Promise<void>;
  /** Rename and/or move; fails with EEXIST when `to` is another existing item (never replaces it). */
  rename(from: string, to: string): Promise<void>;
  /** Deletion, to the Twake trash (a folder with its contents: one trash of the folder, like `rm -r`). */
  remove(p: string): Promise<void>;
  /** Writes a file: a new one (`exclusive`, EEXIST if the name is taken) or a new version of an existing one. The
   *  content is streamed; size and md5 of the bytes written are returned. */
  write(p: string, data: Buffer | Readable, exclusive: boolean): Promise<{ size: number; md5: string }>;
}

/** The Drive window's writes as plain file operations in the Twake Drive folder (the mount): the same code path as
 *  the file explorer (the service queues them and sends them at network return; ADR 016 and 018). Paths outside the
 *  folder are refused. */
export function mountFiles(mountPoint: () => string): LocalFiles {
  const inMount = (p: string) => {
    const mp = nodePath.resolve(mountPoint());
    const r = nodePath.resolve(p);
    if (r === mp || !r.startsWith(mp + nodePath.sep)) throw fsError('EACCES', 'outside the Twake Drive folder');
    return r;
  };
  return {
    mkdir: async p => { await fs.promises.mkdir(inMount(p)); },
    rename: async (from, to) => {
      const [a, b] = [inMount(from), inMount(to)];
      // Never replace an existing item (a rename onto a file is an "atomic save" for the service). The same item under
      // another case (case-insensitive systems) is not "another item".
      const there = await fs.promises.lstat(b).catch(() => null);
      if (there) {
        const src = await fs.promises.lstat(a);
        if (there.ino !== src.ino || there.dev !== src.dev) throw fsError('EEXIST', 'name taken');
      }
      await fs.promises.rename(a, b);
    },
    remove: async p => { await fs.promises.rm(inMount(p), { recursive: true }); },
    write: async (p, data, exclusive) => {
      const target = inMount(p);
      // Opened first: a name already taken fails before any byte of the body is read.
      const fh = await fs.promises.open(target, exclusive ? 'wx' : 'w');
      const hash = crypto.createHash('md5');
      let size = 0;
      const count = new Transform({ transform(chunk: Buffer, _e, cb) { hash.update(chunk); size += chunk.length; cb(null, chunk); } });
      try {
        await pipeline(Buffer.isBuffer(data) ? Readable.from([data]) : data, count, fh.createWriteStream({ highWaterMark: 1 << 20 }));
      } catch (e) {
        await fh.close().catch(() => {});
        // A new file cut short (the page went away, disk full…) is not left half written.
        if (exclusive) await fs.promises.rm(target, { force: true }).catch(() => {});
        throw e;
      }
      return { size, md5: hash.digest('base64') };
    },
  };
}

export type WriteAction = 'mkdir' | 'upload' | 'update' | 'rename' | 'move' | 'trash';

export type Notice = { kind: 'write-refused'; method: string; path: string } | { kind: 'not-available'; name: string }
  | { kind: 'written'; action: WriteAction; name: string } | { kind: 'write-failed'; action: WriteAction; name: string; status: number };

export interface PlainRequest {
  method: string; url: string; headers: Record<string, string>; body: string;
  /** The body as bytes. */
  raw?: Buffer;
  /** The body as a stream (uploads: never held whole in memory). */
  stream?: Readable;
}
export interface PlainResponse { status: number; headers: Record<string, string>; body: Buffer | string | Readable }

export interface DriveOfflineDeps {
  space: SpaceHosts;
  /** https://alice-drive.twake.app */
  driveOrigin: string;
  cache: ResponseCache;
  docs: DocsIndex;
  service: OfflineService;
  /** Writes in the Twake Drive folder; absent: every write is refused (read-only). */
  files?: LocalFiles;
  /** A JPEG thumbnail at most `width` pixels wide of an image of the Twake Drive folder, null when it cannot be made.
   *  Absent: only the thumbnails kept online are shown. */
  thumbnail?: (localPath: string, width: number) => Promise<Buffer | null>;
  notice: (n: Notice) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
}

/** Message shown by Drive for a refused write (its alert shows the error's detail or title when it can). */
export const WRITE_REFUSED = 'Hors ligne : action disponible au retour du réseau.';

/** Flags set in the Drive page served offline: `cozy.search.stack.enabled` makes Drive search with `/files/search`
 *  (answered from the index of this device) instead of reading every document (Drive 1.114). */
export const OFFLINE_FLAGS: Record<string, unknown> = { 'cozy.search.stack.enabled': true };

/** Results the service's search gives at most (`search.query` limit). */
const SEARCH_MAX = 200;

/** Opaque cursor of the offline search: the offset of the next page. */
export const searchCursor = (offset: number) => Buffer.from(JSON.stringify(['offline', offset])).toString('base64url');
export function searchCursorOffset(c: string): number | null {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    return Array.isArray(v) && v[0] === 'offline' && Number.isInteger(v[1]) && v[1] >= 0 ? v[1] : null;
  } catch { return null; }
}

/** `meta.highlights` entry of the platform from the service's fragment: the plain text, and each matched word as
 *  `[start, length]` in UTF-16 code units (JavaScript string lengths). */
export function highlightOf(snippet: { text: string; hl: boolean }[]): { field: 'content'; text: string; ranges: [number, number][] } {
  let text = '';
  const ranges: [number, number][] = [];
  for (const part of snippet) {
    if (part.hl && part.text.length) ranges.push([text.length, part.text.length]);
    text += part.text;
  }
  return { field: 'content', text, ranges };
}

/** The application page with `flags` added to the flags of its `data-cozy` attribute (HTML-escaped JSON made by
 *  cozy-stack; cozy-flags reads it at start). Unchanged when the page has no such attribute. */
export function withFlags(html: string, flags: Record<string, unknown>): string {
  return html.replace(/data-cozy="([^"]*)"/, (whole, attr: string) => {
    const unescaped = attr.replace(/&(#(\d+)|#x([0-9a-f]+)|quot|amp|lt|gt|apos);/gi, (_e, _x, dec, hex, name) =>
      dec ? String.fromCharCode(Number(dec)) : hex ? String.fromCharCode(parseInt(hex, 16))
        : ({ quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" } as Record<string, string>)[String(name).toLowerCase()]);
    let data: { flags?: Record<string, unknown> };
    try { data = JSON.parse(unescaped); } catch { return whole; }
    if (!data || typeof data !== 'object') return whole;
    data.flags = { ...(data.flags ?? {}), ...flags };
    const escaped = JSON.stringify(data).replace(/[&<>"'+]/g, c => `&#${c.charCodeAt(0)};`);
    return `data-cozy="${escaped}"`;
  });
}

/** `/files/<segment>` routes that are not items (or not writable as items). */
const RESERVED = new Set(['', 'trash', 'metadata', 'downloads', 'download', 'archive', 'upload', 'search', '_find', '_changes', '_all_docs',
  'fsck', 'shared-drives', ROOT_ID, TRASH_ID]);

/** Attributes of a PATCH done offline (name, dir_id), or that a PATCH does not change: the platform ignores them, and
 *  cozy-client sends them back as it holds them (normalized document: `attributes`, `meta`, `links`… nested). */
const PATCH_KEYS = new Set(['name', 'dir_id', '_id', 'id', '_rev', '_type', 'type', 'path', 'updated_at', 'created_at', 'attributes', 'meta',
  'links', 'relationships', 'size', 'md5sum', 'mime', 'class', 'trashed', 'encrypted', 'restore_path']);

/** JSON with sorted keys (comparison of documents). */
const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, (x as Record<string, unknown>)[k]])) : x)) ?? 'undefined';

/** Answer of the platform to an error of the local operation (codes of the file system). */
export function statusOfFsError(e: unknown): { status: number; title: string; detail: string } {
  const code = (e as NodeJS.ErrnoException)?.code ?? '';
  switch (code) {
    case 'EEXIST': case 'ENOTEMPTY': return { status: 409, title: 'Conflict', detail: 'Un élément porte déjà ce nom.' };
    case 'EACCES': case 'EPERM': case 'EROFS': return { status: 403, title: 'Forbidden', detail: 'Hors ligne : modification non autorisée ici (lecture seule).' };
    case 'ENOENT': return { status: 404, title: 'Not Found', detail: 'Élément introuvable.' };
    case 'EINVAL': case 'ENAMETOOLONG': case 'ENOTDIR': case 'EISDIR': return { status: 422, title: 'Unprocessable Entity', detail: 'Nom ou destination invalide.' };
    case 'ENOSPC': case 'EDQUOT': return { status: 413, title: 'Request Entity Too Large', detail: 'Espace disque insuffisant sur cet ordinateur.' };
    default: return { status: 503, title: 'Hors ligne', detail: `Hors ligne : l'opération a échoué (${code || String((e as Error)?.message ?? e)}).` };
  }
}

/** A name Drive may give to a new or renamed item (cozy-stack refuses the same ones; `\` is a separator on Windows). */
export function validName(name: string | null | undefined): name is string {
  return !!name && name !== '.' && name !== '..' && !/[/\0]/.test(name) && !(nodePath.sep === '\\' && name.includes('\\'));
}

const fsError = (code: string, message: string) => Object.assign(new Error(message), { code });

const JSONAPI = 'application/vnd.api+json';

/** POST requests that only read. */
const READ_POSTS = [/^\/files\/_find$/, /^\/files\/search$/, /^\/files\/downloads$/, /^\/files\/_all_docs$/, /^\/data\/[^/]+\/_find$/, /^\/data\/[^/]+\/_index$/,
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

/** One byte range of a `Range` header (`bytes=a-b`, `bytes=a-`, `bytes=-n`), inclusive bounds, for a content of
 *  `size` bytes: null without a usable single range (whole content), 'invalid' when it cannot be satisfied (416). */
export function parseRange(h: string | undefined, size: number): [number, number] | null | 'invalid' {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(h ?? '');
  if (!m || (!m[1] && !m[2])) return null; // absent, several ranges or another unit: the whole content
  if (!m[1]) {
    const n = Number(m[2]);
    if (!n) return 'invalid';
    return size ? [Math.max(0, size - n), size - 1] : 'invalid';
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || end < start) return 'invalid';
  return [start, end];
}

const iso = (unixS?: number) => (unixS ? new Date(unixS * 1000).toISOString() : undefined);

/** JSON:API resource of an item: the document last seen online when it is the same revision, otherwise that
 *  document (or a new one) updated with what the service knows (name, folder, size, checksum, date). `kept`: whether
 *  the copy of a thumbnail link of the platform was kept online (absent: assumed). */
export function resourceOf(item: ServiceItem, seen?: FileResource, kept?: (link: string) => boolean): FileResource {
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
  // Favourite and references: the service follows them in the changes feed (fresher than the last online answer).
  if (item.favorite !== undefined) {
    const cm = { ...((attrs.cozyMetadata as Record<string, unknown> | undefined) ?? {}) };
    if (item.favorite) cm.favorite = true; else delete cm.favorite;
    attrs.cozyMetadata = cm;
  }
  let refs = seen?.relationships?.referenced_by;
  if (item.referenced_by !== undefined) {
    if (item.referenced_by.length) attrs.referenced_by = item.referenced_by; else delete attrs.referenced_by;
    refs = item.referenced_by.length ? { links: { self: `/files/${item.id}/relationships/references` }, data: item.referenced_by } : undefined;
  }
  const rev = item.rev || seen?.meta?.rev || '1-offline';
  const links: Record<string, string> = { self: `/files/${item.id}` };
  // Thumbnails: those of the last online answer for the same revision, when their copy was kept (`kept`; a link
  // without its copy would show an empty image instead of the icon of the type), else made on this device from the
  // content, for an image available offline (THUMB_FORMATS, `local` instead of the secret).
  if (same && seen?.links) for (const k of THUMB_FORMATS) if (seen.links[k] && (!kept || kept(seen.links[k]))) links[k] = seen.links[k];
  if (item.type === 'file' && LOCAL_THUMB_MIME.test(String(attrs.mime ?? '')) && (item.available === true || item.offline_state === 'up_to_date')) {
    for (const k of THUMB_FORMATS) links[k] ??= `/files/${item.id}/thumbnails/local-${encodeURIComponent(rev)}/${k}`;
  }
  return {
    type: 'io.cozy.files', id: item.id, attributes: attrs, meta: { rev }, links,
    relationships: isRoot ? {} : { parent: { links: { related: `/files/${attrs.dir_id}` }, data: { id: attrs.dir_id, type: 'io.cozy.files' } },
      ...(refs ? { referenced_by: refs } : {}) },
  };
}

/** Thumbnail formats of the platform and their width (pixels, at most: the image keeps its proportions). */
export const THUMB_FORMATS = ['tiny', 'small', 'medium', 'large'] as const;
const THUMB_WIDTH: Record<string, number> = { tiny: 96, small: 640, medium: 1280, large: 1920 };
/** Images whose thumbnail can be made on this device (decoders available on every OS). */
const LOCAL_THUMB_MIME = /^image\/(jpeg|png)$/;
/** Larger images are not decoded for a thumbnail. */
const LOCAL_THUMB_MAX_BYTES = 50 * 1024 * 1024;

/** Fields a selector tests (dotted paths, through `$and`, `$or`, `$not`…). */
function selectorFields(sel: unknown, prefix = '', out = new Set<string>()): Set<string> {
  if (Array.isArray(sel)) { for (const s of sel) selectorFields(s, prefix, out); return out; }
  if (!sel || typeof sel !== 'object') return out;
  for (const [k, v] of Object.entries(sel as Record<string, unknown>)) {
    if (k.startsWith('$')) { if (k !== '$elemMatch' && k !== '$allMatch') selectorFields(v, prefix, out); continue; }
    const f = prefix ? `${prefix}.${k}` : k;
    out.add(f);
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some(x => !x.startsWith('$'))) selectorFields(v, f, out);
  }
  return out;
}

/** The view of the service whose items are candidates for a `_find` that is not a folder listing: favourites
 *  (`cozyMetadata.favorite`), references (`referenced_by`, of one type when the query says it), recent files (by
 *  `updated_at`, files only). Null: no view covers it (kept answer, else an empty list). */
export function viewOfQuery(q: MangoQuery): Omit<ServiceQuery, 'limit' | 'offset'> | null {
  const fields = selectorFields(q.selector ?? {});
  if (fields.has('cozyMetadata.favorite')) return { view: 'favorites' };
  if (fields.has('referenced_by')) {
    const r = (q.selector as Record<string, unknown>).referenced_by as Record<string, unknown> | undefined;
    const em = r?.$elemMatch as Record<string, unknown> | undefined;
    return { view: 'referenced', ...(typeof em?.type === 'string' ? { ref_type: em.type } : {}) };
  }
  const sorted = (q.sort ?? []).some(s => (typeof s === 'string' ? s : Object.keys(s)[0]) === 'updated_at');
  const type = (q.selector as Record<string, unknown> | undefined)?.type;
  if ((sorted || fields.has('updated_at')) && (type === undefined || type === 'file') && [...fields].every(f => RECENT_FIELDS.has(f))) return { view: 'recent' };
  return null;
}
/** Fields a recent-files query may test (Drive: `updated_at`, `type`, `trashed`, `dir_id` not in the trash). */
const RECENT_FIELDS = new Set(['updated_at', 'type', 'trashed', 'dir_id', '_id', 'class', 'mime', 'name']);

/** The same document as CouchDB returns it (`/data/io.cozy.files/_all_docs`). */
export function couchDocOf(r: FileResource): Record<string, unknown> {
  return { _id: r.id, _rev: r.meta?.rev, ...r.attributes };
}

/** Flattened document for the Mango evaluator (CouchDB fields: _id, attributes at the top). */
const mangoDoc = (r: FileResource) => ({ _id: r.id, ...r.attributes });

export class DriveOffline {
  /** Download secrets handed out offline (`POST /files/downloads` → `GET /files/downloads/<secret>/<name>`). */
  private secrets = new Map<string, string>();
  /** Folder listings kept a few seconds: Drive asks for the same folder several times in a row (the folder document,
   *  its folders, then one request per page of 100 files as the user scrolls), and `tree.list` of a folder of
   *  10 000 files costs about 0.25 s with its JSON (tests/perf: scrolling to the end took 28 s, one listing per
   *  page). Emptied by every write of the window; changes made meanwhile in the file manager show after the delay. */
  private listings = new Map<string, { at: number; kids: FileResource[] }>();
  static readonly LISTING_TTL_MS = 10_000;
  readonly stats = { local: 0, kept: 0, refused: 0, missing: 0, written: 0, writeErrors: 0 };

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
        // Files of the application prefetched from its package have no query string (`?<build hash>` on styles).
        const kept = this.d.cache.get('GET', this.shellKey(u)) ?? (u.search ? this.d.cache.get('GET', u.origin + u.pathname) : null);
        if (method === 'GET' && kept) {
          this.stats.kept++;
          // The application page: its search goes to `/files/search`, answered here from the index of this device.
          const body = (kept.headers['content-type'] ?? '').startsWith('text/html')
            ? Buffer.from(withFlags(kept.body.toString('utf8'), OFFLINE_FLAGS)) : kept.body;
          return { status: kept.status, headers: kept.headers, body };
        }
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

  /** The resource of a service item, with the last online version of its document and the thumbnails at hand. */
  private res(item: ServiceItem): FileResource {
    return resourceOf(item, this.d.docs.get(item.id), link => this.d.cache.has('GET', this.d.space.origin + link));
  }

  private async resource(id: string): Promise<FileResource | null> {
    const it = await this.d.service.item({ id });
    if (it) return this.res(it);
    // Unknown to the service (trash, another drive…): last online version.
    return this.d.docs.get(id) ?? null;
  }

  private async children(dirId: string): Promise<FileResource[] | null> {
    const hit = this.listings.get(dirId);
    if (hit && Date.now() - hit.at < DriveOffline.LISTING_TTL_MS) return hit.kids;
    const kids = await this.d.service.children(dirId);
    if (!kids) return null;
    // Local-only folders of the service (e.g. "Drives partagés") are not part of the Drive tree.
    const res = kids.filter(k => !k.id.startsWith('local.')).map(k => this.res({ ...k, dir_id: k.dir_id ?? dirId }));
    if (this.listings.size >= 20) this.listings.clear();
    this.listings.set(dirId, { at: Date.now(), kids: res });
    return res;
  }

  private async respondApi(method: string, u: URL, req: PlainRequest): Promise<PlainResponse> {
    const p = u.pathname;
    if (method === 'OPTIONS') {
      this.stats.local++;
      return { status: 204, headers: { 'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || 'authorization, content-type, accept', 'access-control-max-age': '600' }, body: '' };
    }
    if (isWrite(method, p)) {
      this.listings.clear();
      const w = this.d.files ? await this.write(method, u, req) : null;
      if (w) return w;
      this.stats.refused++;
      this.d.notice({ kind: 'write-refused', method, path: p });
      this.d.log('drive-offline-write-refused', { method, path: p });
      return { status: 503, headers: { 'content-type': JSONAPI }, body: this.error(503, WRITE_REFUSED, WRITE_REFUSED) };
    }
    // ---- files
    if (method === 'POST' && p === '/files/_find') return this.find(u, req);
    if (method === 'POST' && p === '/files/search') return this.search(u, req);
    if (method === 'GET' && p === '/files/metadata') {
      const it = await this.d.service.item({ path: u.searchParams.get('Path') ?? '/' });
      if (!it) return this.notFound();
      return this.json({ data: this.res(it), links: {} });
    }
    if (method === 'POST' && p === '/files/downloads') return this.downloadLink(u);
    if (method === 'POST' && p === '/files/_all_docs') {
      // Several items at once (cozy-client's getAll), JSON:API; unknown ids are left out, like the platform.
      let keys: unknown;
      try { keys = JSON.parse(req.body || '{}').keys; } catch { keys = null; }
      if (!Array.isArray(keys)) return { status: 400, headers: { 'content-type': JSONAPI }, body: this.error(400, 'Bad Request', 'keys expected') };
      const data = [];
      for (const id of keys) { const r = typeof id === 'string' ? await this.resource(id) : null; if (r) data.push(r); }
      return this.json({ data, meta: { count: data.length } }, 'application/json');
    }
    let m = /^\/files\/downloads\/([^/]+)\/[^/]+$/.exec(p);
    if ((method === 'GET' || method === 'HEAD') && m) {
      const id = this.secrets.get(m[1]);
      return id ? this.content(id, u.searchParams.get('Dl') === '1', req) : this.notFound();
    }
    m = /^\/files\/download\/([^/]+)$/.exec(p);
    if ((method === 'GET' || method === 'HEAD') && m) return this.content(decodeURIComponent(m[1]), true, req);
    m = /^\/files\/([^/]+)\/thumbnails\/[^/]+\/([a-z]+)$/.exec(p);
    if (method === 'GET' && m) return this.thumbnail(decodeURIComponent(m[1]), m[2], u, req);
    m = /^\/files\/([^/_][^/]*)$/.exec(p);
    if (method === 'GET' && m) return this.file(decodeURIComponent(m[1]), u, req);
    // ---- sharings (P6 b): kept by the service (members, rules, rights), fresher than the last online answer.
    if (method === 'GET' && p.startsWith('/sharings/')) {
      const r = await this.sharings(u);
      if (r) return r;
    }
    // ---- data API on io.cozy.files
    if (p === '/data/io.cozy.files/_all_docs') return this.allDocs(u, method === 'POST' ? req.body : '');
    if (method === 'POST' && /^\/data\/[^/]+\/_index$/.test(p)) {
      return this.json({ result: 'exists', id: '_design/offline', name: 'offline' }, 'application/json');
    }
    // ---- everything else: the copy kept online, or an error Drive reports as usual.
    return this.kept(u, req, 503);
  }

  /** « Partagés avec moi / par moi » and the sharing badges of the items: `GET /sharings/doctype/io.cozy.files`
   *  (the sharings with their rules and members, Drive asks without the shared documents), `GET /sharings/drives`,
   *  `GET /sharings/:id`, answered from the sharings the service keeps. Null: the kept answer (or the service cannot
   *  tell). The list of shared documents (`shared_docs=true`) is not kept by the service: kept answer first. */
  private async sharings(u: URL): Promise<PlainResponse | null> {
    const p = u.pathname;
    const svc = this.d.service;
    if (p === '/sharings/doctype/io.cozy.files' || p === '/sharings/drives') {
      const all = p === '/sharings/doctype/io.cozy.files';
      if (all && u.searchParams.get('shared_docs') !== 'false' && this.d.cache.get('GET', u.href)) return null;
      const list = svc.sharings ? await svc.sharings(all ? 'all' : 'drives') : null;
      if (!list) return null;
      this.d.log('drive-offline-sharings', { route: p, count: list.length });
      return this.json({ data: list, meta: { count: list.length } });
    }
    const m = /^\/sharings\/([0-9a-f]{16,})$/.exec(p);
    if (m && svc.sharing) {
      const s = await svc.sharing(m[1]);
      if (s) return this.json({ data: s });
      if (!this.d.cache.get('GET', u.href)) return this.notFound();
    }
    return null;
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
    // Recent files, favourites, references (Drive's views that are not a folder): candidates from the service, then
    // the same Mango evaluation (the query's own filters, sort and page).
    const view = viewOfQuery(q);
    if (view && this.d.service.query) {
      const skip = q.skip ?? 0;
      const want = skip + (q.limit ?? 25);
      // Recent files: the service gives them in the query's order, one more than the page tells if there is a next one.
      const ask: ServiceQuery = view.view === 'recent' ? { ...view, limit: want + 1 } : { ...view, limit: 1000 };
      const items = await this.d.service.query(ask);
      if (items) {
        try {
          const cands = items.filter(k => !k.id.startsWith('local.')).map(k => this.res(k));
          const byId = new Map(cands.map(k => [k.id, k]));
          const res = runQuery(cands.map(mangoDoc), q);
          const data = res.docs.map(d => byId.get(d._id as string)!);
          const more = skip + data.length < res.total || (view.view === 'recent' && items.length > want);
          this.d.log('drive-offline-view', { view: view.view, candidates: items.length, returned: data.length });
          return this.json({ data, links: more ? { next: '/files/_find' } : {}, meta: { count: view.view === 'recent' ? Math.max(res.total, skip + data.length) : res.total } });
        } catch (e) {
          if (!(e instanceof UnsupportedQuery)) throw e;
          this.d.log('drive-offline-unsupported', { selector: q.selector, error: e.message });
        }
      }
    }
    // Other queries: the answer kept online, else an empty list.
    const k = this.d.cache.get('POST', u.href, req.body);
    if (k) { this.stats.kept++; return { status: k.status, headers: k.headers, body: k.body }; }
    return this.json({ data: [], links: {}, meta: { count: 0 } });
  }

  /** `POST /files/search` (cozy-stack `docs/files.md`): names of the whole tree and texts indexed on this device,
   *  answered by the service's index; same shape as the platform's answer (JSON:API, `meta.highlights` of a match in
   *  the text with `[start, length]` ranges in UTF-16 code units, `links.next` with an opaque cursor). */
  private async search(u: URL, req: PlainRequest): Promise<PlainResponse> {
    const bad = (detail: string) => ({ status: 400, headers: { 'content-type': JSONAPI }, body: this.error(400, 'Bad Request', detail) });
    let q: unknown;
    try { q = JSON.parse(req.body || '{}').q; } catch { q = null; }
    if (typeof q !== 'string' || q.length < 1 || q.length > 256) return bad('q: 1 to 256 characters');
    const lim = u.searchParams.get('page[limit]');
    const limit = lim === null ? 20 : Number(lim);
    if (!Number.isInteger(limit) || limit < 1) return bad('page[limit]: a positive integer');
    const pageLimit = Math.min(limit, 100);
    const cursor = u.searchParams.get('page[cursor]');
    const offset = cursor === null ? 0 : searchCursorOffset(cursor);
    if (offset === null) return bad('page[cursor]: invalid');
    // One more than the page tells whether there is a next one, plus a few for the local-only folders left out; the
    // service gives at most 200 results.
    const want = Math.min(offset + pageLimit + 1 + 8, SEARCH_MAX);
    const hits = this.d.service.search && offset < SEARCH_MAX ? await this.d.service.search(q, want, offset) : null;
    if (!hits) {
      this.d.log('drive-offline-search', { q: q.length, error: 'no index' });
      return { status: 503, headers: { 'content-type': JSONAPI }, body: this.error(503, 'Service Unavailable', 'Recherche indisponible hors ligne.') };
    }
    const usable = hits.filter(h => !h.id.startsWith('local.'));
    const page = usable.slice(offset, offset + pageLimit);
    const data = page.map(h => {
      const { snippet, match: _m, ...item } = h;
      const r = this.res(item);
      const highlights = snippet?.length ? [highlightOf(snippet)] : null;
      return { ...r, meta: { ...(r.meta ?? {}), ...(highlights ? { highlights } : {}) } };
    });
    const more = usable.length > offset + pageLimit && offset + pageLimit < SEARCH_MAX;
    const next = more ? `/files/search?${new URLSearchParams({ 'page[cursor]': searchCursor(offset + pageLimit), 'page[limit]': String(pageLimit) })}` : null;
    this.d.log('drive-offline-search', { q: q.length, offset, count: data.length, more });
    return this.json({ data, links: next ? { next } : {}, meta: { count: data.length } });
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
    const r = this.res(it);
    return this.json({ data: r, links: { related: `/files/downloads/${secret}/${encodeURIComponent(it.name)}` } });
  }

  /** Content of a file from this device, streamed (never read whole in memory), with HTTP ranges (`Range: bytes=…`,
   *  one range: video and PDF viewers read a large file piece by piece). */
  private async content(id: string, attachment: boolean, req: PlainRequest): Promise<PlainResponse> {
    const it = await this.d.service.item({ id });
    if (!it || it.type !== 'file') return this.notFound();
    const unavailable = () => {
      this.stats.missing++;
      this.d.notice({ kind: 'not-available', name: it.name });
      return { status: 503, headers: { 'content-type': JSONAPI }, body: this.error(503, 'Hors ligne', `« ${it.name} » n'est pas disponible hors ligne.`) };
    };
    if (it.available === false) return unavailable();
    let src: ContentSource;
    try { src = await this.d.service.content(it); }
    catch (e) {
      this.d.log('drive-offline-content-failed', { id, error: String(e) });
      return unavailable();
    }
    const mime = it.mime || mimeOfName(it.name);
    const headers: Record<string, string> = { 'content-type': mime, 'accept-ranges': 'bytes',
      'content-disposition': `${attachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(it.name)}` };
    const range = parseRange(req.headers.range, src.size);
    if (range === 'invalid') {
      this.stats.local++;
      return { status: 416, headers: { ...headers, 'content-range': `bytes */${src.size}` }, body: '' };
    }
    const [start, end] = range ?? [0, src.size - 1];
    const length = Math.max(0, end - start + 1);
    headers['content-length'] = String(length);
    if (range) headers['content-range'] = `bytes ${start}-${end}/${src.size}`;
    this.stats.local++;
    this.d.log('drive-offline-content', { id, bytes: length, size: src.size, ...(range ? { range: `${start}-${end}` } : {}) });
    const head = req.method.toUpperCase() === 'HEAD';
    return { status: range ? 206 : 200, headers, body: head || length === 0 ? '' : src.read(start, end) };
  }

  /** A thumbnail: the server's one kept online, else made from the content on this device (images), else 404 (Drive
   *  then shows the icon of the type). */
  private async thumbnail(id: string, format: string, u: URL, req: PlainRequest): Promise<PlainResponse> {
    const k = this.d.cache.get('GET', u.href);
    if (k) { this.stats.kept++; return { status: k.status, headers: k.headers, body: k.body }; }
    const width = THUMB_WIDTH[format];
    const it = width && this.d.thumbnail ? await this.d.service.item({ id }) : null;
    if (!it || it.type !== 'file' || it.available === false || !it.local_path || (it.size ?? 0) > LOCAL_THUMB_MAX_BYTES
      || !LOCAL_THUMB_MIME.test(it.mime || mimeOfName(it.name))) return this.notFound();
    const jpeg = await this.d.thumbnail!(it.local_path, width).catch(e => { this.d.log('drive-offline-thumbnail-failed', { id, error: String(e) }); return null; });
    if (!jpeg) return this.notFound();
    this.stats.local++;
    this.d.log('drive-offline-thumbnail', { id, format, bytes: jpeg.length });
    return { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(jpeg.length) }, body: jpeg };
  }

  // ------------------------------------------------------------ offline writes (through the Twake Drive folder)
  /** The write as an operation in the Twake Drive folder, or null when it is not supported offline (refused). */
  private async write(method: string, u: URL, req: PlainRequest): Promise<PlainResponse | null> {
    const m = /^\/files\/([^/]*)$/.exec(u.pathname);
    if (!m || u.searchParams.has('SourceURL')) return null; // SourceURL: download done by the server
    const id = decodeURIComponent(m[1]);
    const type = u.searchParams.get('Type');
    if (method === 'POST' && (type === 'directory' || type === 'file') && (id === '' || id === ROOT_ID || !RESERVED.has(id))) {
      return this.create(id || ROOT_ID, type, u, req);
    }
    if (RESERVED.has(id)) return null;
    if (method === 'PUT' && type !== 'directory') return this.update(id, req);
    if (method === 'PATCH') {
      let attrs: Record<string, unknown>;
      try { attrs = JSON.parse(req.body || '{}')?.data?.attributes ?? {}; } catch { return null; }
      // Only renames and moves are done offline: any other change (favourite, tags, metadata…) waits for the network.
      // Drive sends the whole document it holds (cozy-client's save): compared with the document we serve for it.
      const it = await this.d.service.item({ id });
      const now: Record<string, unknown> = it ? this.res(it).attributes : this.d.docs.get(id)?.attributes ?? {};
      const other = Object.keys(attrs).filter(k => !PATCH_KEYS.has(k) && attrs[k] !== undefined && stable(attrs[k]) !== stable(now[k]));
      if (other.length) { this.d.log('drive-offline-patch-unsupported', { keys: other }); return null; }
      return this.patch(id, req);
    }
    if (method === 'DELETE') return this.trash(id, req);
    return null;
  }

  private done(status: number, r: FileResource): PlainResponse {
    this.stats.local++; this.stats.written++;
    return { status, headers: { 'content-type': JSONAPI }, body: JSON.stringify({ data: r, links: { self: `/files/${r.id}` } }) };
  }

  private writeError(action: WriteAction, name: string, e: unknown): PlainResponse {
    const { status, title, detail } = statusOfFsError(e);
    this.stats.writeErrors++;
    this.d.log('drive-offline-write-failed', { action, status, error: String((e as Error)?.message ?? e) });
    this.d.notice({ kind: 'write-failed', action, name, status });
    return { status, headers: { 'content-type': JSONAPI }, body: this.error(status, title, detail) };
  }

  private failed(status: number, title: string, detail: string): PlainResponse {
    this.stats.writeErrors++;
    return { status, headers: { 'content-type': JSONAPI }, body: this.error(status, title, detail) };
  }

  /** An item with its path in the Twake Drive folder, from the service. */
  private async localItem(id: string): Promise<(ServiceItem & { local_path: string }) | null> {
    const it = await this.d.service.item({ id });
    return it && it.local_path ? it as ServiceItem & { local_path: string } : null;
  }

  /** `If-Match` of the request against the revision the service knows (items created offline have none). */
  private stale(req: PlainRequest, it: ServiceItem): boolean {
    const want = req.headers['if-match'];
    return !!want && !!it.rev && want !== it.rev;
  }

  /** POST /files/:dir-id?Type=directory|file&Name=… : new folder, or upload of a new file (body = content). */
  private async create(dirId: string, type: 'directory' | 'file', u: URL, req: PlainRequest): Promise<PlainResponse> {
    const name = u.searchParams.get('Name');
    const action: WriteAction = type === 'directory' ? 'mkdir' : 'upload';
    if (!validName(name)) return this.failed(422, 'Unprocessable Entity', 'Nom invalide.');
    const dir = await this.localItem(dirId);
    if (!dir) return this.writeError(action, name, fsError('ENOENT', 'unknown folder'));
    if (dir.type !== 'directory') return this.writeError(action, name, fsError('ENOTDIR', 'not a folder'));
    const target = nodePath.join(dir.local_path, name);
    let written: { size: number; md5: string } | null = null;
    try {
      if (type === 'file') written = await this.writeBody(target, req, true);
      else await this.d.files!.mkdir(target);
    } catch (e) { return this.writeError(action, name, e); }
    let it = await this.d.service.item({ local_path: target });
    if (!it) return this.writeError(action, name, fsError('EIO', 'created, but unknown to the service'));
    if (written) {
      // The service records the content when the file is closed (asynchronously): what was written is authoritative.
      const ctype = (req.headers['content-type'] ?? '').split(';')[0].trim();
      const byName = mimeOfName(name);
      it = { ...it, size: written.size, md5: written.md5, mime: byName !== 'application/octet-stream' ? byName : ctype || byName };
    }
    it = { ...it, dir_id: it.dir_id ?? dirId, mtime: it.mtime || Math.floor(Date.now() / 1000) };
    this.d.log('drive-offline-write', { action, id: it.id, dir: dirId, bytes: written?.size });
    this.d.notice({ kind: 'written', action, name });
    const r = resourceOf(it);
    r.attributes.created_at = r.attributes.updated_at;
    return this.done(201, r);
  }

  /** The body of an upload written to `target` (streamed when the request is). A body shorter than its announced
   *  `Content-Length` (the page went away) is an error: a new file is then removed, never sent half written. */
  private async writeBody(target: string, req: PlainRequest, exclusive: boolean): Promise<{ size: number; md5: string }> {
    const data = req.stream ?? req.raw ?? Buffer.from(req.body ?? '', 'utf8');
    const w = await this.d.files!.write(target, data, exclusive);
    const announced = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(announced) && announced !== w.size) {
      if (exclusive) await this.d.files!.remove(target).catch(() => {});
      throw fsError('EIO', `incomplete upload (${w.size} of ${announced} bytes)`);
    }
    return w;
  }

  /** PUT /files/:id : new version of a file (Drive's « replace » after a name conflict on upload). */
  private async update(id: string, req: PlainRequest): Promise<PlainResponse> {
    const cur = await this.localItem(id);
    if (!cur) return this.writeError('update', id, fsError('ENOENT', 'unknown item'));
    if (cur.type !== 'file') return this.writeError('update', cur.name, fsError('EISDIR', 'folder'));
    if (this.stale(req, cur)) return this.failed(412, 'Precondition Failed', 'Invalid revision');
    let w: { size: number; md5: string };
    try { w = await this.writeBody(cur.local_path, req, false); } catch (e) { return this.writeError('update', cur.name, e); }
    const it = { ...((await this.d.service.item({ id })) ?? cur), size: w.size, md5: w.md5, mtime: Math.floor(Date.now() / 1000) };
    this.d.log('drive-offline-write', { action: 'update', id, bytes: w.size });
    this.d.notice({ kind: 'written', action: 'update', name: cur.name });
    // New content: the document last seen online no longer describes it (different revision).
    return this.done(200, this.res({ ...it, rev: `${it.rev || '1'}-local` }));
  }

  /** PATCH /files/:id : rename (`name`) and/or move (`dir_id`). Other attributes are not changed offline. */
  private async patch(id: string, req: PlainRequest): Promise<PlainResponse> {
    let attrs: { name?: string; dir_id?: string } = {};
    try { attrs = JSON.parse(req.body || '{}')?.data?.attributes ?? {}; } catch { return this.failed(400, 'Bad Request', 'invalid JSON'); }
    const cur = await this.localItem(id);
    if (!cur) return this.writeError('rename', id, fsError('ENOENT', 'unknown item'));
    if (this.stale(req, cur)) return this.failed(412, 'Precondition Failed', 'Invalid revision');
    const name = attrs.name ?? cur.name;
    const dirId = attrs.dir_id ?? cur.dir_id ?? ROOT_ID;
    if (dirId === TRASH_ID) return this.trash(id, req);
    const action: WriteAction = dirId !== cur.dir_id ? 'move' : 'rename';
    if (!validName(name)) return this.failed(422, 'Unprocessable Entity', 'Nom invalide.');
    if (name !== cur.name || dirId !== cur.dir_id) {
      const dir = dirId === cur.dir_id ? { local_path: nodePath.dirname(cur.local_path), type: 'directory' } : await this.localItem(dirId);
      if (!dir) return this.writeError(action, name, fsError('ENOENT', 'unknown folder'));
      if (dir.type !== 'directory') return this.writeError(action, name, fsError('ENOTDIR', 'not a folder'));
      const to = nodePath.join(dir.local_path, name);
      // A folder into itself or one of its sub-folders.
      if (cur.type === 'directory' && (to + nodePath.sep).startsWith(cur.local_path + nodePath.sep)) return this.writeError(action, name, fsError('EINVAL', 'into itself'));
      try { await this.d.files!.rename(cur.local_path, to); } catch (e) { return this.writeError(action, name, e); }
      this.d.log('drive-offline-write', { action, id, dir: dirId });
      this.d.notice({ kind: 'written', action, name });
      const dirPath = 'path' in dir && dir.path ? dir.path : nodePath.posix.dirname(cur.path);
      // `settle`: twake-vfs (Windows) records changes of its folder at its next scan, not at once like FUSE; the
      // answer (and the listings that follow) must already show the new name. It describes what was done anyway.
      const got = await this.d.service.item({ id, settle: true });
      return this.done(200, this.res({ ...(got ?? cur), name, dir_id: dirId, path: nodePath.posix.join(dirPath, name), local_path: to }));
    }
    const it = (await this.d.service.item({ id })) ?? { ...cur, name, dir_id: dirId };
    return this.done(200, this.res(it));
  }

  /** DELETE /files/:id : to the Twake trash (`rm` / `rm -r` in the Twake Drive folder). */
  private async trash(id: string, req: PlainRequest): Promise<PlainResponse> {
    const cur = await this.localItem(id);
    if (!cur) return this.writeError('trash', id, fsError('ENOENT', 'unknown item'));
    if (this.stale(req, cur)) return this.failed(412, 'Precondition Failed', 'Invalid revision');
    try { await this.d.files!.remove(cur.local_path); } catch (e) { return this.writeError('trash', cur.name, e); }
    this.d.log('drive-offline-write', { action: 'trash', id });
    this.d.notice({ kind: 'written', action: 'trash', name: cur.name });
    // The document as the platform returns it: in the trash, with the path to restore it to.
    const r = this.res(cur);
    Object.assign(r.attributes, { trashed: true, dir_id: TRASH_ID, path: `/.cozy_trash/${cur.name}`, restore_path: nodePath.posix.dirname(cur.path) });
    r.relationships = { ...r.relationships, parent: { links: { related: `/files/${TRASH_ID}` }, data: { id: TRASH_ID, type: 'io.cozy.files' } } };
    return this.done(200, r);
  }
}
