// Twake platform (cozy-stack) API used by the editor: file metadata, download, office session config, and, for
// documents NOT handled by the sync service (ApiStore), upload (PUT If-Match) and conflict copies.
// The OAuth access token comes from the app's account (SecretStore), through a provider (the token plumbing is
// shared with the sync service integration).
import crypto from 'node:crypto';

export interface Account { instance: string; accessToken: string }
export type AccountProvider = () => Account | null;
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface FileMeta {
  id: string; rev: string; md5: string; name: string; dirId: string; mime: string; size: number;
  uploadedBy: { slug?: string; oauthClient?: { id?: string; name?: string } } | null; updatedAt: string;
  /** Instance the content was uploaded on (cozyMetadata.uploadedOn). */
  uploadedOn?: string | null;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const OO_SERVER_SLUG = 'onlyoffice-server'; // cozyMetadata.uploadedBy.slug of the versions written by the DS

export class PlatformApi {
  constructor(private readonly account: AccountProvider, private readonly fetcher: FetchLike) {}

  get instance(): string | null { return this.account()?.instance.replace(/\/$/, '') ?? null; }

  private async req(method: string, p: string, { body, headers = {}, timeout = 30000 }: { body?: Uint8Array; headers?: Record<string, string>; timeout?: number } = {}) {
    const acc = this.account();
    if (!acc) throw new HttpError(401, 'aucun compte Twake connecté');
    const res = await this.fetcher(acc.instance.replace(/\/$/, '') + p, {
      method, body: body as BodyInit | undefined, cache: 'no-store', signal: AbortSignal.timeout(timeout),
      headers: { Authorization: `Bearer ${acc.accessToken}`, Accept: 'application/vnd.api+json', ...headers },
    });
    return res;
  }
  private async json(method: string, p: string, opts?: Parameters<PlatformApi['req']>[2]) {
    const r = await this.req(method, p, opts);
    const text = await r.text();
    if (!r.ok) throw new HttpError(r.status, `${method} ${p.split('?')[0]} → ${r.status} ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  /** Reachability probe (no token needed): GET /version. */
  async probe(timeoutMs = 1500): Promise<boolean> {
    const base = this.instance;
    if (!base) return false;
    try { return (await this.fetcher(`${base}/version`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })).ok; } catch { return false; }
  }

  async meta(id: string): Promise<FileMeta> {
    const d = (await this.json('GET', `/files/${encodeURIComponent(id)}`)).data;
    return toMeta(d);
  }

  async metaByPath(drivePath: string): Promise<FileMeta> {
    return toMeta((await this.json('GET', `/files/metadata?Path=${encodeURIComponent(drivePath)}`)).data);
  }

  async download(id: string): Promise<Uint8Array> {
    const r = await this.req('GET', `/files/download/${encodeURIComponent(id)}`, { timeout: 120000 });
    if (!r.ok) throw new HttpError(r.status, `download ${id} → ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  }

  /** GET /office/:id/open (raw answer, parsed by the engine adapter). */
  async officeOpen(id: string): Promise<unknown> { return this.json('GET', `/office/${encodeURIComponent(id)}/open`); }

  /** New version with If-Match; returns the new revision, or throws HttpError(412) when the file changed. */
  async put(id: string, body: Uint8Array, ifMatch: string, mime: string): Promise<string> {
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    const d = await this.json('PUT', `/files/${encodeURIComponent(id)}`, { body, timeout: 300000, headers: { 'Content-Type': mime, 'Content-MD5': md5, 'If-Match': ifMatch } });
    return d.data.meta.rev;
  }

  /** New file in a folder; 409 (name taken) → HttpError(409). */
  async create(dirId: string, name: string, body: Uint8Array, mime: string): Promise<FileMeta> {
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    const d = await this.json('POST', `/files/${encodeURIComponent(dirId)}?Type=file&Name=${encodeURIComponent(name)}`, { body, timeout: 300000, headers: { 'Content-Type': mime, 'Content-MD5': md5 } });
    return toMeta(d.data);
  }
}

function toMeta(d: { id: string; meta?: { rev: string }; _rev?: string; attributes: Record<string, unknown> }): FileMeta {
  const a = d.attributes as { md5sum: string; name: string; dir_id: string; mime: string; size: string | number; updated_at: string;
    cozyMetadata?: { uploadedBy?: FileMeta['uploadedBy']; uploadedOn?: string } };
  return { id: d.id, rev: d.meta?.rev ?? d._rev ?? '', md5: a.md5sum, name: a.name, dirId: a.dir_id, mime: a.mime, size: Number(a.size),
    uploadedBy: a.cozyMetadata?.uploadedBy ?? null, uploadedOn: a.cozyMetadata?.uploadedOn ?? null, updatedAt: a.updated_at };
}

export const md5b64 = (b: Uint8Array) => crypto.createHash('md5').update(b).digest('base64');

/** "Nom (conflit Prénom AAAA-MM-JJ).ext", like the sync engine (core/crates/twake-core/src/planner.rs);
 *  the date is the local calendar day, not UTC (Ben, 2026-12-15, 2.2; `util::today_local` in the core). */
export function conflictName(name: string, who: string, date = new Date(), n = 1): string {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const pad = (v: number) => String(v).padStart(2, '0');
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${stem} (conflit ${who || 'moi'} ${day}${n > 1 ? ` ${n}` : ''})${ext}`;
}

/** Best-effort author of the current server version of a file, for « Modifié par <nom> » (same rules as the sync
 *  engine's `author_of`, core/crates/twake-core/src/model.rs): the OAuth client name of the device that uploaded it,
 *  else the application, else the other instance it was uploaded on. null: unknown (e.g. a Document Server save,
 *  which does not tell who typed). */
export function authorOf(meta: Pick<FileMeta, 'uploadedBy' | 'uploadedOn'>, myInstance: string | null): string | null {
  const by = meta.uploadedBy;
  if (by?.oauthClient?.name) return by.oauthClient.name;
  const apps: Record<string, string> = { drive: 'Twake Drive', onlyoffice: 'OnlyOffice', notes: 'Twake Notes', desktop: 'Twake Desktop' };
  if (by?.slug && by.slug !== OO_SERVER_SLUG) return apps[by.slug] ?? by.slug;
  const on = meta.uploadedOn?.replace(/\/$/, '');
  if (on && on !== myInstance?.replace(/\/$/, '')) return on.split('//')[1] ?? on;
  return null;
}
