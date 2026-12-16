// Round-trip comparison of two x2t-wasm builds (ours vs. the previous resource), outside the app.
// Usage: node infra/x2t-wasm/compare.mjs <x2t dir A> <x2t dir B> <out dir> <file>...
// For each file: file -> internal format (bin) -> OOXML with A and with B, and the cross reads (bin of A read
// by B, bin of B read by A: same internal format version). Checks that every conversion succeeds and that the
// text of the documents (paragraphs, cells, slides) is the same as the original's. Report: <out>/compare.md.
// Each file runs in its own process (TIMEOUT_S, default 90 s): a converter stuck in a loop is reported, not waited.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const one = process.argv[2] === '--one';
const [dirA, dirB, out, ...files] = process.argv.slice(one ? 3 : 2);
if (!files.length) { console.error('usage: compare.mjs <x2t dir A> <x2t dir B> <out dir> <file>...'); process.exit(2); }
fs.mkdirSync(out, { recursive: true });
const require = createRequire(import.meta.url);

function load(dir) {
  const M = require(path.resolve(dir, 'x2t.js'));
  return new Promise((resolve, reject) => {
    if (M.calledRun) return resolve(M);
    M.onRuntimeInitialized = () => resolve(M);
    M.onAbort = e => reject(new Error('abort ' + e));
  });
}
function rmrf(FS, p) {
  if (!FS.analyzePath(p).exists) return;
  if (FS.isDir(FS.stat(p).mode)) { for (const e of FS.readdir(p)) if (e !== '.' && e !== '..') rmrf(FS, `${p}/${e}`); FS.rmdir(p); }
  else FS.unlink(p);
}
// Same parameters as app/src/office/x2t-worker.ts.
function convert(M, input, from, to, media = {}) {
  process.stderr.write(`@stage ${M === globalThis.__A ? 'A' : 'B'} ${from}->${to}\n`);
  const FS = M.FS;
  rmrf(FS, '/working');
  for (const d of ['/working', '/working/media', '/working/fonts', '/working/themes']) FS.mkdir(d);
  try { FS.mkdir('/tmp'); } catch { /* exists */ }
  const inName = `/working/in.${from}`, outName = `/working/out.${to}`;
  FS.writeFile(inName, input);
  for (const [n, b] of Object.entries(media)) FS.writeFile(`/working/media/${n}`, b);
  FS.writeFile('/working/params.xml', '<?xml version="1.0" encoding="utf-8"?><TaskQueueDataConvert xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
    + `<m_sFileFrom>${inName}</m_sFileFrom><m_sFileTo>${outName}</m_sFileTo><m_sFontDir>/working/fonts/</m_sFontDir><m_sThemeDir>/working/themes</m_sThemeDir><m_bIsNoBase64>true</m_bIsNoBase64></TaskQueueDataConvert>`);
  const t = Date.now();
  const rc = M.ccall('main1', 'number', ['string'], ['/working/params.xml']);
  if (rc !== 0) throw new Error(`x2t ${from}->${to} exit ${rc}`);
  const m = {};
  for (const f of FS.readdir('/working/media')) if (f !== '.' && f !== '..') m[f] = FS.readFile(`/working/media/${f}`).slice();
  return { data: FS.readFile(outName).slice(), media: m, ms: Date.now() - t };
}

// Minimal zip reader (central directory, stored/deflate).
function unzip(buf) {
  const b = Buffer.from(buf);
  let e = b.length - 22;
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) return null;
  const n = b.readUInt16LE(e + 10); let p = b.readUInt32LE(e + 16);
  const files = {};
  for (let i = 0; i < n; i++) {
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), nl = b.readUInt16LE(p + 28),
      xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), off = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nl);
    const lnl = b.readUInt16LE(off + 26), lxl = b.readUInt16LE(off + 28);
    const data = b.subarray(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize);
    files[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    p += 46 + nl + xl + cl;
  }
  return files;
}
const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');
// Text of a document: words of its text runs (docx w:t, pptx a:t, xlsx shared/inline strings + cell values).
function text(buf, ext) {
  const z = unzip(buf);
  if (!z) return null;
  const parts = Object.keys(z).filter(n =>
    ext === 'docx' ? /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(n)
      : ext === 'xlsx' ? /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/.test(n)
        : ext === 'pptx' ? /^ppt\/slides\/slide\d+\.xml$/.test(n) : false).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const re = ext === 'docx' ? /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g : ext === 'pptx' ? /<a:t>([^<]*)<\/a:t>/g : /<(?:t|v)(?:\s[^>]*)?>([^<]*)<\/(?:t|v)>/g;
  const words = [];
  for (const n of parts) for (const m of z[n].toString('utf8').matchAll(re)) words.push(...unescape(m[1]).split(/\s+/).filter(Boolean));
  return words;
}
const target = ext => ({ docx: 'docx', odt: 'docx', doc: 'docx', rtf: 'docx', xlsx: 'xlsx', ods: 'xlsx', xls: 'xlsx', pptx: 'pptx', odp: 'pptx', ppt: 'pptx' })[ext];
const same = (a, b) => a && b && a.length === b.length && a.every((w, i) => w === b[i]);
// Cell values may be re-serialised (1 vs 1.0): compare xlsx as sorted multisets of words.
const sameSet = (a, b) => a && b && same([...a].sort(), [...b].sort());

if (one) {
  const A = await load(dirA), B = await load(dirB);
  globalThis.__A = A;
  process.stdout.write(JSON.stringify(await compareOne(A, B, files[0])) + '\n');
  process.exit(0);
}
const rows = [];
let failures = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [new URL(import.meta.url).pathname, '--one', dirA, dirB, out, f],
    { encoding: 'utf8', timeout: Number(process.env.TIMEOUT_S || 90) * 1000, stdio: ['ignore', 'pipe', 'pipe'] });
  const line = r.stdout.split('\n').filter(l => l.startsWith('{"file"')).pop();
  const row = line ? JSON.parse(line) : { file: path.basename(f), size: fs.statSync(f).size,
    error: (r.error?.code === 'ETIMEDOUT' ? `pas de réponse en ${process.env.TIMEOUT_S || 90} s` : `processus arrêté (${r.status ?? r.signal})`)
      + ` pendant ${(r.stderr.match(/@stage (.*)/g) ?? ['?']).pop().replace('@stage ', '')}` };
  if (row.error || row.textAB !== 'identique' || row.textOrig.startsWith('DIFF')) failures++;
  rows.push(row);
  console.log(JSON.stringify(row));
}

async function compareOne(A, B, f) {
  const ext = path.extname(f).slice(1).toLowerCase(), to = target(ext), base = path.basename(f);
  const row = { file: base, size: fs.statSync(f).size };
  try {
    const input = fs.readFileSync(f);
    const ia = convert(A, input, ext, 'bin'), ib = convert(B, input, ext, 'bin');
    row.binA = ia.data.length; row.binB = ib.data.length; row.msA = ia.ms; row.msB = ib.ms;
    row.headA = Buffer.from(ia.data.subarray(0, 8)).toString('latin1').replace(/[^ -~]/g, ''); row.headB = Buffer.from(ib.data.subarray(0, 8)).toString('latin1').replace(/[^ -~]/g, '');
    const oa = convert(A, ia.data, 'bin', to, ia.media), ob = convert(B, ib.data, 'bin', to, ib.media);
    const xab = convert(B, ia.data, 'bin', to, ia.media), xba = convert(A, ib.data, 'bin', to, ib.media);
    for (const [k, v] of Object.entries({ A: oa, B: ob, AB: xab, BA: xba })) fs.writeFileSync(path.join(out, `${base}.${k}.${to}`), v.data);
    const orig = ext === to ? text(input, ext) : null, ta = text(oa.data, to), tb = text(ob.data, to), tab = text(xab.data, to), tba = text(xba.data, to);
    const eq = to === 'xlsx' ? sameSet : same;
    row.words = ta?.length;
    row.textAB = eq(ta, tb) && eq(ta, tab) && eq(ta, tba) ? 'identique' : 'DIFFERENT';
    row.textOrig = orig ? (eq(orig, ta) ? 'identique' : `DIFFERENT (${orig.length} → ${ta?.length} mots)`) : '(autre format)';
    row.outA = oa.data.length; row.outB = ob.data.length;
  } catch (e) {
    row.error = String(e.message ?? e);
  }
  return row;
}
const md = ['| Fichier | Taille | bin A / B (octets) | en-tête A / B | A ms / B ms | sortie A / B | mots | texte A = B = croisés | texte = original |', '|---|---|---|---|---|---|---|---|---|',
  ...rows.map(r => r.error ? `| ${r.file} | ${r.size} | **erreur** : ${r.error} | | | | | | |`
    : `| ${r.file} | ${r.size} | ${r.binA} / ${r.binB} | ${r.headA} / ${r.headB} | ${r.msA} / ${r.msB} | ${r.outA} / ${r.outB} | ${r.words} | ${r.textAB} | ${r.textOrig} |`)];
fs.writeFileSync(path.join(out, 'compare.md'), `A = ${dirA}\nB = ${dirB}\n\n${md.join('\n')}\n`);
console.log(`${files.length} files, ${failures} with differences or errors -> ${path.join(out, 'compare.md')}`);
process.exit(failures ? 1 : 0);
