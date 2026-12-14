// Spike (lot 3): ONLINE -> LOCAL -> ONLINE switch of an OnlyOffice document, against the REAL Document Server of the
// Twake platform. Not product code: one window, one document, the "sync service" logic lives here.
//
//   online     the platform's own flow: GET /office/:id/open -> DocsAPI config (key, JWT, callback) -> api.js of the
//              DS (web/online.html). A probe (GET /version every second) and the editor's own events watch the network.
//   switching  network lost for OTL_GRACE_MS: the document is read from the ONLINE editor's memory (asc_nativeGetFile,
//              run from this main process with webFrameMain.executeJavaScript, cross-origin), converted with x2t-wasm,
//              written as the local copy and reopened in the LOCAL editor (web/host.html + fake-io.js, oo:// protocol).
//   local      offline editing (Ctrl+S writes the local copy).
//   uploading  network back: local copy re-read from memory; GET /files/download/:id (makes the platform force-save an
//              open session), GET /files/:id, then PUT /files/:id with If-Match:
//                200 -> automatic return to the collaborative editor (new GET /office/:id/open)
//                412 -> conflict copy "Name (conflit <Prénom> YYYY-MM-DD).ext" next to the file, divergence banner
//   divergence local editor stays open; button "Ouvrir la version collaborative".
//
// Env: OTL_TOKEN_FILE (JSON {instance, access_token}, from bin/stack token), OTL_FILE_ID, OTL_WORK (dir, local copies),
//      OTL_LOG (JSONL timeline), OTL_GRACE_MS (3000, decided by Ben 2026-12-14), OTL_NO_SWITCH=1 (observe the online editor only),
//      OTL_NO_RETURN=1 (stay local when the network comes back), OTL_SETTLE_MS (55000), OTL_DS (default vendor/ds).
// Main-process API for the tests: globalThis.otlSwitch (state, openSecondWindow, extract, ...).
const { app, BrowserWindow, protocol, ipcMain, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const x2t = require('./x2t.cjs');
const { registerScheme, makeHandler, TYPES } = require('./ooproto.cjs');

const ROOT = path.resolve(__dirname, '..');
const DS = process.env.OTL_DS || path.join(ROOT, 'vendor/ds');
const WEB = path.join(__dirname, 'web');
const WORK = process.env.OTL_WORK || path.join(ROOT, 'out/switch-work');
const LOG = process.env.OTL_LOG;
const GRACE_MS = Number(process.env.OTL_GRACE_MS || 3000);
const PROBE_MS = 1000, PROBE_TIMEOUT_MS = 1500, META_POLL_MS = 5000, WATCH_MS = 500;
const NO_SWITCH = process.env.OTL_NO_SWITCH === '1';
const NO_RETURN = process.env.OTL_NO_RETURN === '1';
const SETTLE_MS = Number(process.env.OTL_SETTLE_MS || 55000); // after the cut, see networkBack()
const secret = JSON.parse(fs.readFileSync(process.env.OTL_TOKEN_FILE, 'utf8'));
const INSTANCE = secret.instance.replace(/\/$/, '');
const FILE_ID = process.env.OTL_FILE_ID;
const OO_SLUG = 'onlyoffice-server'; // cozyMetadata.uploadedBy.slug of the versions written by the DS callback

const log = (event, data = {}) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), t: Date.now(), event, ...data });
  console.log(line.slice(0, 600));
  if (LOG) fs.appendFileSync(LOG, line + '\n');
};
fs.mkdirSync(WORK, { recursive: true, mode: 0o700 });

const docs = new Map();
registerScheme();
const handle = makeHandler({ DS, WEB, docs, log });

// ---------------------------------------------------------------- platform API (OAuth token of the test client)
async function api(method, p, { body, headers = {}, raw = false, timeout = 30000 } = {}) {
  const res = await net.fetch(INSTANCE + p, {
    method, body, cache: 'no-store', signal: AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + secret.access_token, Accept: 'application/vnd.api+json', ...headers },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  if (!raw) { try { json = JSON.parse(buf.toString('utf8')); } catch {} }
  return { status: res.status, buf, json };
}
const fileMeta = async () => {
  const r = await api('GET', `/files/${FILE_ID}`);
  if (r.status !== 200) throw new Error(`GET /files/${FILE_ID} -> ${r.status}`);
  const d = r.json.data;
  return { rev: d.meta.rev, md5: d.attributes.md5sum, name: d.attributes.name, dirId: d.attributes.dir_id,
    uploadedBy: d.attributes.cozyMetadata && d.attributes.cozyMetadata.uploadedBy, updatedAt: d.attributes.updated_at,
    mime: d.attributes.mime };
};

// ---------------------------------------------------------------- state
const S = {
  mode: 'starting', R0: null, meta: null, ext: null, cacheBytes: null, media: {}, publicName: null,
  ooKey: null, ooKeys: [], participants: null, cut: null, localPath: null, localKey: null,
  probeOk: true, probeFails: 0, probeOks: 0, editorDisconnected: false, timings: {}, conflict: null, lastError: null,
};
const infoByWc = new Map();   // webContents.id -> info served to the host page (otl:info)
const readyWaiters = new Map(); // webContents.id -> resolve
let mainWin = null;
const setMode = (m, data = {}) => { S.mode = m; log('mode', { mode: m, ...data }); };

function waitReady(wc, timeout = 90000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { readyWaiters.delete(wc.id); reject(new Error('documentReady timeout')); }, timeout);
    readyWaiters.set(wc.id, () => { clearTimeout(timer); resolve(); });
  });
}
const editorFrame = wc => wc.mainFrame.framesInSubtree.find(f => f.name === 'frameEditor');
const EDITOR_API = '((window.Asc && Asc.editor) || window.editor || window.editorCell)';

// Read the current document from an editor's memory (works for the online DS frame and the local oo:// frame).
async function extract(wc) {
  const f = editorFrame(wc);
  if (!f) throw new Error('no editor frame');
  const t = Date.now();
  const r = await f.executeJavaScript(`(() => { const a = ${EDITOR_API}; const t = performance.now(); const b = a.asc_nativeGetFile();
    return { b, ms: Math.round(performance.now() - t), origin: location.origin }; })()`);
  return { bin: r.b, inFrameMs: r.ms, totalMs: Date.now() - t, origin: r.origin, head: r.b.slice(0, 16), chars: r.b.length };
}
// Does an extracted document contain a text? (DOCY/XLSY/PPTY: "<sig>;v<n>;<len>;<base64>", strings in UTF-16LE.)
function binContains(bin, text) {
  const parts = bin.split(';');
  const b64 = parts.slice(3).join(';');
  const buf = Buffer.from(b64, 'base64');
  return buf.includes(Buffer.from(text, 'utf16le')) || buf.includes(Buffer.from(text, 'utf8'));
}

// ---------------------------------------------------------------- online
async function openOnline(win, reason, { download = true } = {}) {
  const t0 = Date.now();
  setMode('opening-online', { reason });
  const meta = await fileMeta();
  S.meta = meta; S.R0 = meta.rev; S.ext = path.extname(meta.name).slice(1).toLowerCase();
  if (download) {
    // Cached copy = safety net if the extraction fails + images for x2t (the "last saved version" of the architecture).
    const d = await api('GET', `/files/download/${FILE_ID}`, { raw: true });
    if (d.status === 200) {
      S.cacheBytes = d.buf;
      fs.mkdirSync(path.join(WORK, 'cache'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(WORK, 'cache', meta.name), d.buf);
      await x2t.ready;
      try { S.media = x2t.convert(d.buf, S.ext, 'bin').media; } catch (e) { log('cache-convert-error', { message: e.message }); }
    }
  }
  const o = await api('GET', `/office/${FILE_ID}/open`);
  if (o.status !== 200) throw new Error(`GET /office/:id/open -> ${o.status}`);
  const a = o.json.data.attributes, oo = a.onlyoffice;
  S.publicName = a.public_name;
  S.ooKey = oo.document.key; S.ooKeys.push(oo.document.key);
  const info = {
    mode: 'online',
    apiUrl: oo.url.replace(/\/$/, '') + '/web-apps/apps/api/documents/api.js',
    config: { document: oo.document, documentType: oo.documentType, token: oo.token,
      editorConfig: { ...oo.editor, user: { name: a.public_name } } },
    banner: reason === 'start' ? 'En ligne (collaboratif)' : 'De retour en ligne (collaboratif)',
  };
  log('office-open', { reason, key: oo.document.key, rev: meta.rev, ds: oo.url, mode: oo.editor.mode, ms: Date.now() - t0 });
  infoByWc.set(win.webContents.id, info);
  const ready = waitReady(win.webContents);
  await win.loadURL('oo://editor/local/online.html');
  await ready;
  S.timings.onlineReadyMs = Date.now() - t0;
  log('online-ready', { reason, ms: Date.now() - t0, key: S.ooKey });
  await installWatch(win.webContents);
  S.cut = null; S.editorDisconnected = false;
  setMode('online', { reason });
}

// Observe the real editor from inside its frame with its public API (callbacks), polled from here.
async function installWatch(wc) {
  const f = editorFrame(wc);
  await f.executeJavaScript(`(() => {
    const a = ${EDITOR_API}; const W = window.__otlWatch = { events: [], participants: null, editors: null, disconnected: false };
    const push = (name, data) => W.events.push({ t: Date.now(), name, data });
    const A = Asc.c_oAscAsyncAction;
    a.asc_registerCallback('asc_onCoAuthoringDisconnect', e => { W.disconnected = true; push('asc_onCoAuthoringDisconnect', { enableDownload: e }); });
    a.asc_registerCallback('asc_onStartAction', (type, id) => { if (id === A.Disconnect) { W.disconnected = true; push('startAction:Disconnect', { type }); } });
    a.asc_registerCallback('asc_onEndAction', (type, id) => { if (id === A.Disconnect) { push('endAction:Disconnect', { type }); } });
    a.asc_registerCallback('asc_onError', (id, level) => push('asc_onError', { id, level }));
    a.asc_registerCallback('asc_onAuthParticipantsChanged', users => {
      const u = Object.values(users || {}); W.participants = u.length; W.editors = u.filter(x => !(x.asc_getView && x.asc_getView())).length; });
    a.asc_registerCallback('asc_onParticipantsChanged', () => {});
    a.asc_coAuthoringGetUsers();
    return true; })()`);
}
async function pollWatch(wc) {
  const f = editorFrame(wc);
  if (!f) return null;
  return f.executeJavaScript(`(() => { const W = window.__otlWatch; if (!W) return null;
    try { ${EDITOR_API}.asc_coAuthoringGetUsers(); } catch (e) {}
    const ev = W.events.splice(0); return { ev, participants: W.participants, editors: W.editors, disconnected: W.disconnected,
      viewMode: !!(${EDITOR_API}.getViewMode ? ${EDITOR_API}.getViewMode() : false) }; })()`);
}

// ---------------------------------------------------------------- network loss -> local
function signal(src, data = {}) {
  if (S.mode !== 'online') return;
  const now = Date.now();
  if (!S.cut) {
    S.cut = { at: now, src, participants: S.participants, signals: {} };
    log('cut-detected', { src, participants: S.participants, ...data });
    if (!NO_SWITCH) setTimeout(afterGrace, GRACE_MS);
  }
  if (!S.cut.signals[src]) { S.cut.signals[src] = now; log('cut-signal', { src, sinceFirstMs: now - S.cut.at, ...data }); }
}
async function afterGrace() {
  if (S.mode !== 'online' || !S.cut) return;
  if (S.probeOk && !S.editorDisconnected) { log('cut-recovered', { afterMs: Date.now() - S.cut.at }); S.cut = null; return; }
  try { await switchToLocal(); } catch (e) { S.lastError = e.message; log('switch-error', { message: e.stack }); }
}

async function switchToLocal() {
  setMode('switching');
  const t0 = Date.now();
  const wc = mainWin.webContents;
  let bytes, source = 'memory';
  try {
    const x = await extract(wc);
    log('extract', { origin: x.origin, head: x.head, chars: x.chars, inFrameMs: x.inFrameMs, totalMs: x.totalMs });
    S.timings.extractMs = x.totalMs;
    fs.mkdirSync(path.join(WORK, 'local'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(WORK, 'local', S.meta.name + '.Editor.bin'), x.bin);
    S.lastExtract = x.bin;
    await x2t.ready;
    const c = x2t.convert(Buffer.from(x.bin, 'latin1'), 'bin', S.ext, S.media);
    bytes = c.data;
    S.timings.x2tToOoxmlMs = c.ms;
    log('x2t-bin-to-ooxml', { bytes: bytes.length, ms: c.ms });
  } catch (e) {
    // Safety net of the architecture: the last saved version (downloaded when the document was opened online).
    log('extract-failed', { message: e.message });
    bytes = S.cacheBytes; source = 'cache';
  }
  S.localPath = path.join(WORK, 'local', S.meta.name);
  fs.mkdirSync(path.dirname(S.localPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(S.localPath, bytes);
  await openLocal(source === 'memory'
    ? 'Mode local : connexion perdue, vos modifications sont conservées sur cet ordinateur'
    : 'Mode local : connexion perdue, dernière version enregistrée rouverte (modifications récentes perdues)');
  S.timings.switchMs = Date.now() - t0;
  S.timings.cutToLocalMs = Date.now() - S.cut.at;
  log('local-ready', { source, switchMs: S.timings.switchMs, cutToLocalMs: S.timings.cutToLocalMs, localPath: S.localPath });
  setMode('local', { source });
}

async function openLocal(banner) {
  const t = Date.now();
  await x2t.ready;
  const c = x2t.convert(fs.readFileSync(S.localPath), S.ext, 'bin');
  const key = 'L' + Date.now().toString(36);
  docs.set(key, { editorBin: c.data, media: c.media, ext: S.ext, name: S.meta.name });
  S.localKey = key;
  const info = { key, ext: S.ext, documentType: TYPES[S.ext], title: S.meta.name, media: Object.keys(c.media), banner, mode: 'local',
    userName: S.publicName, compactHeader: true };
  infoByWc.set(mainWin.webContents.id, info);
  const ready = waitReady(mainWin.webContents);
  await mainWin.loadURL('oo://editor/local/host.html');
  await ready;
  S.timings.localOpenMs = Date.now() - t;
  log('local-open', { x2tMs: c.ms, ms: Date.now() - t });
}

// Local save (Ctrl+S in the local editor, or before upload): memory -> x2t -> local copy.
async function saveLocal(bin) {
  const c = x2t.convert(Buffer.from(bin, 'latin1'), 'bin', S.ext, docs.get(S.localKey).media);
  fs.writeFileSync(S.localPath, c.data);
  return { bytes: c.data.length, ms: c.ms };
}
ipcMain.handle('otl:save', async (_e, { bin }) => {
  const r = await saveLocal(bin);
  log('local-save', { path: S.localPath, ...r });
  return { path: S.localPath, bytes: r.bytes };
});

// ---------------------------------------------------------------- network back -> upload -> online
async function networkBack() {
  if (S.mode !== 'local') return;
  setMode('uploading');
  const t0 = Date.now();
  try {
    const x = await extract(mainWin.webContents);
    const sv = await saveLocal(x.bin);
    log('local-save', { reason: 'before-upload', extractMs: x.totalMs, ...sv });
    const local = fs.readFileSync(S.localPath);
    // Reading the file makes the platform ask OnlyOffice to save a session still open on it (others' changes).
    const revBeforeRead = (await fileMeta()).rev;
    const td = Date.now();
    const d = await api('GET', `/files/download/${FILE_ID}`, { raw: true });
    let cur = await fileMeta();
    log('force-save-read', { status: d.status, ms: Date.now() - td, forced: cur.rev !== revBeforeRead, rev: cur.rev });
    // The DS only notices that our connection is gone after its socket.io ping timeout (pingInterval 25 s + pingTimeout
    // 20 s), then saves the session after savetimeoutdelay (5 s): until then the session is open (a forcesave saves it
    // but does not close it) or closing (a forcesave is refused, "document is not live"). A PUT before the final save
    // would be followed by that save, which the platform stores as a "(2)" copy. So, within that window after the cut,
    // wait for the next version written by OnlyOffice (the final save) or the end of the window.
    const settleUntil = S.cut ? S.cut.at + SETTLE_MS : 0;
    if (Date.now() < settleUntil) {
      const tw = Date.now(), startRev = cur.rev;
      log('wait-session-close', { maxMs: settleUntil - tw, startRev });
      while (Date.now() < settleUntil) {
        await new Promise(r => setTimeout(r, 1000));
        cur = await fileMeta();
        if (cur.rev !== startRev) break;
      }
      S.timings.settleWaitMs = Date.now() - tw;
      log('session-closed-or-timeout', { waitedMs: S.timings.settleWaitMs, rev: cur.rev, uploadedBy: cur.uploadedBy, finalSaveSeen: cur.rev !== startRev });
    }
    let base = S.R0, why = 'unchanged';
    if (cur.rev !== S.R0) {
      const byOO = cur.uploadedBy && cur.uploadedBy.slug === OO_SLUG;
      const alone = S.cut && S.cut.participants != null && S.cut.participants <= 1;
      // A version written by OnlyOffice after the cut, while we were alone in the session, holds only changes we had
      // sent before the cut: they are all in our local copy, so it is not a divergence. (Heuristic: see NOTES.md.)
      if (byOO && alone) { base = cur.rev; why = 'own-session-save'; } else why = 'modified-by-others';
    }
    log('upload-decision', { R0: S.R0, current: cur.rev, uploadedBy: cur.uploadedBy, why, base, aloneAtCut: S.cut && S.cut.participants });
    const tp = Date.now();
    const md5 = crypto.createHash('md5').update(local).digest('base64');
    const put = await api('PUT', `/files/${FILE_ID}`, { body: local,
      headers: { 'Content-Type': cur.mime || 'application/octet-stream', 'Content-MD5': md5, 'If-Match': base } });
    S.timings.putMs = Date.now() - tp;
    log('put', { status: put.status, ms: S.timings.putMs, ifMatch: base, newRev: put.json && put.json.data && put.json.data.meta.rev });
    if (put.status === 200) {
      S.timings.uploadMs = Date.now() - t0;
      log('uploaded', { uploadMs: S.timings.uploadMs, rev: put.json.data.meta.rev });
      if (NO_RETURN) { setMode('local', { uploaded: true }); return; }
      const tr = Date.now();
      await openOnline(mainWin, 'return', { download: false });
      S.cacheBytes = local;
      S.timings.returnOnlineMs = Date.now() - tr;
      log('returned-online', { ms: S.timings.returnOnlineMs, keyChanged: S.ooKeys.at(-1) !== S.ooKeys.at(-2), keys: S.ooKeys });
    } else if (put.status === 412) {
      await uploadConflictCopy(local, cur);
      S.timings.uploadMs = Date.now() - t0;
    } else {
      throw new Error(`PUT -> ${put.status} ${put.buf.toString('utf8').slice(0, 200)}`);
    }
  } catch (e) {
    S.lastError = e.message;
    log('upload-error', { message: e.stack });
    setMode('local', { uploadError: e.message });
  }
}

async function uploadConflictCopy(local, cur) {
  const ext = path.extname(cur.name), stem = cur.name.slice(0, -ext.length);
  const day = new Date().toISOString().slice(0, 10);
  for (let i = 1; i < 20; i++) {
    const name = `${stem} (conflit ${S.publicName} ${day}${i > 1 ? ' ' + i : ''})${ext}`;
    const r = await api('POST', `/files/${cur.dirId}?Type=file&Name=${encodeURIComponent(name)}`, { body: local,
      headers: { 'Content-Type': cur.mime || 'application/octet-stream', 'Content-MD5': crypto.createHash('md5').update(local).digest('base64') } });
    if (r.status === 409) continue;
    if (r.status !== 201) throw new Error(`conflict copy upload -> ${r.status}`);
    S.conflict = { id: r.json.data.id, name };
    log('conflict-copy', { id: r.json.data.id, name });
    setMode('divergence', { conflict: name });
    const text = `Modifié par d’autres pendant votre absence : votre version est enregistrée à côté, « ${name} »`;
    await mainWin.webContents.executeJavaScript(`window.otlSetBanner(${JSON.stringify(text)}, 'divergence', [{ id: 'open-online', label: 'Ouvrir la version collaborative' }])`);
    return;
  }
  throw new Error('no free conflict name');
}

ipcMain.handle('otl:action', async (_e, name) => {
  log('action', { name });
  if (name === 'open-online' && S.mode === 'divergence') await openOnline(mainWin, 'user-choice');
});

// ---------------------------------------------------------------- loops: probe, editor watch, metadata
async function probe() {
  let ok = false;
  try { const r = await net.fetch(INSTANCE + '/version', { cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }); ok = r.ok; } catch {}
  if (ok !== S.probeOk) log('probe', { ok });
  S.probeOk = ok;
  if (ok) { S.probeOks++; S.probeFails = 0; } else { S.probeFails++; S.probeOks = 0; }
  if (!ok && S.mode === 'online') signal('probe');
  if (ok && S.probeOks >= 2 && S.mode === 'local' && !NO_RETURN && !S.uploadedOnce) { S.uploadedOnce = true; networkBack(); }
}
async function watchLoop() {
  if (!['online'].includes(S.mode) || !mainWin) return;
  let w;
  try { w = await pollWatch(mainWin.webContents); } catch { return; }
  if (!w) return;
  if (w.participants != null && w.participants !== S.participants) { log('participants', { participants: w.participants, editors: w.editors }); S.participants = w.participants; }
  for (const e of w.ev) log('editor-event', { name: e.name, data: e.data, at: new Date(e.t).toISOString() });
  if (w.disconnected && !S.editorDisconnected) { S.editorDisconnected = true; signal('editor'); }
}
async function metaLoop() {
  if (S.mode !== 'online') return;
  try {
    const m = await fileMeta();
    if (S.mode === 'online' && m.rev !== S.R0) { log('rev-changed-online', { from: S.R0, to: m.rev, uploadedBy: m.uploadedBy }); S.R0 = m.rev; S.meta = m; }
  } catch {}
}
const every = (ms, fn) => { let busy = false; setInterval(async () => { if (busy) return; busy = true; try { await fn(); } finally { busy = false; } }, ms); };

// ---------------------------------------------------------------- app
ipcMain.handle('otl:info', e => infoByWc.get(e.sender.id));
ipcMain.on('otl:log', (e, event, data) => {
  log('renderer:' + event, { wc: e.sender.id, ...data });
  // Official DocsAPI signal of the online editor: onInfo({ connection: 'disconnected' | 'reconnecting' | 'connected' }).
  if (event === 'editor:info' && data && data.data && /disconnected|reconnecting/.test(data.data.connection || '')
      && infoByWc.get(e.sender.id) && infoByWc.get(e.sender.id).mode === 'online' && mainWin && e.sender.id === mainWin.webContents.id) signal('onInfo', { connection: data.data.connection });
  if (event === 'editor:documentReady') { const r = readyWaiters.get(e.sender.id); if (r) { readyWaiters.delete(e.sender.id); r(); } }
});

function newWindow(title, x = 0) {
  const win = new BrowserWindow({ width: 1400, height: 900, x, y: 0, title,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: false } });
  win.webContents.on('will-prevent-unload', e => e.preventDefault()); // switching away from an editor with unsent changes
  win.webContents.on('render-process-gone', (_e, d) => log('render-gone', d));
  win.webContents.on('console-message', e => { if (e.level === 'error' && !/favicon|service ?worker|themes\.json/i.test(e.message)) log('console', { message: String(e.message).slice(0, 300) }); });
  return win;
}

globalThis.otlSwitch = {
  S, binContains,
  // Collaborative check: a second editor window on the same document (new GET /office/:id/open -> same session key).
  async openSecondWindow() {
    const w2 = newWindow('Twake — 2e fenêtre', 0);
    const o = await api('GET', `/office/${FILE_ID}/open`);
    const a = o.json.data.attributes, oo = a.onlyoffice;
    infoByWc.set(w2.webContents.id, { mode: 'online', apiUrl: oo.url.replace(/\/$/, '') + '/web-apps/apps/api/documents/api.js',
      config: { document: oo.document, documentType: oo.documentType, token: oo.token, editorConfig: { ...oo.editor, user: { name: a.public_name + ' (2e fenêtre)' } } },
      banner: 'En ligne (collaboratif) — 2e fenêtre' });
    const ready = waitReady(w2.webContents);
    await w2.loadURL('oo://editor/local/online.html');
    await ready;
    log('second-window-ready', { key: oo.document.key, sameKey: oo.document.key === S.ooKey });
    return { id: w2.id, key: oo.document.key, sameKey: oo.document.key === S.ooKey };
  },
  async extractContains(winId, texts) {
    const w = BrowserWindow.fromId(winId);
    const x = await extract(w.webContents);
    return { chars: x.chars, ms: x.totalMs, head: x.head, found: Object.fromEntries(texts.map(t => [t, binContains(x.bin, t)])) };
  },
  mainWinId: () => mainWin && mainWin.id,
};

app.whenReady().then(async () => {
  log('start', { electron: process.versions.electron, instance: INSTANCE, file: FILE_ID, graceMs: GRACE_MS, noSwitch: NO_SWITCH });
  protocol.handle('oo', handle);
  mainWin = newWindow('Twake Desktop NG — OnlyOffice (spike bascule)', 0);
  every(PROBE_MS, probe);
  every(WATCH_MS, watchLoop);
  every(META_POLL_MS, metaLoop);
  try { await openOnline(mainWin, 'start'); } catch (e) { S.lastError = e.message; log('open-error', { message: e.stack }); setMode('error'); }
});
app.on('window-all-closed', () => app.quit());
