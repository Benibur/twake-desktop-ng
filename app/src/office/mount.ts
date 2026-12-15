// Drive mount (Linux FUSE, twake-sync): a path in the mount → server id, revision and sync state, read from the
// extended attributes the sync service exposes (core/crates/twake-sync/src/fs.rs):
//   user.twake.id, user.twake.rev, user.twake.state = online | cached | pinned | pending | syncing | conflict
// Node has no xattr API: `getfattr` (package attr) is used, with a python3 fallback. Windows (Cloud Files, no
// xattr): the service's `item.info {local_path}` → {id, rev, state} (setItemResolver).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface MountItem { id: string; rev: string; state: string }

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

/** Asks the sync service instead of reading extended attributes (Windows: no xattr; the Windows service answers
 *  `item.info {local_path}` on its named pipe). Set by the main process. */
type ItemResolver = (p: string) => Promise<MountItem | null>;
let resolver: ItemResolver | null = null;
export function setItemResolver(fn: ItemResolver | null) { resolver = fn; }

let getfattrMissing = false;
export async function mountItem(p: string): Promise<MountItem | null> {
  if (resolver) return resolver(p).catch(() => null);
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

/** Writes a file in the mount in one open/write/close (the sync service uploads it on release). */
export async function writeInMount(p: string, data: Uint8Array) {
  await fs.promises.writeFile(p, data);
}
