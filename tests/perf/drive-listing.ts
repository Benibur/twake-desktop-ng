// Offline listing of a big folder by the Drive window's interception (lot 8), measured on the REAL code path
// (app/src/apps/drive-offline.ts + mango.ts + cache.ts) against the REAL sync service (JSON-RPC over its Unix
// socket), without Electron nor the Drive web page: the requests are the ones Drive sends for a folder view
// (two Mango queries, folders then files, `limit: 100`, then the next pages with `skip` as the user scrolls),
// and `GET /files/:id` of the folder (first 100 children included).
// Bundled by tests/perf/run.sh with the app's esbuild, run with node on the host:
//   node drive-listing.mjs <twake-sync.sock> <folder id> [trials=5]
// Prints a JSON object (milliseconds).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DocsIndex, ResponseCache } from '../../app/src/apps/cache';
import { DriveOffline } from '../../app/src/apps/drive-offline';
import type { PlainRequest, ServiceItem } from '../../app/src/apps/drive-offline';

const [sock, folderId, trialsArg] = process.argv.slice(2);
const TRIALS = Number(trialsArg ?? 5);

// ---- minimal JSON-RPC client (one persistent connection, like the app's service client)
const conn = net.connect(sock);
let buf = '';
let seq = 0;
const waiting = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
conn.on('data', d => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const r = JSON.parse(line);
    waiting.get(r.id)?.(r); waiting.delete(r.id);
  }
});
let rpcMs = 0;
function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = ++seq;
  const t = performance.now();
  return new Promise((resolve, reject) => {
    waiting.set(id, r => { rpcMs += performance.now() - t; if (r.error) reject(new Error(r.error.message)); else resolve(r.result); });
    conn.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-drive-listing-'));
/** A fresh interception (empty listing cache): what the window has when the user opens a folder for the first time. */
const newDrive = () => new DriveOffline({
  space: { origin: 'https://large.cozy.tdesk.dev.sonadresse.com' } as never,
  driveOrigin: 'https://large-drive.cozy.tdesk.dev.sonadresse.com',
  cache: new ResponseCache(path.join(dir, 'c')), docs: new DocsIndex(path.join(dir, 'c', 'docs.json')),
  service: {
    children: async id => await rpc('tree.list', { id, files: true }) as ServiceItem[],
    item: async q => { try { return await rpc('item.info', q) as ServiceItem; } catch { return null; } },
    content: async () => { throw new Error('not measured'); },
  },
  notice: () => {}, log: () => {},
});
const req = (method: string, p: string, body = ''): PlainRequest =>
  ({ method, url: `https://large.cozy.tdesk.dev.sonadresse.com${p}`, headers: { origin: 'https://large-drive.cozy.tdesk.dev.sonadresse.com' }, body });
// Drive's folder view (cozy-client queries of src/queries/index.ts, as recorded by the unit tests).
const query = (type: string, skip: number) => JSON.stringify({
  selector: { dir_id: folderId, type, name: { $gt: null }, _id: { $nin: ['io.cozy.files.trash-dir'] } },
  sort: [{ dir_id: 'asc' }, { type: 'asc' }, { name: 'asc' }], limit: 100, ...(skip ? { skip } : {}) });

async function timed<T>(f: () => Promise<T>): Promise<{ ms: number; rpcMs: number; value: T }> {
  rpcMs = 0;
  const t = performance.now();
  const value = await f();
  return { ms: performance.now() - t, rpcMs, value };
}
async function find(drive: DriveOffline, type: string, skip: number) {
  const r = await drive.respond(req('POST', '/files/_find', query(type, skip)));
  if (r.status !== 200) throw new Error(`_find ${type} ${skip}: ${r.status} ${String(r.body).slice(0, 200)}`);
  const b = JSON.parse(String(r.body));
  return { n: b.data.length as number, total: b.meta.count as number, next: !!b.links?.next, bytes: String(r.body).length };
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const r2 = (x: number) => Math.round(x * 10) / 10;

const out: Record<string, unknown> = { folder: folderId, trials: TRIALS };
// 1. Opening the folder (fresh interception each time): GET /files/:id (folder document, first 100 children), then
//    the first page of folders and of files: what Drive shows when the folder opens.
const opens = [];
let drive = newDrive();
for (let i = 0; i < TRIALS; i++) {
  drive = newDrive();
  opens.push(await timed(async () => {
    const st = (await drive.respond(req('GET', `/files/${encodeURIComponent(folderId)}`))).status;
    if (st !== 200) throw new Error(`GET folder: ${st}`);
    return [await find(drive, 'directory', 0), await find(drive, 'file', 0)];
  }));
}
const [d0, f0] = opens[0].value;
out.first_screen_ms = { median: r2(median(opens.map(x => x.ms))), rpc_median: r2(median(opens.map(x => x.rpcMs))),
  folders: d0.total, files: f0.total, page_bytes: d0.bytes + f0.bytes };
// 2. Scrolling to the end (same window, right after): every page of files (skip += 100), one request each like Drive.
const all = await timed(async () => {
  let pages = 0, skip = 0, more = true;
  while (more) { const p = await find(drive, 'file', skip); pages++; skip += p.n; more = p.next && p.n > 0; }
  return pages;
});
out.all_file_pages = { pages: all.value, ms: r2(all.ms), rpc_ms: r2(all.rpcMs), per_page_ms: r2(all.ms / Math.max(1, all.value)) };
conn.end();
fs.rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify(out));
process.exit(0);
