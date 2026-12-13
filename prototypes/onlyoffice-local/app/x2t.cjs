// Thin wrapper around CryptPad's x2t WebAssembly build (github.com/cryptpad/onlyoffice-x2t-wasm).
// Works in plain Node and in the Electron main process. One wasm instance, conversions are serialized.
//   const x2t = require('./x2t.cjs'); await x2t.ready;
//   const { data, media } = x2t.convert(buffer, 'docx', 'bin');   // OOXML -> editor internal format (+ images)
//   const { data } = x2t.convert(binBuffer, 'bin', 'docx');       // editor internal format -> OOXML
const path = require('node:path');

const X2T_DIR = process.env.X2T_DIR || path.resolve(__dirname, '../vendor/dl/x2t');

let M;
const ready = new Promise((resolve, reject) => {
  // x2t.js is an Emscripten "classic" build: in CommonJS it declares its own local `Module` and exports it.
  M = require(path.join(X2T_DIR, 'x2t.js'));
  if (M.calledRun) return resolve();
  M.onRuntimeInitialized = () => resolve();
  M.onAbort = e => reject(new Error('x2t abort: ' + e));
});

function rmrf(FS, p) {
  if (!FS.analyzePath(p).exists) return;
  if (FS.isDir(FS.stat(p).mode)) {
    for (const e of FS.readdir(p)) if (e !== '.' && e !== '..') rmrf(FS, p + '/' + e);
    FS.rmdir(p);
  } else FS.unlink(p);
}

// Convert `input` (Buffer/Uint8Array/string) from extension `from` to `to` ('bin' = Editor.bin).
// `inputMedia` = { name: Buffer } images referenced by an Editor.bin input.
// Returns { data: Buffer, media: { 'image1.png': Buffer, ... }, ms }.
function convert(input, from, to, inputMedia = {}) {
  if (!M) throw new Error('x2t not ready');
  const FS = M.FS;
  rmrf(FS, '/working');
  for (const d of ['/working', '/working/media', '/working/fonts', '/working/themes']) FS.mkdir(d);
  try { FS.mkdir('/tmp'); } catch {}
  const inName = `/working/in.${from}`, outName = `/working/out.${to}`;
  FS.writeFile(inName, typeof input === 'string' ? input : new Uint8Array(input));
  // Editor.bin references images as media/<name>: x2t expects them next to the input, like in the DS cache folder.
  for (const [n, buf] of Object.entries(inputMedia)) FS.writeFile('/working/media/' + n, new Uint8Array(buf));
  FS.writeFile('/working/params.xml', '<?xml version="1.0" encoding="utf-8"?>'
    + '<TaskQueueDataConvert xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
    + `<m_sFileFrom>${inName}</m_sFileFrom><m_sFileTo>${outName}</m_sFileTo>`
    + '<m_sFontDir>/working/fonts/</m_sFontDir><m_sThemeDir>/working/themes</m_sThemeDir>'
    + '<m_bIsNoBase64>true</m_bIsNoBase64></TaskQueueDataConvert>');
  const t = Date.now();
  const rc = M.ccall('main1', 'number', ['string'], ['/working/params.xml']);
  if (rc !== 0) throw new Error(`x2t ${from} -> ${to} failed, exit code ${rc}`);
  const data = Buffer.from(FS.readFile(outName));
  const media = {};
  for (const f of FS.readdir('/working/media')) if (f !== '.' && f !== '..') media[f] = Buffer.from(FS.readFile('/working/media/' + f));
  return { data, media, ms: Date.now() - t };
}

module.exports = { ready, convert };
