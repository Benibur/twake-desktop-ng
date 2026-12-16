// Copies of server responses kept for an application window (lot 8, option C of ADR 018, "D1" of
// applications-pwa.md): while online, the useful responses received by the Drive window are written here; offline,
// they answer the requests the sync service cannot answer (application shell, settings, sharings, thumbnails…).
// One directory per application in <userData>/apps-cache/<slug>/ (mode 700): <sha256>.json (status, headers) and
// <sha256>.bin (body). The application token injected in the page is replaced before the page is written.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface StoredResponse { status: number; headers: Record<string, string>; body: Buffer; at: number; url: string }

/** Response headers worth keeping (the others are recomputed or meaningless offline). */
const KEEP_HEADERS = ['content-type', 'content-security-policy', 'content-language'];

/** Replaces the application token in an application page (`data-cozy="{…&#34;token&#34;:&#34;…&#34;…}"`). */
export function scrubAppToken(html: string): string {
  return html.replace(/(&#34;token&#34;:&#34;)[^&"]*(&#34;)/g, '$1offline$2').replace(/("token"\s*:\s*")[^"]*(")/g, '$1offline$2');
}

export class ResponseCache {
  constructor(readonly dir: string, private maxEntryBytes = 20 * 1024 * 1024) {}

  static key(method: string, url: string, body = ''): string {
    return crypto.createHash('sha256').update(`${method} ${url}\n${body}`).digest('hex');
  }

  get(method: string, url: string, body = ''): StoredResponse | null {
    const k = ResponseCache.key(method, url, body);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(this.dir, `${k}.json`), 'utf8')) as Omit<StoredResponse, 'body'>;
      return { ...meta, body: fs.readFileSync(path.join(this.dir, `${k}.bin`)) };
    } catch { return null; }
  }

  /** A copy exists (no read of its body). */
  has(method: string, url: string, body = ''): boolean {
    return fs.existsSync(path.join(this.dir, `${ResponseCache.key(method, url, body)}.json`));
  }

  put(method: string, url: string, body: string, res: { status: number; headers: Headers | Record<string, string> }, data: Buffer): boolean {
    if (data.length > this.maxEntryBytes) return false;
    const headers: Record<string, string> = {};
    for (const h of KEEP_HEADERS) {
      const v = res.headers instanceof Headers ? res.headers.get(h) : res.headers[h];
      if (v) headers[h] = v;
    }
    let out = data;
    if ((headers['content-type'] ?? '').startsWith('text/html')) out = Buffer.from(scrubAppToken(data.toString('utf8')));
    const k = ResponseCache.key(method, url, body);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Body first, then the metadata (atomic rename): a reader never sees metadata without its body.
    fs.writeFileSync(path.join(this.dir, `${k}.bin`), out, { mode: 0o600 });
    const tmp = path.join(this.dir, `${k}.json.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ status: res.status, headers, at: Date.now(), url }), { mode: 0o600 });
    fs.renameSync(tmp, path.join(this.dir, `${k}.json`));
    return true;
  }

  /** Removes the entries whose address matches `drop` (files of an older version of the application). */
  prune(drop: (url: string) => boolean): number {
    let n = 0;
    let names: string[] = [];
    try { names = fs.readdirSync(this.dir); } catch { return 0; }
    for (const f of names) {
      if (!f.endsWith('.json') || f === 'docs.json' || f === 'prefetch.json') continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as { url?: string };
        if (meta.url && drop(meta.url)) {
          fs.rmSync(path.join(this.dir, f), { force: true });
          fs.rmSync(path.join(this.dir, f.replace(/\.json$/, '.bin')), { force: true });
          n++;
        }
      } catch { /* being written */ }
    }
    return n;
  }

  /** Bytes and entries on disk (documentation, tests). */
  usage(): { entries: number; bytes: number } {
    let entries = 0, bytes = 0;
    try {
      for (const f of fs.readdirSync(this.dir)) {
        const st = fs.statSync(path.join(this.dir, f));
        bytes += st.size;
        if (f.endsWith('.json') && f !== 'docs.json' && f !== 'prefetch.json') entries++;
      }
    } catch { /* empty */ }
    return { entries, bytes };
  }

  clear() { fs.rmSync(this.dir, { recursive: true, force: true }); }
}

/** A file document as the platform returns it in JSON:API (`/files/…`). */
export interface FileResource {
  type: 'io.cozy.files';
  id: string;
  attributes: Record<string, unknown>;
  meta?: { rev?: string };
  links?: Record<string, string>;
  relationships?: Record<string, unknown>;
}

/** Last server version of the file documents seen by the window (JSON:API resources from `/files` responses), to
 *  give offline documents the attributes the sync service does not keep (cozyMetadata, referenced_by, created_at…).
 *  Persisted in docs.json, written at most every few seconds. */
export class DocsIndex {
  private docs = new Map<string, FileResource>();
  private timer: NodeJS.Timeout | null = null;
  constructor(private file: string) {
    try {
      const arr = JSON.parse(fs.readFileSync(file, 'utf8')) as FileResource[];
      for (const d of arr) this.docs.set(d.id, d);
    } catch { /* first use */ }
  }

  get(id: string) { return this.docs.get(id); }
  get size() { return this.docs.size; }

  /** Records the file resources of a JSON:API body (`data`, single or list, and `included`). */
  ingest(body: unknown) {
    if (!body || typeof body !== 'object') return 0;
    const b = body as { data?: unknown; included?: unknown };
    const items = [...(Array.isArray(b.data) ? b.data : b.data ? [b.data] : []), ...(Array.isArray(b.included) ? b.included : [])];
    let n = 0;
    for (const it of items as FileResource[]) {
      if (it && it.type === 'io.cozy.files' && typeof it.id === 'string' && it.attributes) {
        // Links of a download answer are one-time; thumbnails links stay valid offline only as cached responses.
        this.docs.set(it.id, { type: it.type, id: it.id, attributes: it.attributes, meta: it.meta, links: it.links, relationships: it.relationships });
        n++;
      }
    }
    if (n) this.scheduleSave();
    return n;
  }

  private scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.save(); }, 3000);
    this.timer.unref?.();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.docs.values()]), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  clear() { this.docs.clear(); if (this.timer) clearTimeout(this.timer); this.timer = null; }
}
