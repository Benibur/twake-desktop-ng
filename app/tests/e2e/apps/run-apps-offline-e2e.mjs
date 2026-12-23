// E2E — Twake applications offline (stream « apps-hors-ligne », ADR 033, step 2): Contacts in its window, its data
// answered offline from the replica of the REAL twake-sync. Instance `apps` (bin/stack reset apps), its own space.
//   online   test contacts made through the data API (as the application makes them: indexes computed); Contacts
//            opened in its window (login page, password), the contacts shown; the service replicates the doctypes the
//            window read (io.cozy.contacts ok; io.cozy.contacts.groups never written: missing); manifest kept
//   offline  real network cut (ip link set eth0 down): window closed and opened again → list from the replica (local
//            /data answers, no write notice for the index service), a contact's page; a contact created on the server
//            during the cut is absent (the replica is what was read online); 403 outside the manifest from the page
//   cold     application restarted while still offline: Contacts opens from the kept page and the replica
//   back     network back: the contact created during the cut appears; test contacts deleted
// Screenshots: $OUT/screenshots/14-*.png       Report: $OUT/report-apps-offline.md
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ONLY = (process.env.ONLY || 'online,offline,cold,back').split(',').filter(Boolean);
const TOKEN = path.join(OUT, 'token.json');
const tok = JSON.parse(fs.readFileSync(TOKEN, 'utf8'));
const INSTANCE = tok.instance; // https://apps.cozy.tdesk.dev.sonadresse.com
const host = new URL(INSTANCE).host;
const [first, ...rest] = host.split('.');
const APP = slug => `https://${first}-${slug}.${rest.join('.')}/`;
const PASSWORD = process.env.TDESK_APPS_PASSWORD || '';
const DATA = '/tmp/ahl-sync', CACHE = '/tmp/ahl-cache', MNT = '/mnt/twake-apps', USER_DATA = '/tmp/ahl-ud';
const SOCK = `${DATA}/twake-sync.sock`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const results = [];
let cur = 'setup';
const check = (name, ok, detail = '') => {
  results.push({ scenario: cur, name, ok: !!ok, detail });
  console.log(`${ok ? '  ok  ' : '  FAIL'} [${cur}] ${name}${detail ? ` — ${detail}` : ''}`);
  return !!ok;
};
const metrics = {};
const waitFor = async (pred, ms = 15000, every = 250) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await pred(); if (v) return v; } catch { /* retry */ } await sleep(every); } return false; };

// ---------------------------------------------------------------- network of the container
let defaultRoute = null;
function cutNetwork() {
  const r = sh('ip', ['route', 'show', 'default']);
  if (r) defaultRoute = r;
  sh('ip', ['link', 'set', 'eth0', 'down']);
}
function restoreNetwork() {
  sh('ip', ['link', 'set', 'eth0', 'up']);
  const m = defaultRoute.match(/via (\S+) dev (\S+)/);
  sh('ip', ['route', 'replace', 'default', 'via', m[1], 'dev', m[2]]);
}
const networkUp = () => !!sh('ip', ['route', 'show', 'default']);

// ---------------------------------------------------------------- sync service (real twake-sync on apps)
const env = { ...process.env, TWAKE_TOKEN_FILE: TOKEN };
const D = ['--data-dir', DATA, '--cache-dir', CACHE];
const rpc = (method, params) => JSON.parse(sh('twake-sync', [...D, 'rpc', method, ...(params ? [JSON.stringify(params)] : [])])).result;
let mount;
function startMount() {
  for (const d of [DATA, CACHE, MNT]) fs.mkdirSync(d, { recursive: true });
  mount = spawn('twake-sync', [...D, 'mount', MNT, '--poll', '30'], { env, stdio: ['ignore', fs.openSync(path.join(LOGS, 'mount.log'), 'a'), fs.openSync(path.join(LOGS, 'mount.err.log'), 'a')] });
}

// ---------------------------------------------------------------- app
let app = null;
async function launch(label, fresh = false) {
  if (fresh) fs.rmSync(USER_DATA, { recursive: true, force: true });
  app = await electron.launch({
    executablePath: path.resolve('node_modules/electron/dist/electron'), args: ['--no-sandbox', '.'],
    env: { ...process.env, TDESK_TEST: '1', TDESK_USER_DATA: USER_DATA, TDESK_SERVICE: `socket:${SOCK}`, TDESK_OPEN: 'main',
      TDESK_TEST_ACCOUNT: JSON.stringify({ url: INSTANCE, name: 'Apps', deviceName: 'Twake Desktop NG (e2e apps hors ligne)' }),
      TDESK_TEST_TOKEN_FILE: TOKEN, TDESK_MOUNT_POINT: MNT },
  });
  app.label = label;
  app.startedAt = new Date().toISOString();
  const out = fs.createWriteStream(path.join(LOGS, `${label}.stdout.log`), { flags: 'a' });
  app.process().stdout?.on('data', d => out.write(d)); app.process().stderr?.on('data', d => out.write(d));
  await waitFor(() => app.evaluate(() => !!globalThis.__tdesk?.apps), 30000);
  return app;
}
async function closeApp() {
  if (!app) return;
  try { fs.copyFileSync(path.join(USER_DATA, 'logs', 'app.jsonl'), path.join(LOGS, `${app.label}.app.jsonl`)); } catch { /* none */ }
  const done = app.close().then(() => true, () => true);
  if (!(await Promise.race([done, sleep(8000).then(() => false)]))) { try { app.process().kill('SIGKILL'); } catch { /* gone */ } }
  app = null;
}
const hook = (fn, ...args) => app.evaluate((_e, [f, a]) => globalThis.__tdesk[f](...a), [fn, args]);
const apps = (fn, ...args) => app.evaluate((_e, [f, a]) => globalThis.__tdesk.apps[f](...a), [fn, args]);
const appLog = () => { try { return fs.readFileSync(path.join(USER_DATA, 'logs', 'app.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.ts >= app.startedAt); } catch { return []; } };
const exec = (slug, js) => apps('exec', slug, js);
const win = async slug => (await apps('state')).windows.find(w => w.slug === slug);
// Contacts puts a non-breaking space between the given and the family name.
const text = slug => exec(slug, 'document.body ? document.body.innerText : ""').then(t => String(t).replace(/\u00a0/g, ' ')).catch(() => '');
const rectOf = (slug, t) => exec(slug, `(() => {
  let best = null;
  for (const el of document.querySelectorAll('body *')) {
    if (el.textContent.replace(/\u00a0/g, ' ').trim() !== ${JSON.stringify(t)}) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height && (!best || r.width * r.height < best.a)) best = { a: r.width * r.height, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }
  return best && { x: best.x, y: best.y }; })()`);
async function shot(slug, file) {
  const w = await win(slug);
  if (!w) return;
  await app.evaluate(({ BaseWindow }, id) => { const b = BaseWindow.fromId(id); b?.show(); b?.focus(); b?.moveTop?.(); }, w.id);
  await sleep(800);
  const b = (await win(slug)).bounds;
  try { sh('import', ['-window', 'root', '-crop', `${b.width}x${b.height + 24}+${b.x}+${Math.max(0, b.y - 24)}`, '+repage', path.join(SHOTS, file)]); }
  catch (e) { console.log('screenshot failed', file, e.message); }
}
async function dump(label) {
  const st = await apps('state').catch(e => ({ error: String(e) }));
  fs.writeFileSync(path.join(LOGS, `${label}.state.json`), JSON.stringify(st, null, 2));
  for (const w of st.windows ?? []) fs.writeFileSync(path.join(LOGS, `${label}.${w.slug}.txt`), `${w.url}\n\n${await text(w.slug)}`);
}

// ---------------------------------------------------------------- platform API (test contacts)
const api = async (method, p, body) => {
  const r = await fetch(`${INSTANCE}${p}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json', 'Content-Type': 'application/json' } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
};
const STAMP = Date.now().toString(36);
/** A contact as Contacts makes it (cozy-client models/contact: the index field is computed by the application). */
const contactDoc = (given, family) => {
  const email = `${given}.${family}.${STAMP}@example.invalid`.toLowerCase();
  return { name: { givenName: given, familyName: family }, fullname: `${given} ${family}`, displayName: `${given} ${family}`,
    email: [{ address: email, primary: true }], trashed: false,
    indexes: { byFamilyNameGivenNameEmailCozyUrl: `${family}${given}${email}`.toLowerCase() } };
};
const PEOPLE = [['Zoé', `Horsligne${STAMP}`], ['Yann', `Réplique${STAMP}`], ['Xavier', `Localdata${STAMP}`]];
const LATE = ['Wanda', `Pendantlacoupure${STAMP}`];
const created = [];
const fullOf = ([g, f]) => `${g} ${f}`;
async function createContact(p) {
  const r = await api('POST', '/data/io.cozy.contacts/', contactDoc(...p));
  created.push({ id: r.id, rev: r.rev });
  return r.id;
}
async function deleteContacts() {
  for (const c of created) {
    try { const d = await api('GET', `/data/io.cozy.contacts/${c.id}`); await api('DELETE', `/data/io.cozy.contacts/${c.id}?rev=${d._rev}`); } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------- host helper (network kept during the cut)
let rpcN = 0;
async function hostApi(method, p, body) {
  const n = `${Date.now()}-${++rpcN}`;
  const dir = path.join(OUT, 'rpc');
  fs.writeFileSync(path.join(dir, `${n}.req.json`), JSON.stringify({ op: 'api', args: { method, path: p, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'Content-Type': 'application/json', Accept: 'application/json' } } }));
  const res = path.join(dir, `${n}.res.json`);
  const ok = await waitFor(() => fs.existsSync(res), 30000, 200);
  if (!ok) throw new Error('host helper: no answer');
  const out = JSON.parse(fs.readFileSync(res, 'utf8'));
  if (!out.ok) throw new Error(out.error);
  return out.result;
}

async function loginInWindow(slug) {
  const atLogin = await waitFor(async () => (await win(slug))?.url.includes('/auth/login'), 20000);
  if (!atLogin) return (await win(slug))?.url.startsWith(APP(slug));
  await waitFor(() => exec(slug, '!!document.querySelector("#password")'), 15000);
  await sleep(500);
  await exec(slug, `(() => { const p = document.querySelector('#password'); p.focus(); return true; })()`);
  await apps('type', slug, PASSWORD);
  await exec(slug, 'document.querySelector("#login-submit").click(), true');
  return waitFor(async () => (await win(slug))?.url.startsWith(APP(slug)), 30000);
}
const showsAll = async (names, ms = 30000) => waitFor(async () => { const t = await text('contacts'); return names.every(n => t.includes(n)) ? t : false; }, ms);
const replica = d => (rpc('replica.list') ?? []).find(r => r.doctype === d);

// ---------------------------------------------------------------- scenarios
async function scOnline() {
  for (const p of PEOPLE) await createContact(p);
  check('Contacts de test créés sur le serveur (API de données)', created.length === PEOPLE.length, PEOPLE.map(fullOf).join(', '));
  startMount();
  await waitFor(() => fs.existsSync(SOCK), 30000);
  await launch('online', true);
  await hook('openApp', 'contacts');
  check('Connexion dans la fenêtre Contacts', await loginInWindow('contacts'), (await win('contacts'))?.url.split('?')[0]);
  const t0 = Date.now();
  const shown = await showsAll(PEOPLE.map(fullOf), 40000);
  metrics.onlineListMs = Date.now() - t0;
  check('En ligne : les contacts de test sont affichés', !!shown, `${metrics.onlineListMs} ms`);
  await shot('contacts', '14-apps-hors-ligne-1-en-ligne.png');
  // The service replicates what the window read (ADR 033 Q4), Contacts' doctypes first.
  const rep = await waitFor(() => { const r = replica('io.cozy.contacts'); return r?.status === 'ok' && r.docs >= PEOPLE.length + 1 ? r : false; }, 60000, 1000);
  check('Réplique io.cozy.contacts à jour dans le service (replica.list)', !!rep, JSON.stringify(rep));
  const groups = replica('io.cozy.contacts.groups');
  check('io.cozy.contacts.groups jamais écrit sur le serveur : réplique « missing » (404 hors ligne, comme la stack)', groups?.status === 'missing', JSON.stringify(groups));
  const all = rpc('replica.list');
  check('Doctypes suivis : ceux lus par Contacts, jamais io.cozy.files', all.every(r => r.doctype !== 'io.cozy.files') && all.every(r => r.apps.includes('contacts')),
    all.map(r => `${r.doctype}:${r.status}`).join(', '));
  const st = await apps('state');
  check('Permissions du manifeste de Contacts gardées', (st.data?.contacts?.perms ?? 0) > 3, JSON.stringify(st.data?.contacts));
  check('Page de Contacts gardée (copies)', st.kept?.contacts?.shell === true, JSON.stringify(st.kept?.contacts ?? {}));
}

async function scOffline() {
  if (!app) { check('hors ligne : l\'application doit être lancée (scénario online)', false); return; }
  cutNetwork();
  const off = await waitFor(async () => (await apps('state')).offline, 30000, 200);
  check('Coupure réelle du réseau → état hors ligne', !!off);
  // Meanwhile, « another device » adds a contact on the server (host helper, network kept).
  const late = await hostApi('POST', '/data/io.cozy.contacts/', contactDoc(...LATE));
  if (late?.json?.id) created.push({ id: late.json.id });
  check('Pendant la coupure, un contact ajouté sur le serveur par un autre appareil', late?.status === 201, `HTTP ${late?.status}`);
  await apps('close', 'contacts');
  await waitFor(async () => !(await win('contacts')), 5000);
  const t0 = Date.now();
  await hook('openApp', 'contacts');
  const shown = await showsAll(PEOPLE.map(fullOf), 30000);
  metrics.offlineListMs = Date.now() - t0;
  check('Hors ligne, fenêtre rouverte : contacts affichés depuis la réplique', !!shown, `${metrics.offlineListMs} ms`);
  const answers = appLog().filter(e => e.event === 'data-offline-answer');
  check('Réponses /data locales (data-offline-answer)', answers.some(e => e.doctype === 'io.cozy.contacts' && e.route === 'find'),
    [...new Set(answers.map(e => `${e.doctype} ${e.route} ${e.status}`))].join(', '));
  check('Le contact ajouté pendant la coupure n\'apparaît pas (la réplique est ce qui a été lu en ligne)', !(await text('contacts')).includes(fullOf(LATE)));
  const w = await win('contacts');
  check('Bandeau « Hors ligne » de Twake Desktop NG', w?.band?.kind === 'offline', w?.band?.text);
  check('Pas d\'avis « disponible au retour du réseau » pour le service d\'index lancé par Contacts', w?.band?.kind !== 'notice',
    JSON.stringify(appLog().filter(e => e.event === 'app-offline-write-refused').map(e => e.path)));
  await shot('contacts', '14-apps-hors-ligne-2-hors-ligne.png');
  // A contact's page.
  const [g, f] = PEOPLE[0];
  const r = await waitFor(() => rectOf('contacts', fullOf(PEOPLE[0])), 10000);
  if (r) await apps('click', 'contacts', r.x, r.y, 1);
  const page = await waitFor(async () => { const t = await text('contacts'); return t.includes(`${g}.${f}.${STAMP}@example.invalid`.toLowerCase()) ? t : false; }, 15000);
  check('Hors ligne : fiche d\'un contact (adresse électronique affichée)', !!page);
  await shot('contacts', '14-apps-hors-ligne-3-fiche.png');
  // From the page itself: a doctype outside the manifest answers 403, like the stack.
  const forbidden = await exec('contacts', `(async () => { const d = JSON.parse(document.querySelector('[data-cozy]').dataset.cozy);
    const r = await fetch('https://' + d.domain + '/data/io.cozy.bank.accounts/_all_docs', { headers: { Authorization: 'Bearer ' + d.token } });
    return r.status + ' ' + (await r.text()); })()`).catch(e => String(e));
  check('Hors ligne : doctype hors du manifeste → 403 comme la stack', /^403 /.test(forbidden), forbidden.slice(0, 120));
  await dump('offline');
}

async function scCold() {
  if (networkUp()) { cutNetwork(); await sleep(2000); }
  await closeApp();
  await launch('cold');
  const off = await waitFor(async () => (await apps('state')).offline, 30000, 200);
  await hook('openApp', 'contacts');
  const shown = await showsAll(PEOPLE.map(fullOf), 40000);
  check('Démarrage à froid hors ligne : Contacts s\'ouvre avec ses contacts (page gardée + réplique)', !!off && !!shown);
  await shot('contacts', '14-apps-hors-ligne-4-froid.png');
  await dump('cold');
}

async function scBack() {
  if (!app) await launch('back');
  if (!networkUp()) restoreNetwork();
  const on = await waitFor(async () => !(await apps('state')).offline, 60000, 500);
  check('Retour du réseau : état en ligne', !!on);
  await apps('close', 'contacts').catch(() => {});
  await waitFor(async () => !(await win('contacts')), 5000);
  await hook('openApp', 'contacts');
  const shown = await showsAll([...PEOPLE, LATE].map(fullOf), 40000);
  check('En ligne : le contact ajouté pendant la coupure apparaît (la stack fait foi)', !!shown);
  const rep = await waitFor(() => (rpc('replica.docs', { doctype: 'io.cozy.contacts' })?.docs ?? []).some(d => d.fullname === fullOf(LATE)), 60000, 1000);
  check('La réplique rattrape le contact ajouté pendant la coupure', !!rep);
}

const SC = { online: scOnline, offline: scOffline, cold: scCold, back: scBack };
for (const name of ONLY) {
  cur = name;
  console.log(`\n# ${name}`);
  try { await SC[name](); }
  catch (e) { check(`${name} : déroulé`, false, String(e.stack || e).slice(0, 500)); await dump(`${name}-error`).catch(() => {}); }
}
try { if (defaultRoute && !networkUp()) restoreNetwork(); } catch { /* ignore */ }
await closeApp();
await deleteContacts();
try { mount?.kill('SIGTERM'); } catch { /* gone */ }
await sleep(1500);
try { sh('fusermount3', ['-u', MNT]); } catch { /* already unmounted */ }

const ok = results.every(r => r.ok);
fs.writeFileSync(path.join(OUT, 'report-apps-offline.md'), `# Rapport e2e — applications Twake hors ligne (ADR 033, étape 2, ${new Date().toISOString()})\n\n` +
  `Instance ${host}, conteneur tdesk-e2e, vrai twake-sync, coupure réelle du réseau.\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} [${r.scenario}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') +
  `\n\nMesures : \`${JSON.stringify(metrics)}\`\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}** (${results.filter(r => r.ok).length}/${results.length})\n`);
console.log(JSON.stringify(metrics));
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
