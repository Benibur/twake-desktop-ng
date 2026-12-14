// Host-side helper of the online switch e2e (scripts/online-e2e.sh). Runs OUTSIDE the test container, so it keeps
// network access while the container's network is cut. It plays "the platform side" for the test:
//   upload      fresh copy of a sample document in claire's /OTL-bascule folder
//   monitor     polls the file's revisions every second (timeline of the versions written by OnlyOffice, by us...)
//   other       another client (API as claire) modifies the file while the app is offline (divergence case)
//   check       downloads a file and reports which markers its text contains
//   list        lists the folder (conflict copies, "(2)" copies)
// RPC with the in-container test through files: <OUT>/rpc/<n>.req.json -> <OUT>/rpc/<n>.res.json. Stops on <OUT>/rpc/stop.
// Usage: node scripts/online-helper.mjs <out-dir> <token.json>
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const [OUT, TOKEN_FILE] = process.argv.slice(2);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const { instance, access_token: TOKEN } = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
const RPC = path.join(OUT, 'rpc');
fs.mkdirSync(RPC, { recursive: true, mode: 0o700 });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'otl-helper-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MIME = { docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };

async function api(method, p, { body, headers = {} } = {}) {
  const r = await fetch(instance + p, { method, body, headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.api+json', ...headers } });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch {}
  return { status: r.status, buf, json };
}
async function folderId() {
  let r = await api('GET', '/files/metadata?Path=' + encodeURIComponent('/OTL-bascule'));
  if (r.status === 404) r = await api('POST', '/files/io.cozy.files.root-dir?Type=directory&Name=OTL-bascule');
  return r.json.data.id;
}
const meta = async id => { const r = await api('GET', '/files/' + id); const d = r.json.data;
  return { rev: d.meta.rev, md5: d.attributes.md5sum, name: d.attributes.name, size: d.attributes.size, updatedAt: d.attributes.updated_at,
    uploadedBy: d.attributes.cozyMetadata && d.attributes.cozyMetadata.uploadedBy, oldVersions: (d.relationships && d.relationships.old_versions && d.relationships.old_versions.data || []).length }; };
const textOf = buf => { const f = path.join(TMP, 'f-' + Date.now()); fs.writeFileSync(f, buf);
  try { return execFileSync('python3', ['-I', path.join(HERE, 'ooxml-text.py'), f], { encoding: 'utf8', maxBuffer: 256 << 20 }); } finally { fs.rmSync(f); } };

const monitors = new Map();
const ops = {
  async upload({ src, name }) {
    const dir = await folderId();
    const body = fs.readFileSync(src);
    const ext = path.extname(name).slice(1);
    const r = await api('POST', `/files/${dir}?Type=file&Name=${encodeURIComponent(name)}`, { body, headers: { 'Content-Type': MIME[ext] } });
    if (r.status !== 201) throw new Error('upload ' + r.status + ' ' + r.buf.toString().slice(0, 200));
    return { id: r.json.data.id, rev: r.json.data.meta.rev, dirId: dir, name };
  },
  async monitor({ id, file }) {
    let last = null; const st = { stop: false };
    monitors.set(id, st);
    (async () => {
      while (!st.stop) {
        try {
          const m = await meta(id);
          if (!last || m.rev !== last.rev) { fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), t: Date.now(), ...m }) + '\n'); last = m; }
        } catch (e) { fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), error: e.message }) + '\n'); }
        await sleep(1000);
      }
    })();
    return { ok: true };
  },
  async unmonitor({ id }) { const st = monitors.get(id); if (st) st.stop = true; return { ok: true }; },
  // Another client modifies the document while the app is offline (download, append a paragraph, PUT If-Match).
  async other({ id, marker }) {
    const m = await meta(id);
    const d = await api('GET', '/files/download/' + id);
    const a = path.join(TMP, 'a.docx'), b = path.join(TMP, 'b.docx');
    fs.writeFileSync(a, d.buf);
    execFileSync('python3', ['-I', path.join(HERE, 'docx-append.py'), a, b, `Modification d'un autre client ${marker}`]);
    const put = await api('PUT', '/files/' + id, { body: fs.readFileSync(b), headers: { 'Content-Type': MIME.docx, 'If-Match': m.rev } });
    return { status: put.status, from: m.rev, rev: put.json && put.json.data && put.json.data.meta.rev, fromUploadedBy: m.uploadedBy };
  },
  async check({ id, markers }) {
    const m = await meta(id);
    const d = await api('GET', '/files/download/' + id);
    const text = textOf(d.buf);
    return { ...m, found: Object.fromEntries(markers.map(k => [k, text.includes(k)])) };
  },
  async list({ dirId, prefix }) {
    const r = await api('GET', `/files/${dirId}?page[limit]=100`);
    return (r.json.included || r.json.data.relationships.contents.data || []).map(x => ({ id: x.id, name: x.attributes && x.attributes.name }))
      .filter(x => !prefix || (x.name || '').startsWith(prefix));
  },
};

console.log('otl helper ready, rpc dir', RPC);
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
for (const st of monitors.values()) st.stop = true;
fs.rmSync(TMP, { recursive: true, force: true });
console.log('otl helper stopped');
