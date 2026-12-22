// Mailpit of the test stack, read from the HOST (its API is only on the compose network: through `docker exec` in
// the cozy-stack container, which has curl, as infra/datasets/sharing/setup.py does). ADR 025: the 6-digit code that
// cozy-stack e-mails to confirm the full scope of a desktop client (« Code de confirmation »).
//   import { flagshipCode } from './mailpit.mjs'                  (host scripts)
//   node tests/e2e/mailpit.mjs serve <out-dir>                    RPC for the tests in the container:
//        <out>/rpc/<n>.req.json {op: "flagshipCode", args: {email, since}} -> <n>.res.json; stops on <out>/rpc/stop
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CONTAINER = process.env.MAILPIT_CONTAINER || 'tdesk-stack-stack-1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function api(p) {
  return JSON.parse(execFileSync('docker', ['exec', CONTAINER, 'curl', '-fsS', `http://mailpit:8025${p}`], { encoding: 'utf8' }));
}

/** The code of the newest confirmation mail sent to `email` after `since` (ms), waiting up to `timeoutMs`. */
export async function flagshipCode(email, since = 0, timeoutMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const res = api(`/api/v1/search?${new URLSearchParams({ query: `to:${email}`, limit: '10' })}`);
    for (const m of res.messages ?? []) {
      if (Date.parse(m.Created) < since - 2000) continue;
      if (!/confirmation/i.test(m.Subject ?? '')) continue;
      const full = api(`/api/v1/message/${m.ID}`);
      const code = /^\s*(\d{6})\s*$/m.exec(full.Text ?? '')?.[1];
      if (code) return code;
    }
    await sleep(1000);
  }
  throw new Error(`no confirmation code mailed to ${email} since ${new Date(since).toISOString()}`);
}

if (process.argv[2] === 'serve') {
  const RPC = path.join(process.argv[3], 'rpc');
  fs.mkdirSync(RPC, { recursive: true, mode: 0o700 });
  const ops = { flagshipCode: ({ email, since }) => flagshipCode(email, since) };
  const t0 = Date.now();
  while (!fs.existsSync(path.join(RPC, 'stop')) && Date.now() - t0 < 3 * 3600_000) {
    for (const f of fs.readdirSync(RPC).filter(x => x.endsWith('.req.json'))) {
      const req = path.join(RPC, f);
      let out;
      try { const { op, args } = JSON.parse(fs.readFileSync(req, 'utf8')); out = { ok: true, result: await ops[op](args) }; }
      catch (e) { out = { ok: false, error: String(e && e.message || e) }; }
      fs.rmSync(req, { force: true });
      fs.writeFileSync(path.join(RPC, f.replace('.req.json', '.res.json')), JSON.stringify(out));
    }
    await sleep(200);
  }
}
