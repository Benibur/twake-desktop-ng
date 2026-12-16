// Host-side helper of the office e2e (bin/e2e office). Runs OUTSIDE the test container, so it keeps network
// access while the container's network is cut. It plays "the platform side" for the test (instance claire):
//   setup     fresh folder /OTL-app-<stamp> with copies of the sample docx / xlsx / pptx
//   check     downloads a file and reports its revision, author and which markers its text contains
//   other     another client (API as claire) appends a paragraph to a docx (divergence case)
//   list      lists a folder (conflict copies, "(2)" copies)
// RPC with the in-container test through files: <OUT>/rpc/<n>.req.json -> <n>.res.json. Stops on <OUT>/rpc/stop.
// Usage: node tests/e2e/office/helper.mjs <out-dir> <token.json> <dataset dir>
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const [OUT, TOKEN_FILE, DATA] = process.argv.slice(2);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const { instance, access_token: TOKEN } = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
const RPC = path.join(OUT, 'rpc');
fs.mkdirSync(RPC, { recursive: true, mode: 0o700 });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'office-helper-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MIME = { docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };

async function api(method, p, { body, headers = {} } = {}) {
  const r = await fetch(instance + p, { method, body, headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.api+json', ...headers } });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
  return { status: r.status, buf, json };
}
const meta = async id => { const r = await api('GET', '/files/' + id); const d = r.json.data;
  return { rev: d.meta.rev, md5: d.attributes.md5sum, name: d.attributes.name, size: d.attributes.size, updatedAt: d.attributes.updated_at,
    uploadedBy: d.attributes.cozyMetadata && d.attributes.cozyMetadata.uploadedBy }; };
const textOf = buf => { const f = path.join(TMP, 'f-' + Date.now()); fs.writeFileSync(f, buf);
  try { return execFileSync('python3', ['-I', path.join(HERE, 'ooxml-text.py'), f], { encoding: 'utf8', maxBuffer: 256 << 20 }); } finally { fs.rmSync(f); } };

const ops = {
  async setup({ folder, files }) {
    const r = await api('POST', `/files/io.cozy.files.root-dir?Type=directory&Name=${encodeURIComponent(folder)}`);
    if (r.status !== 201) throw new Error('mkdir ' + r.status + ' ' + r.buf.toString().slice(0, 200));
    const dirId = r.json.data.id;
    const out = {};
    for (const [name, src] of Object.entries(files)) {
      const ext = path.extname(name).slice(1);
      let file = path.join(DATA, src);
      if (src === 'gen:fonts') { // docx in Calibri, Cambria, Arial, Times New Roman, Courier New (free font pack check)
        file = path.join(TMP, 'fonts.docx');
        execFileSync('python3', ['-I', path.join(HERE, 'docx-fonts.py'), path.join(DATA, 'Plan de lancement.docx'), file]);
      }
      const u = await api('POST', `/files/${dirId}?Type=file&Name=${encodeURIComponent(name)}`, { body: fs.readFileSync(file), headers: { 'Content-Type': MIME[ext] } });
      if (u.status !== 201) throw new Error('upload ' + u.status);
      out[name] = { id: u.json.data.id, rev: u.json.data.meta.rev };
    }
    return { dirId, files: out };
  },
  async check({ id, markers }) {
    const m = await meta(id);
    const d = await api('GET', '/files/download/' + id);
    const text = textOf(d.buf);
    return { ...m, found: Object.fromEntries(markers.map(k => [k, text.includes(k)])) };
  },
  // (Retried on 412: the final save of the app's OnlyOffice session may land between our read and our write.)
  async other({ id, marker }) {
    for (let attempt = 1; ; attempt++) {
      const m = await meta(id);
      const d = await api('GET', '/files/download/' + id);
      const a = path.join(TMP, 'a.docx'), b = path.join(TMP, 'b.docx');
      fs.writeFileSync(a, d.buf);
      execFileSync('python3', ['-I', path.join(HERE, 'docx-append.py'), a, b, `Modification d'un autre client ${marker}`]);
      const put = await api('PUT', '/files/' + id, { body: fs.readFileSync(b), headers: { 'Content-Type': MIME.docx, 'If-Match': m.rev } });
      if (put.status === 412 && attempt < 5) { await sleep(1000); continue; }
      return { status: put.status, from: m.rev, rev: put.json?.data?.meta?.rev, fromUploadedBy: m.uploadedBy, attempt };
    }
  },
  async list({ dirId }) {
    const r = await api('GET', `/files/${dirId}?page[limit]=100`);
    return (r.json.included || []).map(x => ({ id: x.id, name: x.attributes?.name, rev: x.meta?.rev }));
  },
};

console.log('office helper ready, rpc dir', RPC);
for (;;) {
  if (fs.existsSync(path.join(RPC, 'stop'))) break;
  for (const f of fs.readdirSync(RPC).filter(f => f.endsWith('.req.json'))) {
    const p = path.join(RPC, f);
    let req; try { req = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
    fs.rmSync(p);
    let res;
    try { res = { ok: true, data: await ops[req.op](req.args || {}) }; } catch (e) { res = { ok: false, error: String(e.stack || e) }; }
    fs.writeFileSync(p.replace('.req.json', '.res.json.tmp'), JSON.stringify(res));
    fs.renameSync(p.replace('.req.json', '.res.json.tmp'), p.replace('.req.json', '.res.json'));
    console.log('rpc', req.op, res.ok ? 'ok' : res.error.slice(0, 200));
  }
  await sleep(200);
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log('office helper stopped');
