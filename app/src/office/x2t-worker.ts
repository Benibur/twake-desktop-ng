// x2t (OnlyOffice's document converter) compiled to WebAssembly, run in an Electron utilityProcess so that a
// conversion (CPU-heavy, up to hundreds of MB of wasm memory) never blocks or crashes the main process.
// Protocol (parentPort messages):
//   → { id, from, to, input: Uint8Array, media: { name: Uint8Array } }
//   ← { id, ok: true, data: Uint8Array, media: { name: Uint8Array }, ms } | { id, ok: false, error }
//   ← { ready: true, ms } once the wasm module is initialised (or { ready: false, error })
// The x2t directory (x2t.js + x2t.wasm) is the first argument.
import path from 'node:path';

interface EmFS {
  analyzePath(p: string): { exists: boolean };
  stat(p: string): { mode: number };
  isDir(mode: number): boolean;
  readdir(p: string): string[];
  rmdir(p: string): void;
  unlink(p: string): void;
  mkdir(p: string): void;
  writeFile(p: string, d: Uint8Array | string): void;
  readFile(p: string): Uint8Array;
}
interface EmModule { FS: EmFS; calledRun?: boolean; onRuntimeInitialized?: () => void; onAbort?: (e: unknown) => void; ccall(n: string, r: string, t: string[], a: unknown[]): number }
interface ParentPort { on(ev: 'message', cb: (e: { data: Request }) => void): void; postMessage(m: unknown): void }
interface Request { id: number; from: string; to: string; input: Uint8Array; media?: Record<string, Uint8Array> }

const port = (process as unknown as { parentPort: ParentPort }).parentPort;
const dir = process.argv[2];
const t0 = Date.now();
// x2t.js is an Emscripten "classic" build: required from CommonJS, it exports its Module.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const M: EmModule = require(path.join(dir, 'x2t.js'));
const ready = new Promise<void>((resolve, reject) => {
  if (M.calledRun) return resolve();
  M.onRuntimeInitialized = () => resolve();
  M.onAbort = e => reject(new Error('x2t abort: ' + String(e)));
});

function rmrf(FS: EmFS, p: string) {
  if (!FS.analyzePath(p).exists) return;
  if (FS.isDir(FS.stat(p).mode)) {
    for (const e of FS.readdir(p)) if (e !== '.' && e !== '..') rmrf(FS, `${p}/${e}`);
    FS.rmdir(p);
  } else FS.unlink(p);
}

function convert(r: Request) {
  const FS = M.FS;
  rmrf(FS, '/working');
  for (const d of ['/working', '/working/media', '/working/fonts', '/working/themes']) FS.mkdir(d);
  try { FS.mkdir('/tmp'); } catch { /* exists */ }
  const inName = `/working/in.${r.from}`, outName = `/working/out.${r.to}`;
  FS.writeFile(inName, r.input);
  // The internal format references images as media/<name>: x2t expects them next to the input (like the DS cache).
  for (const [n, buf] of Object.entries(r.media ?? {})) FS.writeFile(`/working/media/${n}`, buf);
  FS.writeFile('/working/params.xml', '<?xml version="1.0" encoding="utf-8"?>'
    + '<TaskQueueDataConvert xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
    + `<m_sFileFrom>${inName}</m_sFileFrom><m_sFileTo>${outName}</m_sFileTo>`
    + '<m_sFontDir>/working/fonts/</m_sFontDir><m_sThemeDir>/working/themes</m_sThemeDir>'
    + '<m_bIsNoBase64>true</m_bIsNoBase64></TaskQueueDataConvert>');
  const t = Date.now();
  const rc = M.ccall('main1', 'number', ['string'], ['/working/params.xml']);
  if (rc !== 0) throw new Error(`x2t ${r.from} -> ${r.to} failed, exit code ${rc}`);
  const data = FS.readFile(outName).slice();
  const media: Record<string, Uint8Array> = {};
  for (const f of FS.readdir('/working/media')) if (f !== '.' && f !== '..') media[f] = FS.readFile(`/working/media/${f}`).slice();
  return { data, media, ms: Date.now() - t };
}

ready.then(() => port.postMessage({ ready: true, ms: Date.now() - t0 }), e => port.postMessage({ ready: false, error: String(e) }));
port.on('message', async ({ data: r }) => {
  try {
    await ready;
    port.postMessage({ id: r.id, ok: true, ...convert(r) });
  } catch (e) {
    port.postMessage({ id: r.id, ok: false, error: String((e as Error).message ?? e) });
  }
});
