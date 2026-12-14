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

const { registerScheme, makeHandler, TYPES } = require('./ooproto.cjs');
const docs = new Map(); // key -> { editorBin, media, ext, name }
registerScheme();
const handle = makeHandler({ DS, WEB, docs, log });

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
