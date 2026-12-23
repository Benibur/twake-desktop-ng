// Traffic capture of the Twake applications (offline apps stream, step 1: docs/specs/applications-hors-ligne.md § 7).
// Logs in to a test instance, opens each application on a few routes, optionally runs scripted actions, and records
// every request of the page to the space and to the application hosts (method, path, query, JSON body of POSTs,
// status, realtime subscriptions). Tokens are never written: the Authorization header is dropped, query parameters
// and JSON fields named like a token are masked.
// Usage: node tests/stack/apps-traffic.mjs <instance> <out-dir> [app…]   (password from ~/.config/tdesk/stack.env)
// Output: <out-dir>/<app>.json (raw requests) and <app>-<n>.png (screenshots); summary: apps-traffic-summary.py.
import { createRequire } from 'module'; import os from 'os'; import fs from 'fs';
const require = createRequire(os.homedir() + '/.local/share/mk-shot/');
const { chromium } = require('playwright-core');

const [INSTANCE, OUT, ...only] = process.argv.slice(2);
if (!INSTANCE || !OUT) { console.error('usage: apps-traffic.mjs <instance> <out-dir> [app…]'); process.exit(2); }
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.config/tdesk/stack.env', 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
const S = process.env.TDESK_STACK_DOMAIN || 'cozy.tdesk.dev.sonadresse.com';
const SPACE = `https://${INSTANCE}.${S}`;
const appUrl = slug => `https://${INSTANCE}-${slug}.${S}`;
fs.mkdirSync(OUT, { recursive: true });

const wait = ms => ({ wait: ms });
// Scenarios: a list of steps per application. `go`: hash route; `click`/`fill`: Playwright selectors (best effort,
// a missing element is logged and skipped); `wait`: ms.
const SCENARIOS = {
  home: [{ go: '/' }, wait(8000)],
  drive: [{ go: '/#/folder' }, wait(6000), { go: '/#/recent' }, wait(4000)],
  contacts: [
    { go: '/' }, wait(8000),
    { label: 'create', click: 'button:has-text("Créer")' }, wait(2500),
    { fill: ['input[name="givenName"]', 'Hors'] }, { fill: ['input[name="familyName"]', 'Ligne'] },
    { fill: ['input[name="email[0].email"], input[name="email[0].address"], input[type="email"]', 'hors.ligne@example.invalid'] },
    { click: 'button[type="submit"]' }, wait(4000),
    { go: '/' }, wait(4000),
    { label: 'search', click: 'main input[type="text"], input[placeholder="Rechercher"] >> nth=1' }, { type: 'Hors' }, wait(3000),
    { label: 'open', click: 'text=Hors Ligne' }, wait(4000),
    { label: 'favorite', click: '[aria-label="Favoris"]' }, wait(3000),
    { label: 'edit', click: '[aria-label="Modifier"]' }, wait(2500),
    { fill: ['input[name="company"]', 'Linagora'] }, { click: 'button[type="submit"]' }, wait(4000),
    { label: 'delete', click: '[aria-label="Supprimer"]' }, wait(2000),
    { click: '[role="dialog"] button:has-text("Supprimer")' }, wait(4000),
    { label: 'trash', go: '/#/trash' }, wait(4000),
  ],
  notes: [
    { go: '/' }, wait(8000),
    { label: 'create', click: 'button:has-text("Ajouter une note")' }, wait(8000),
    { type: 'Note hors ligne' }, wait(6000),
    { go: '/' }, wait(5000),
    { label: 'reopen', click: 'text=Nouvelle note >> nth=0' }, wait(6000),
  ],
  photos: [{ go: '/#/photos' }, wait(8000), { go: '/#/albums' }, wait(5000)],
  settings: [
    { go: '/#/menu' }, wait(6000), { go: '/#/profile' }, wait(4000), { go: '/#/storage' }, wait(3000),
    { go: '/#/connectedDevices' }, wait(3000), { go: '/#/sessions' }, wait(3000), { go: '/#/permissions/slug' }, wait(3000),
    { go: '/#/permissions/data' }, wait(3000),
  ],
  passwords: [{ go: '/' }, wait(10000)],
  store: [{ go: '/#/discover' }, wait(8000), { go: '/#/myapps' }, wait(4000)],
};

const TOKEN_KEY = /token|secret|passw|passphrase|^code$|^key$|^sig|signature|session_?id/i;
function maskQuery(u) {
  for (const k of [...u.searchParams.keys()]) if (TOKEN_KEY.test(k)) u.searchParams.set(k, '***');
  return u;
}
function maskJson(v) {
  if (Array.isArray(v)) return v.map(maskJson);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, TOKEN_KEY.test(k) && typeof x === 'string' ? '***' : maskJson(x)]));
  return v;
}
function body(req) {
  const raw = req.postData();
  if (!raw) return null;
  try { return maskJson(JSON.parse(raw)); } catch { return raw.length > 300 ? `<${raw.length} bytes>` : '<non-JSON>'; }
}

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, locale: 'fr-FR', ignoreHTTPSErrors: true });
const p = await ctx.newPage();
await p.goto(`${SPACE}/`);
await p.waitForSelector('input[type=password]', { timeout: 30000 });
await p.fill('input[type=password]', env[`PASSWORD_${INSTANCE}`]);
await p.keyboard.press('Enter');
await p.waitForURL(u => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
await p.close();

for (const [slug, steps] of Object.entries(SCENARIOS)) {
  if (only.length && !only.includes(slug)) continue;
  const page = await ctx.newPage();
  const log = []; let step = 'open';
  const origin = appUrl(slug);
  page.on('requestfinished', async req => {
    const u = new URL(req.url());
    if (u.origin !== SPACE && u.origin !== origin) return;
    if (u.origin === origin && req.resourceType() !== 'document' && req.resourceType() !== 'fetch' && req.resourceType() !== 'xhr') return;
    const res = await req.response();
    log.push({ step, host: u.origin === SPACE ? 'space' : 'app', method: req.method(), path: u.pathname, query: maskQuery(u).search, body: body(req), status: res?.status() ?? 0, type: req.resourceType() });
  });
  page.on('requestfailed', req => {
    const u = new URL(req.url());
    if (u.origin === SPACE) log.push({ step, host: 'space', method: req.method(), path: u.pathname, query: maskQuery(u).search, body: body(req), status: -1, error: req.failure()?.errorText });
  });
  page.on('websocket', ws => {
    if (!ws.url().includes('/realtime')) return;
    ws.on('framesent', f => {
      try { const m = JSON.parse(f.payload); if (m.method !== 'AUTH') log.push({ step, host: 'space', method: 'WS', path: '/realtime/', body: m, status: 101 }); } catch { /* binary */ }
    });
  });
  let n = 0;
  for (const s of steps) {
    try {
      if (s.label) step = s.label;
      if (s.go) { step = s.label ?? s.go; await page.goto(origin + s.go, { waitUntil: 'domcontentloaded', timeout: 30000 }); }
      if (s.wait) await page.waitForTimeout(s.wait);
      if (s.click) await page.locator(s.click).first().click({ timeout: 8000 });
      if (s.fill) await page.locator(s.fill[0]).first().fill(s.fill[1], { timeout: 8000 });
      if (s.type) await page.keyboard.type(s.type, { delay: 30 });
      if (s.go || s.click) { await page.waitForTimeout(500); await page.screenshot({ path: `${OUT}/${slug}-${++n}.png` }); }
    } catch (e) { console.log(`${slug}: step ${JSON.stringify(s)} skipped: ${e.message.split('\n')[0]}`); }
  }
  fs.writeFileSync(`${OUT}/${slug}.json`, JSON.stringify(log, null, 1));
  console.log(`${slug}: ${log.length} requests`);
  await page.close();
}
await b.close();
