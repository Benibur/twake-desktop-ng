// Spike (lot 3): OnlyOffice web editors (web-apps + sdkjs, prebuilt from Document Server 10.0.0) running OFFLINE
// in Electron, without any Document Server. Not product code.
//
// - Assets are served from a privileged custom scheme `oo://editor/...` (no TCP port).
// - The document is converted docx/xlsx/pptx -> Editor.bin with x2t compiled to WebAssembly (CryptPad build),
//   in this main process, and served as oo://editor/doc/<key>/Editor.bin (+ media/*).
// - The editor's socket.io connection is replaced by a fake in-page "document server" (web/fake-io.js),
//   injected into the editor's index.html when served.
// - Save: the host page reads the document from the editor's memory (asc_nativeGetFile), sends it here,
//   x2t converts it back to OOXML and it is written to $OTL_OUT.
//
// Usage: electron app/main.cjs <file.docx|xlsx|pptx>   (env OTL_OUT = output dir, default ./out/saved)
const { app, BrowserWindow, protocol, ipcMain, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const x2t = require('./x2t.cjs');

const ROOT = path.resolve(__dirname, '..');
const DS = process.env.OTL_DS || path.join(ROOT, 'vendor/ds');
const WEB = path.join(__dirname, 'web');
const OUT = process.env.OTL_OUT || path.join(ROOT, 'out/saved');
const file = process.argv.slice(2).filter(a => !a.startsWith('--')).pop();
const LOG = process.env.OTL_LOG;
const log = (event, data = {}) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  console.log(line);
  if (LOG) fs.appendFileSync(LOG, line + '\n');
};

const TYPES = { docx: 'word', xlsx: 'cell', pptx: 'slide' };
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.bin': 'application/octet-stream', '.txt': 'text/plain', '.xml': 'application/xml',
};
const docs = new Map(); // key -> { editorBin, media, ext, name }

protocol.registerSchemesAsPrivileged([{
  scheme: 'oo',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, allowServiceWorkers: false },
}]);

function respond(body, type, status = 200) {
  return new Response(body, { status, headers: { 'content-type': type || 'application/octet-stream', 'cache-control': 'no-store' } });
}

async function handle(request) {
  const url = new URL(request.url);
  // The DS build bakes a cache-busting prefix into api.js ("/10.0.0-<hash>/web-apps/..."): strip it.
  const p = decodeURIComponent(url.pathname).replace(/^\/\d+\.\d+\.\d+-[0-9a-f]+\//, '/');
  // Converted document served like the Document Server's cache (Editor.bin + media/*).
  let m = p.match(/^\/doc\/([^/]+)\/(.+)$/);
  if (m) {
    const d = docs.get(m[1]);
    if (!d) return respond('no doc', 'text/plain', 404);
    if (m[2] === 'Editor.bin') return respond(d.editorBin, 'application/octet-stream');
    const media = m[2].startsWith('media/') && d.media[m[2].slice(6)];
    if (media) return respond(media, MIME[path.extname(m[2]).toLowerCase()]);
    return respond('no such part', 'text/plain', 404);
  }
  // Image upload (Insert > Image from file, paste): the DS stores it in the document folder as media/<name>.
  m = p.match(/^\/upload\/([^/]+)/);
  if (m && request.method === 'POST') {
    const d = docs.get(m[1]);
    if (!d) return respond('no doc', 'text/plain', 404);
    const buf = Buffer.from(await request.arrayBuffer());
    const ext = buf[0] === 0x89 ? 'png' : buf[0] === 0xff ? 'jpg' : buf.slice(0, 3).toString() === 'GIF' ? 'gif' : null;
    if (!ext) return respond('unsupported image', 'text/plain', 415);
    const name = `upload${Object.keys(d.media).length + 1}_${Date.now().toString(36)}.${ext}`;
    d.media[name] = buf;
    log('upload', { name, bytes: buf.length });
    return respond(JSON.stringify({ ['media/' + name]: `oo://editor/doc/${m[1]}/media/${name}` }), 'application/json');
  }
  let fsPath;
  if (p.startsWith('/local/')) fsPath = path.join(WEB, p.slice(7));
  else if (/^\/(web-apps|sdkjs|sdkjs-plugins|fonts|dictionaries)\//.test(p)) fsPath = path.join(DS, p);
  if (!fsPath || !fsPath.startsWith(p.startsWith('/local/') ? WEB : DS)) {
    log('403', { url: request.url.slice(0, 200) });
    return respond('forbidden', 'text/plain', 403);
  }
  let body;
  try { body = await fs.promises.readFile(fsPath); } catch {
    log('404', { path: p });
    return respond('not found', 'text/plain', 404);
  }
  const ext = path.extname(fsPath).toLowerCase();
  // Inject the fake document server into each editor frame before any editor script runs.
  if (/^\/web-apps\/apps\/[a-z]+editor\/main\/index(_loader)?\.html$/.test(p)) {
    body = body.toString('utf8').replace('<head>', '<head><script src="/local/fake-io.js"></script>');
    log('inject', { path: p });
  }
  return respond(body, MIME[ext]);
}

async function loadDocument(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!TYPES[ext]) throw new Error('unsupported type ' + ext);
  await x2t.ready;
  const r = x2t.convert(fs.readFileSync(filePath), ext, 'bin');
  const key = 'k' + Date.now().toString(36);
  docs.set(key, { editorBin: r.data, media: r.media, ext, name: path.basename(filePath) });
  log('converted', { file: path.basename(filePath), to: 'Editor.bin', bytes: r.data.length, media: Object.keys(r.media), ms: r.ms });
  return { key, ext, documentType: TYPES[ext], title: path.basename(filePath), media: Object.keys(r.media) };
}

ipcMain.handle('otl:save', async (_e, { key, bin }) => {
  const d = docs.get(key);
  const t = Date.now();
  const r = x2t.convert(typeof bin === 'string' ? Buffer.from(bin, 'latin1') : Buffer.from(bin), 'bin', d.ext, d.media);
  fs.mkdirSync(OUT, { recursive: true });
  const outPath = path.join(OUT, d.name.replace(/(\.[^.]+)$/, '-saved$1'));
  fs.writeFileSync(outPath, r.data);
  fs.writeFileSync(outPath + '.Editor.bin', typeof bin === 'string' ? Buffer.from(bin, 'latin1') : Buffer.from(bin)); // memory snapshot (debug)
  log('saved', { path: outPath, bytes: r.data.length, binChars: bin.length, x2tMs: r.ms, totalMs: Date.now() - t });
  return { path: outPath, bytes: r.data.length };
});
ipcMain.on('otl:log', (_e, event, data) => log('renderer:' + event, data));

app.whenReady().then(async () => {
  log('start', { electron: process.versions.electron, file });
  protocol.handle('oo', handle);
  // Offline by construction: block every non-local request (and log it, to spot hidden network dependencies).
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const ok = /^(oo|blob|data|devtools|chrome-extension):/.test(details.url);
    if (!ok) log('blocked-network', { url: details.url.slice(0, 200) });
    cb({ cancel: !ok });
  });
  const info = await loadDocument(file);
  ipcMain.handle('otl:info', () => info);
  const win = new BrowserWindow({
    width: 1400, height: 900, title: 'OnlyOffice local — ' + info.title,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: false },
  });
  win.webContents.on('console-message', (e) => {
    const { level, message, sourceId, lineNumber } = e;
    if (level === 'error' || level === 'warning' || /\[otl\]/.test(message)) log('console', { level, message: String(message).slice(0, 400), src: `${(sourceId || '').split('/').slice(-2).join('/')}:${lineNumber}` });
  });
  // Spike only: never block window close on the editor's "unsaved changes" prompt (a real app would save first).
  win.webContents.on('will-prevent-unload', e => e.preventDefault());
  win.webContents.on('render-process-gone', (_e, d) => log('render-gone', d));
  win.loadURL('oo://editor/local/host.html');
});
app.on('window-all-closed', () => app.quit());
