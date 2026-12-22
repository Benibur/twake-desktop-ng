// Full-scope account of a test instance (ADR 025), obtained like the wizard does, without a browser: register a
// desktop client, log in (password hashed as the login page does), authorize with scope `*`, confirm with the 6-digit
// code mailed by cozy-stack (read in Mailpit), consent, exchange the code (PKCE). Prints the account JSON in the schema
// of the secret store (core/README.md « Compte et jetons »; same as `bin/stack account`). Runs on the HOST.
// Usage: node tests/e2e/full-account.mjs https://alice.cozy.tdesk.dev.sonadresse.com <password> > token.json
import crypto from 'node:crypto';
import os from 'node:os';
import { flagshipCode } from './mailpit.mjs';

const [INSTANCE, PASSWORD] = process.argv.slice(2);
if (!INSTANCE || !PASSWORD) { console.error('usage: full-account.mjs <instance url> <password>'); process.exit(2); }
const REDIRECT = 'http://localhost/twake-desktop-ng/oauth/callback';
const host = new URL(INSTANCE).hostname;
const email = `${host.split('.')[0]}@example.invalid`;

// Minimal cookie jar (the space's session and CSRF cookies).
const jar = new Map();
async function req(url, init = {}) {
  const headers = { ...(init.headers ?? {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
  const r = await fetch(url, { ...init, headers, redirect: 'manual' });
  for (const c of r.headers.getSetCookie?.() ?? []) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    const v = kv.slice(i + 1);
    if (/max-age=-1|expires=thu, 01 jan 1970/i.test(c) || v === '') jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), v);
  }
  return r;
}
const attr = (html, re) => { const m = re.exec(html); if (!m) throw new Error(`not found in page: ${re}`); return m[1].replace(/&#43;/g, '+').replace(/&amp;/g, '&'); };
const form = o => new URLSearchParams(o).toString();
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

// 1. Client (desktop), as the wizard registers it.
const client = await (await req(`${INSTANCE}/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: `tdesk-tests (full) ${os.hostname()} ${Date.now()}`, client_kind: 'desktop', software_id: 'github.com/Benibur/twake-desktop-ng' }) })).json();
if (!client.client_id) throw new Error(`register: ${JSON.stringify(client)}`);

// 2. Login (password hashed like assets/scripts/password-helpers.js: PBKDF2-SHA256 twice, base64).
const loginPage = await (await req(`${INSTANCE}/auth/login`)).text();
const salt = attr(loginPage, /data-salt="([^"]*)"/), iterations = Number(attr(loginPage, /data-iterations="(\d+)"/));
const csrf = attr(loginPage, /id="csrf_token"[^>]*value="([^"]*)"/);
let pass = PASSWORD;
if (iterations > 0) {
  const master = crypto.pbkdf2Sync(Buffer.from(PASSWORD, 'utf8'), Buffer.from(salt, 'utf8'), iterations, 32, 'sha256');
  pass = crypto.pbkdf2Sync(master, Buffer.from(PASSWORD, 'utf8'), 1, 32, 'sha256').toString('base64');
}
const login = await req(`${INSTANCE}/auth/login`, { method: 'POST', headers: { ...FORM, Accept: 'application/json' },
  body: form({ passphrase: pass, 'trusted-device-token': '', 'long-run-session': '0', redirect: '', csrf_token: csrf }) });
if (login.status >= 400) throw new Error(`login: HTTP ${login.status} ${await login.text()}`);

// 3. Authorize with the full scope: cozy-stack first asks for the code mailed to the owner.
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const state = crypto.randomBytes(8).toString('hex');
const q = new URLSearchParams({ client_id: client.client_id, response_type: 'code', scope: '*', state, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' });
const since = Date.now();
let page = await (await req(`${INSTANCE}/auth/authorize?${q}`)).text();
if (page.includes('confirm-flagship-form')) {
  const token = attr(page, /id="confirm-token"[^>]*value="([^"]*)"/);
  const code = await flagshipCode(email, since);
  const c = await req(`${INSTANCE}/auth/clients/${client.client_id}/flagship`, { method: 'POST', headers: FORM, body: form({ code, token }) });
  if (c.status !== 204) throw new Error(`flagship confirmation: HTTP ${c.status} ${await c.text()}`);
  page = await (await req(`${INSTANCE}/auth/authorize?${q}`)).text();
}
// 4. Consent.
const csrf2 = attr(page, /name="csrf_token"[^>]*value="([^"]*)"/);
const allow = await req(`${INSTANCE}/auth/authorize`, { method: 'POST', headers: FORM,
  body: form({ state, client_id: client.client_id, redirect_uri: REDIRECT, scope: '*', response_type: 'code', csrf_token: csrf2, code_challenge: challenge, code_challenge_method: 'S256' }) });
const loc = allow.headers.get('location') ?? '';
const authCode = new URL(loc.replace(/#$/, ''), INSTANCE).searchParams.get('code');
if (!authCode) throw new Error(`authorize: HTTP ${allow.status} ${loc}`);
// 5. Tokens.
const tok = await (await req(`${INSTANCE}/auth/access_token`, { method: 'POST', headers: { ...FORM, Accept: 'application/json' },
  body: form({ grant_type: 'authorization_code', code: authCode, client_id: client.client_id, client_secret: client.client_secret, code_verifier: verifier }) })).json();
if (!tok.access_token) throw new Error(`access_token: ${JSON.stringify(tok)}`);
// The web session used here is ended (only the tokens are kept).
await req(`${INSTANCE}/auth/login`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok.access_token}` } }).catch(() => {});
process.stdout.write(JSON.stringify({ version: 1, instance: INSTANCE, client_id: client.client_id, client_secret: client.client_secret,
  registration_access_token: client.registration_access_token, access_token: tok.access_token, refresh_token: tok.refresh_token, scope: tok.scope, updated_at: Date.now() / 1000 }) + '\n');
