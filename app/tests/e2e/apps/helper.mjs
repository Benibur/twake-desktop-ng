// Host-side helper of the apps e2e (bin/e2e apps). Runs OUTSIDE the test container, so it keeps network access while
// the container's network is cut: it plays "another device" changing the space during the cut (instance alice).
//   api   {method, path, body?, headers?}  → {status, json}   (e.g. a file deleted on the server while offline)
// RPC with the in-container test through files: <OUT>/rpc/<n>.req.json -> <n>.res.json. Stops on <OUT>/rpc/stop.
// Usage: node tests/e2e/apps/helper.mjs <out-dir> <token.json>
import fs from 'node:fs';
import path from 'node:path';

const [OUT, TOKEN_FILE] = process.argv.slice(2);
const { instance, access_token: TOKEN } = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
const RPC = path.join(OUT, 'rpc');
fs.mkdirSync(RPC, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ops = {
  async api({ method, path: p, body, headers = {} }) {
    const r = await fetch(instance + p, { method, body, headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.api+json', ...headers } });
    const t = await r.text();
    let json = null; try { json = JSON.parse(t); } catch { /* not JSON */ }
    return { status: r.status, json };
  },
};

const t0 = Date.now();
while (!fs.existsSync(path.join(RPC, 'stop')) && Date.now() - t0 < 3 * 3600_000) {
  for (const f of fs.readdirSync(RPC).filter(x => x.endsWith('.req.json'))) {
    const req = path.join(RPC, f);
    let out;
    try { const { op, args } = JSON.parse(fs.readFileSync(req, 'utf8')); out = { ok: true, result: await ops[op](args) }; }
    catch (e) { out = { ok: false, error: String(e && e.stack || e) }; }
    fs.rmSync(req, { force: true });
    fs.writeFileSync(path.join(RPC, f.replace('.req.json', '.res.json')), JSON.stringify(out));
  }
  await sleep(200);
}
