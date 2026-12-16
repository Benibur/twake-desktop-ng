// Twake Drive folder (Linux FUSE: twake-sync; Windows: twake-vfs): a path in the folder → server id, revision and
// sync state (online | cached | pinned | pending | syncing | conflict), asked to the sync service:
//   item.info {local_path}            → {id, rev, state, held_rev, …}   (both services)
//   edit.begin / edit.end {id}        edit lock while the file is open in the LOCAL editor (both services): a server
//                                     change is held back instead of replacing the file under the editor
//   cache.keep_fresh {id}             new server versions of a recently edited document go into the cache at once
// Fallback when the service does not answer item.info (older twake-sync, not connected): the extended attributes
// user.twake.{id,rev,state} of the mount (core/crates/twake-sync/src/fs.rs), through `getfattr` (package attr) or
// python3.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface MountItem { id: string; rev: string; state: string; heldRev?: string | null; /** content on this device (service only) */ available?: boolean }

/** The sync service's JSON-RPC client (main process), as far as the editor needs it. */
export interface SyncService {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
}
let service: SyncService | null = null;
export function setSyncService(s: SyncService | null) { service = s; }
export function syncService() { return service; }

const NOT_FOUND = -32004;
const errCode = (e: unknown) => (e as { code?: number })?.code;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(cmd, args, { encoding: 'utf8', timeout: 10000 }, (e, out) => (e ? reject(e) : resolve(out))));
}

/** Parses `getfattr -d -m ^user.twake. --absolute-names <path>` output. */
export function parseGetfattr(out: string): Partial<MountItem> {
  const r: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const m = /^user\.twake\.(\w+)="(.*)"$/.exec(line.trim());
    if (m) r[m[1]] = m[2];
  }
  return r;
}

interface ItemInfoResult { id: string; rev: string; state: string; local_path?: string | null; held_rev?: string | null; available?: boolean }

/** item.info through the service: the item, null (not in the Drive folder), or undefined (no answer: fall back). */
async function itemInfo(params: Record<string, string>): Promise<ItemInfoResult | null | undefined> {
  if (!service) return undefined;
  try { return (await service.call('item.info', params)) as ItemInfoResult; }
  catch (e) { return errCode(e) === NOT_FOUND ? null : undefined; }
}

export async function mountItem(p: string): Promise<MountItem | null> {
  const it = await itemInfo({ local_path: path.resolve(p) });
  if (it) return { id: it.id, rev: it.rev, state: it.state, heldRev: it.held_rev ?? null, ...(typeof it.available === 'boolean' ? { available: it.available } : {}) };
  if (it === null || process.platform === 'win32') return null;
  return xattrItem(p);
}

/** Path of item `id` in the Drive folder (item.info {id}), if the service knows it. */
export async function localPathOf(id: string): Promise<string | null> {
  const it = await itemInfo({ id });
  return it?.local_path ?? null;
}

let getfattrMissing = false;
export async function xattrItem(p: string): Promise<MountItem | null> {
  let attrs: Partial<MountItem> = {};
  if (!getfattrMissing) {
    try { attrs = parseGetfattr(await run('getfattr', ['-d', '-m', '^user\\.twake\\.', '--absolute-names', p])); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') getfattrMissing = true; else return null; }
  }
  if (getfattrMissing) {
    const py = 'import os,sys,json\nr={}\nfor n in ("id","rev","state"):\n  try: r[n]=os.getxattr(sys.argv[1],"user.twake."+n).decode()\n  except OSError: pass\nprint(json.dumps(r))';
    try { attrs = JSON.parse(await run('python3', ['-I', '-c', py, p])); } catch { return null; }
  }
  return attrs.id ? { id: attrs.id, rev: attrs.rev ?? '', state: attrs.state ?? '' } : null;
}

/** Is `p` inside the Drive mount `mountPoint`? Returns the drive path ("/Projets/x.docx") or null. */
export function drivePathOf(p: string, mountPoint: string): string | null {
  const rel = path.relative(mountPoint, path.resolve(p));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return '/' + rel.split(path.sep).join('/');
}

/** Waits until `pred` is true (polling), or the timeout. */
export async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs: number, everyMs = 500): Promise<T> {
  const t0 = Date.now();
  let v = await fn();
  while (!pred(v)) {
    if (Date.now() - t0 > timeoutMs) throw Object.assign(new Error('timeout'), { last: v });
    await new Promise(r => setTimeout(r, everyMs));
    v = await fn();
  }
  return v;
}

export const EDIT_LEASE_S = 60;

/** Edit lock of a file of the Drive folder while it is open in the LOCAL editor (`edit.begin` of twake-sync / twake-vfs): the
 *  service then never replaces its content with a server version (held back, applied after `end()`); a save made
 *  meanwhile is uploaded by the service with If-Match on the opened revision, so a server change gives a conflict
 *  copy, never an overwrite. A lease renewed every lease/3 on the client's persistent connection: if the app
 *  dies, the service drops the lock with the connection (or at the end of the lease). Best effort: without a
 *  service that knows edit.begin, nothing is locked (the editor still checks the revision before writing). */
export class EditLock {
  private timer: NodeJS.Timeout | null = null;
  id: string | null = null;
  private ended = false;

  private constructor(private target: { local_path?: string; id?: string }, private readonly log: (e: string, d?: Record<string, unknown>) => void,
    private readonly leaseS: number) {}

  static async begin(target: { local_path?: string; id?: string }, log: (e: string, d?: Record<string, unknown>) => void, leaseS = EDIT_LEASE_S): Promise<EditLock | null> {
    if (!service) return null;
    const l = new EditLock(target, log, leaseS);
    if (!(await l.renew())) return null;
    l.timer = setInterval(() => void l.renew(), Math.max(1000, (leaseS * 1000) / 3));
    l.timer.unref?.();
    log('edit-lock', { id: l.id, lease_s: leaseS });
    return l;
  }

  private async renew(): Promise<boolean> {
    if (this.ended || !service) return false;
    try {
      // By path while it exists: a file created locally (tmp- id) gets its server id after its upload.
      const r = (await service.call('edit.begin', { ...this.target, lease_s: this.leaseS })) as { id: string };
      if (this.id && r.id !== this.id) void service.call('edit.end', { id: this.id }).catch(() => {});
      this.id = r.id;
      return true;
    } catch (e) {
      if (this.target.local_path && this.id && errCode(e) === NOT_FOUND) { this.target = { id: this.id }; return this.renew(); }
      this.log('edit-lock-failed', { error: String((e as Error)?.message ?? e), code: errCode(e) });
      return false;
    }
  }

  /** Releases the lock: the service applies what it held back. Returns the held revision, if any. */
  async end(): Promise<string | null> {
    if (this.ended) return null;
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    if (!service || !this.id) return null;
    try {
      const r = (await service.call('edit.end', { id: this.id })) as { held_rev: string | null };
      this.log('edit-unlock', { id: this.id, held_rev: r.held_rev });
      return r.held_rev;
    } catch (e) { this.log('edit-unlock-failed', { error: String(e) }); return null; }
  }
}

/** Asks the service to keep the cached content of a recently edited document up to date (new versions written by
 *  the Document Server downloaded at once), best effort. */
export async function keepFresh(id: string, log: (e: string, d?: Record<string, unknown>) => void, durationS?: number) {
  if (!service) return;
  try { await service.call('cache.keep_fresh', { id, ...(durationS !== undefined ? { duration_s: durationS } : {}) }); log('keep-fresh', { id }); }
  catch (e) { log('keep-fresh-failed', { id, error: String((e as Error)?.message ?? e) }); }
}

/** Writes a file in the mount in one open/write/close (the sync service uploads it on release). */
export async function writeInMount(p: string, data: Uint8Array) {
  await fs.promises.writeFile(p, data);
}
