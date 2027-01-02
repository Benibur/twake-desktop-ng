// End-to-end tests of the Twake applications in windows (lot 8). Runs INSIDE tdesk-e2e (bin/e2e apps), against the
// test stack, instance alice (writes only in a folder /E2E-hors-ligne-<stamp> created for the run, then deleted):
//   launcher   GET /apps/ through the app (all installed applications)
//   online     Drive window: login page in the window (shared persistent partition), Drive online, folder opened,
//              links (other application → its window, external → browser), error reports blocked, office document
//              → our editor, session kept after a restart (no second login)
//   offline    real network cut (ip link set eth0 down): band, cold reload of Drive answered by the REAL twake-sync
//              (tree.list / item.info) and the copies kept online, folder contents == service, PDF preview from
//              the cache, unsupported write refused (favourite: « disponible au retour du réseau »), other app →
//              "needs network"; Drive's « Installez Twake Drive pour ordinateur » banner hidden (G.5); search from
//              Drive's own search field by words of a docx's text → /files/search answered by the local full-text index
//   writes     offline, from Drive's own interface: new folder, upload, rename, move, trash of a file and of a folder
//              → done in the mount (temporary ids, queue of the service), visible after a cold reload offline
//   back       network back: band « Connexion rétablie », the service sends the offline changes, then automatic
//              reload, Drive online again; the server has them (same ids for renamed/moved/trashed items, one copy of
//              each new item, same content)
//   views      (folder /E2E-vues-<stamp>, created for the run then deleted) online visit of Récents / Favoris /
//              Partages and of a file without preview (« Installez l'outil de synchronisation » hidden), then
//              changes on the server (new favourite, new file) seen by the service only, real cut:
//              Récents and Favoris answered by the service (files.query), Partages from the sharings kept by the service
//              (P6 b: a folder shared after the visit is listed in « Par moi » offline), empty folder, very long
//              and non-ASCII names, thumbnail made on this device, 200 MB file read with HTTP ranges and streamed
//              (memory of the main process measured), 200 MB upload from Drive streamed to the mount, file deleted
//              on the server during the cut (by the host helper) still opened from this device; checked at `back`:
//              200 MB upload on the server (md5), deleted file gone from Drive
//   cold       Drive never opened on this computer (copies removed, web session kept): background prefetch (package
//              of the current Drive version + hidden visit), real cut, Drive opens offline (folders, Récents, PDF)
//   autologin  (ADR 025) full-scope account of alice (token-full.json, made on the host with the e-mail code read in
//              Mailpit): empty partition → Drive opens signed in by a session code (no login page), after a restart
//              too; session ended on the server (cookie kept) → restored silently; « browser » open (simulated): the
//              address carries a single-use code that opens a session once; no code in the app's logs
//   home       (P37, P41) « Accueil » = the home application: tray menu (« Ouvrir Twake », « Rechercher… »), activation
//              (second instance), copies kept online (no token in them), real cut: band, page from the copies, write
//              refused (« disponible au retour du réseau »), Store tile → "needs network", cold start offline, network
//              back (reload, « est à jour »); P56: empty profile, background prefetch of Home (package + hidden
//              visit, nothing again when the version is unchanged), then cold start offline from the prefetch only
//   logout     (P47) « Déconnecter cet appareil » with no application window open: the web session of the partition
//              disappears from the account's sessions (GET /settings/sessions, token-sessions.json), partition emptied
// Screenshots: $OUT/screenshots/12-*.png       Report: $OUT/report-apps.md
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ONLY = (process.env.ONLY || 'launcher,online,views,offline,writes,back,cold,autologin,home,logout').split(',').filter(Boolean);
const TOKEN = path.join(OUT, 'token.json');
const tok = JSON.parse(fs.readFileSync(TOKEN, 'utf8'));
const INSTANCE = tok.instance; // https://alice.cozy.tdesk.dev.sonadresse.com
const host = new URL(INSTANCE).host;
const [first, ...rest] = host.split('.');
const APP = slug => `https://${first}-${slug}.${rest.join('.')}/`;
const PASSWORD = process.env.TDESK_APPS_PASSWORD || '';
const DATA = '/tmp/apps-sync', CACHE = '/tmp/apps-cache', MNT = '/mnt/twake-alice', USER_DATA = '/tmp/apps-ud';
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
  if (r) defaultRoute = r; // already cut: the route noted at the first cut stays
  sh('ip', ['link', 'set', 'eth0', 'down']);
  return Date.now();
}
function restoreNetwork() {
  sh('ip', ['link', 'set', 'eth0', 'up']);
  const m = defaultRoute.match(/via (\S+) dev (\S+)/);
  sh('ip', ['route', 'replace', 'default', 'via', m[1], 'dev', m[2]]);
  return Date.now();
}
const networkUp = () => !!sh('ip', ['route', 'show', 'default']);

// ---------------------------------------------------------------- sync service (real twake-sync on alice)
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
let appUserData = USER_DATA;
async function launch(label, fresh = false, { userData = USER_DATA, token = TOKEN } = {}) {
  if (fresh) fs.rmSync(userData, { recursive: true, force: true });
  appUserData = userData;
  app = await electron.launch({
    executablePath: path.resolve('node_modules/electron/dist/electron'), args: ['--no-sandbox', '.'],
    env: { ...process.env, TDESK_TEST: '1', TDESK_USER_DATA: userData, TDESK_SERVICE: `socket:${SOCK}`, TDESK_OPEN: 'main',
      TDESK_TEST_ACCOUNT: JSON.stringify({ url: INSTANCE, name: 'Alice', deviceName: 'Twake Desktop NG (e2e apps)' }),
      TDESK_TEST_TOKEN_FILE: token, TDESK_MOUNT_POINT: MNT, XDG_DATA_HOME: `${userData}-xdg` },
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
  try { fs.copyFileSync(path.join(appUserData, 'logs', 'app.jsonl'), path.join(LOGS, `${app.label}.app.jsonl`)); } catch { /* none */ }
  const done = app.close().then(() => true, () => true);
  if (!(await Promise.race([done, sleep(8000).then(() => false)]))) { try { app.process().kill('SIGKILL'); } catch { /* gone */ } }
  app = null;
}
const hook = (fn, ...args) => app.evaluate((_e, [f, a]) => globalThis.__tdesk[f](...a), [fn, args]);
const apps = (fn, ...args) => app.evaluate((_e, [f, a]) => globalThis.__tdesk.apps[f](...a), [fn, args]);
const appLog = () => { try { return fs.readFileSync(path.join(appUserData, 'logs', 'app.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.ts >= app.startedAt); } catch { return []; } };
const exec = (slug, js) => apps('exec', slug, js);
const win = async slug => (await apps('state')).windows.find(w => w.slug === slug);

/** Page text of an application window. */
const text = slug => exec(slug, 'document.body ? document.body.innerText : ""').catch(() => '');
/** Center of the first visible element whose own text is `t` (page coordinates), or null. */
const rectOf = (slug, t) => exec(slug, `(() => {
  // Smallest visible element whose whole text is t (Drive splits a file name and its extension in two spans).
  let best = null;
  for (const el of document.querySelectorAll('body *')) {
    if (el.textContent.trim() !== ${JSON.stringify(t)}) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height && (!best || r.width * r.height < best.a)) best = { a: r.width * r.height, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }
  return best && { x: best.x, y: best.y }; })()`);
async function clickText(slug, t, count = 1) {
  const r = await waitFor(() => rectOf(slug, t), 15000);
  if (!r) throw new Error(`no element "${t}" in ${slug}`);
  await apps('click', slug, r.x, r.y, count);
  return r;
}
/** Opens an item of Drive with a double click; `opened` waits for its effect. Drive takes two clicks for a double one when
 *  Date.now() has grown by less than 400 ms in between (useOnLongPress): a busy computer spends longer on the first, and the
 *  item is just selected. The clock of the page is therefore stopped until the second click has been handled. */
async function openItem(t, opened) {
  const r = await waitFor(() => rectOf('drive', t), 15000);
  if (!r) return false;
  await exec('drive', `(() => {
    const now = Date.now, at = now();
    let clicks = 0;
    Date.now = () => at;
    addEventListener('click', function count() {
      if (++clicks < 2) return;
      removeEventListener('click', count, true);
      setTimeout(() => { Date.now = now; });
    }, true);
  })()`);
  await apps('click', 'drive', r.x, r.y, 2);
  return opened();
}

/** Real screen capture of an application window (X11), with the window manager's title bar. */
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

/** Drive's desktop-client banner: present in the page (Drive renders it) but not displayed (our style rule). */
const bannerState = () => exec('drive', `(() => { const el = [...document.querySelectorAll('[role=alert]')].find(e => /Installez Twake Drive/.test(e.textContent));
  return el ? (el.getClientRects().length ? 'affichée' : 'dans la page, masquée') : 'absente de la page'; })()`).catch(e => String(e));
const bannerHidden = async () => !!(await waitFor(async () => !(await text('drive')).includes('Installez Twake Drive') && (await text('drive')).includes('Documents'), 10000));

/** Waits for the Drive list to show `names` (all). */
const showsAll = async (names, ms = 20000) => waitFor(async () => { const t = await text('drive'); return names.every(n => t.includes(n)) ? t : false; }, ms);

// ---------------------------------------------------------------- platform API (setup and checks of the writes)
const api = async (method, p, body, headers = {}) => {
  const r = await fetch(`${INSTANCE}${p}`, { method, body, headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/vnd.api+json', ...headers } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
};
const apiCreate = async (dirId, name, content) => (await api('POST', `/files/${dirId}?Type=${content === undefined ? 'directory' : 'file'}&Name=${encodeURIComponent(name)}`,
  content, content === undefined ? {} : { 'Content-Type': 'text/plain' })).data.id;
/** Children of a folder on the server (all pages). */
async function apiChildren(id) {
  const out = [];
  let next = `/files/${id}?page[limit]=100`;
  while (next) {
    const r = await api('GET', next);
    out.push(...(r.included ?? []).map(d => ({ id: d.id, name: d.attributes.name, type: d.attributes.type, md5: d.attributes.md5sum, trashed: d.attributes.trashed })));
    next = r.links?.next ?? null;
  }
  return out;
}
/** Folder of the "writes" scenario, made online before the run (server ids noted). */
const W = { name: `E2E-hors-ligne-${Date.now().toString(36)}`, ids: {} };
const WN = { rename: 'A renommer.txt', renamed: 'Renommé hors ligne.txt', move: 'A deplacer.txt', target: 'Cible', trashFile: 'A supprimer.txt',
  trashDir: 'Dossier a supprimer', newDir: 'Nouveau hors ligne', upload: 'Envoi hors ligne.txt' };
const UPLOAD = `Contenu envoyé hors ligne depuis la fenêtre Drive (${new Date().toISOString()})\n`.repeat(20);

/** Folder of the "views" scenario (edge cases, large files), made online before the run. */
const V = { name: `E2E-vues-${Date.now().toString(36)}`, ids: {} };
const VN = { empty: 'Dossier vide', long: `${'Nom très long éàüß '.repeat(8)}— 日本語 ${'x'.repeat(20)}.txt`, accents: 'Été — 日本語 ñ ç ø.txt',
  fav: 'Favori hors ligne.txt', after: 'Créé après la visite.txt', image: 'Image locale.png', image2: 'Image après la visite.png', big: 'Gros fichier 200 Mo.bin',
  deleted: 'Supprimé sur le serveur.txt', bigUp: 'Envoi 200 Mo hors ligne.bin', shared: 'Partagé après la visite' };
const BIG = 200 * 1024 * 1024;
/** Content of the 200 MB files: byte i = i & 255 (ranges checkable). */
const pattern = n => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = i & 255; return b; };
const md5Of = b => crypto.createHash('md5').update(b).digest('base64');
let BIG_MD5 = null;
async function md5File(p) { const h = crypto.createHash('md5'); for await (const c of fs.createReadStream(p, { highWaterMark: 1 << 20 })) h.update(c); return h.digest('base64'); }

// ---------------------------------------------------------------- host helper (network kept during the cut)
let rpcN = 0;
async function hostApi(method, p, body) {
  const n = `${Date.now()}-${++rpcN}`;
  const dir = path.join(OUT, 'rpc');
  fs.writeFileSync(path.join(dir, `${n}.req.json.tmp`), JSON.stringify({ op: 'api', args: { method, path: p, body } }));
  fs.renameSync(path.join(dir, `${n}.req.json.tmp`), path.join(dir, `${n}.req.json`));
  const res = path.join(dir, `${n}.res.json`);
  if (!await waitFor(() => fs.existsSync(res), 30000, 200)) throw new Error('host helper: no answer');
  const out = JSON.parse(fs.readFileSync(res, 'utf8'));
  if (!out.ok) throw new Error(out.error);
  return out.result;
}

// ---------------------------------------------------------------- setup
try {
  if (ONLY.includes('views')) {
    V.id = await apiCreate('io.cozy.files.root-dir', V.name);
    V.ids.empty = await apiCreate(V.id, VN.empty);
    for (const k of ['long', 'accents', 'fav', 'deleted']) V.ids[k] = await apiCreate(V.id, VN[k], `contenu de ${VN[k]}\n`);
    V.ids.image = (await api('POST', `/files/${V.id}?Type=file&Name=${encodeURIComponent(VN.image)}`,
      fs.readFileSync('/repo/infra/datasets/small/tree/Projets/Lancement 2027/Logo-v3.png'), { 'Content-Type': 'image/png' })).data.id;
    const big = pattern(BIG);
    BIG_MD5 = md5Of(big);
    V.ids.big = (await api('POST', `/files/${V.id}?Type=file&Name=${encodeURIComponent(VN.big)}`, big, { 'Content-Type': 'application/octet-stream' })).data.id;
    check('Dossier du scénario « vues » créé sur le serveur (vide, nom long, accents, image, 200 Mo…)', !!V.ids.big, `/${V.name}`);
  }
  if (ONLY.includes('writes')) {
    W.id = await apiCreate('io.cozy.files.root-dir', W.name);
    W.ids.target = await apiCreate(W.id, WN.target);
    W.ids.trashDir = await apiCreate(W.id, WN.trashDir);
    await apiCreate(W.ids.trashDir, 'dedans.txt', 'x');
    for (const k of ['rename', 'move', 'trashFile']) W.ids[k] = await apiCreate(W.id, WN[k], `contenu de ${WN[k]}\n`);
    check('Dossier du scénario d\'écritures créé sur le serveur', !!W.id, `/${W.name} (${Object.keys(W.ids).length + 1} éléments)`);
  }
  const sync = spawnSync('twake-sync', [...D, 'sync'], { env, encoding: 'utf8' });
  check('twake-sync sync (alice)', sync.status === 0, (sync.stdout || sync.stderr).trim().slice(0, 160));
  startMount();
  check('montage FUSE du Drive d\'alice', await waitFor(() => fs.existsSync(path.join(MNT, 'Documents')), 30000), MNT);
  await waitFor(() => { try { rpc('status'); return true; } catch { return false; } }, 20000);
  rpc('pin', { path: '/Documents' });
  const ready = await waitFor(() => rpc('tree.list', { path: '/Documents', files: true }).every(n => n.type !== 'file' || n.offline_state === 'up_to_date'), 60000);
  check('/Documents épinglé et téléchargé (disponible hors ligne)', ready, JSON.stringify(rpc('tree.list', { path: '/Documents', files: true }).map(n => [n.name, n.offline_state])));
  if (V.id) {
    rpc('pin', { path: `/${V.name}` });
    const vr = await waitFor(() => rpc('tree.list', { path: `/${V.name}`, files: true }).every(n => n.type !== 'file' || n.offline_state === 'up_to_date'), 120000, 1000);
    check(`/${V.name} épinglé et téléchargé (dont 200 Mo)`, vr, JSON.stringify(rpc('tree.list', { path: `/${V.name}`, files: true }).map(n => [n.name.slice(0, 20), n.offline_state])));
  }
  const it = rpc('item.info', { path: '/Documents' });
  check('item.info du service (Linux) : identifiant, chemin, parent', it.id && it.path === '/Documents' && it.dir_id === 'io.cozy.files.root-dir', JSON.stringify(it).slice(0, 200));
} catch (e) { check('mise en place', false, String(e.stack || e).slice(0, 400)); }

const DOCS = () => rpc('tree.list', { path: '/Documents', files: true }).map(n => n.name);
const ROOT = () => rpc('tree.list', { path: '/', files: true }).filter(n => !n.id.startsWith('local.')).map(n => n.name);

// ---------------------------------------------------------------- scenarios
async function scLauncher() {
  await launch('launcher', true);
  const l = await hook('listApps');
  const get = async p => (await (await fetch(`${INSTANCE}${p}`, { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/vnd.api+json' } })).json()).data;
  const flags = (await get('/settings/flags')).attributes;
  const hidden = [...(flags['apps.hidden'] ?? []), ...(flags['apps.hidden-in-home'] ?? [])].map(s => s.toLowerCase());
  const server = (await get('/apps/')).map(d => d.attributes.slug).filter(s => s !== 'onboarding' && !hidden.includes(s));
  const slugs = l.apps.map(a => a.slug);
  check('Lanceur : toutes les applications installées sur l\'espace (GET /apps/), sauf onboarding et celles que l\'espace cache (GET /settings/flags)',
    server.every(s => slugs.includes(s)) && !slugs.some(s => hidden.includes(s)) && slugs[0] === 'drive', `${slugs.join(', ')} (serveur : ${server.length} ; cachées : ${hidden.join(', ') || 'aucune'})`);
  check('Lanceur : icônes chargées', l.apps.filter(a => a.icon).length >= Math.min(3, l.apps.length), `${l.apps.filter(a => a.icon).length}/${l.apps.length}`);
  check('Liste gardée pour l\'usage hors ligne (apps.json)', fs.existsSync(path.join(USER_DATA, 'apps.json')));
  await closeApp();
}

async function loginInWindow(slug) {
  const t0 = Date.now();
  const atLogin = await waitFor(async () => (await win(slug))?.url.includes('/auth/login'), 20000);
  check(`Sans session web : page de connexion de l'espace dans la fenêtre ${slug}`, atLogin, (await win(slug))?.url.split('?')[0]);
  if (!atLogin) return false;
  await waitFor(() => exec(slug, '!!document.querySelector("#password")'), 15000);
  await sleep(500);
  await shot(slug, '12-apps-0-connexion.png');
  await exec(slug, `(() => { const p = document.querySelector('#password'); p.focus(); return true; })()`);
  await apps('type', slug, PASSWORD);
  await exec(slug, 'document.querySelector("#login-submit").click(), true');
  const back = await waitFor(async () => (await win(slug))?.url.startsWith(APP(slug)), 30000);
  metrics.loginMs = Date.now() - t0;
  return back;
}

/** The window shows its application's icon (drawn from the space's icon, kept as PNG and .ico), and on Linux gets its
 *  own X11 class and hidden desktop entry, so that the desktop shows it under that icon. */
async function checkWindowIcon(slug) {
  const ok = await waitFor(async () => (await win(slug))?.icon === 'app', 20000);
  const dir = path.join(appUserData, 'icons');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith(`${slug}-`)) : [];
  check(`Fenêtre ${slug} : icône de l'application (PNG et .ico gardés pour le hors ligne)`, ok && files.some(f => f.endsWith('-256.png')) && files.some(f => f.endsWith('.ico')),
    `${(await win(slug))?.icon}, ${files.length} fichier(s)`);
  const id = `app.twake.desktop.ng.${slug}`;
  const entry = path.join(`${appUserData}-xdg`, 'applications', `${id}.desktop`);
  const classed = await waitFor(() => appLog().some(e => e.event === 'window-class' && e.id === id && e.ok), 10000);
  const ids = spawnSync('sh', ['-c', 'for w in $(xprop -root _NET_CLIENT_LIST | sed "s/.*# //; s/,//g"); do xprop -id $w WM_CLASS; done'], { encoding: 'utf8' }).stdout;
  const text = fs.existsSync(entry) ? fs.readFileSync(entry, 'utf8') : '';
  check(`Fenêtre ${slug} (Linux) : classe X11 propre et entrée de bureau cachée avec l'icône et la commande --app`,
    !!classed && ids.includes(`"${id}"`) && /NoDisplay=true/.test(text) && text.includes(`StartupWMClass=${id}`) && /Icon=\/.*-256\.png/.test(text) && text.includes(`--app=${slug}`),
    `${ids.split('\n').filter(l => l.includes('twake')).join(' ; ').slice(0, 300)} | ${text.split('\n').filter(l => /^(Exec|Icon)=/.test(l)).join(' ; ')}`);
}

async function scOnline() {
  await launch('online', !ONLY.includes('launcher'));
  await hook('openApp', 'drive');
  const w0 = await waitFor(() => win('drive'), 10000);
  check('Fenêtre Drive ouverte (une fenêtre par application)', !!w0);
  await checkWindowIcon('drive');
  if (!(await loginInWindow('drive'))) { await dump('online-login'); return; }
  const cookies = await apps('cookies');
  const sess = cookies.find(c => /^sess-/.test(c.name));
  check('Cookie de session web gardé (persistant, domaine parent, HttpOnly)', sess && !sess.session && sess.httpOnly && sess.domain.startsWith('.'), JSON.stringify(sess));
  const t0 = Date.now();
  const root = ROOT();
  const shown = await showsAll(root.slice(0, 4), 30000);
  metrics.driveOnlineMs = Date.now() - t0;
  check('Drive en ligne : racine affichée (passage au serveur à travers l\'interception)', !!shown, `${root.slice(0, 4).join(', ')} en ${metrics.driveOnlineMs} ms`);
  const w = await win('drive');
  check('Titre de la fenêtre : application et domaine', /Twake Drive — .*-drive\./.test(w.title), w.title);
  check('Bannière de Drive « Installez Twake Drive pour ordinateur » masquée (G.5)', await bannerHidden(), await bannerState());
  const docs = DOCS();
  const inDocs = await openItem('Documents', () => showsAll(docs, 20000));
  check('Drive en ligne : dossier Documents ouvert', !!inDocs, docs.join(', '));
  await sleep(1500);
  await shot('drive', '12-apps-1-drive-en-ligne.png');
  // Links: another application of the space → its window; anything else → the default browser.
  await exec('drive', `window.open(${JSON.stringify(APP('settings'))}), true`);
  const settings = await waitFor(async () => (await win('settings'))?.url.startsWith(APP('settings')), 15000);
  check('Lien vers une autre application (window.open) → sa propre fenêtre', !!settings, (await win('settings'))?.url);
  const loaded = await waitFor(async () => (await text('settings')).length > 50 && !(await win('settings')).url.includes('/auth/login'), 20000);
  check('Paramètres ouverts sans seconde connexion (session web partagée)', !!loaded, (await win('settings'))?.url.split('?')[0]);
  await apps('close', 'settings');
  await exec('drive', 'location.href = "https://www.example.org/"; true').catch(() => {});
  await exec('drive', 'window.open("https://twake.app/"); true').catch(() => {});
  await sleep(1000);
  const ext = appLog().filter(e => e.event === 'app-link-external').map(e => e.host);
  check('Liens externes → navigateur par défaut, jamais dans la fenêtre', ext.includes('www.example.org') && ext.includes('twake.app') && (await win('drive')).url.startsWith(APP('drive')), ext.join(', '));
  // Error reports (Sentry of Cozy Cloud) never leave the window.
  const r = await exec('drive', 'fetch("https://errors.cozycloud.cc/api/41/envelope/", { method: "POST", body: "{}" }).then(r => r.status, e => "error " + e.message)');
  const st = await apps('state');
  check('Rapports d\'erreurs vers errors.cozycloud.cc bloqués', r === 204 && st.stats.blocked >= 1, `réponse ${r}, ${st.stats.blocked} requête(s) bloquée(s) (dont celles de Drive)`);
  // Office document → the editor of Twake Desktop NG, not Drive's web editor.
  const docx = docs.find(n => /\.docx$/.test(n));
  if (docx) {
    const opened = await openItem(docx, () => waitFor(async () => (await hook('state')) && (await app.evaluate(() => globalThis.__tdesk.office?.sessions() ?? [])).length > 0, 20000));
    const sessions = await app.evaluate(() => globalThis.__tdesk.office?.sessions() ?? []);
    check('Document Office ouvert depuis Drive → éditeur de Twake Desktop NG (fichier du montage)', !!opened && sessions.some(s => s.store === 'mount'),
      JSON.stringify(sessions.map(s => ({ name: s.name, store: s.store, mode: s.mode }))));
    check('La fenêtre Drive reste sur le dossier (pas l\'éditeur web de Drive)', !(await win('drive')).url.includes('onlyoffice'), (await win('drive')).url);
    await sleep(3000);
    await app.evaluate(({ BrowserWindow }, n) => { for (const w of BrowserWindow.getAllWindows()) if (w.getTitle().includes(n)) w.destroy(); }, docx.replace(/\.docx$/, ''));
  }
  const s2 = await apps('state');
  metrics.cacheOnline = s2.cache; metrics.docsKnown = s2.docs;
  check('Copies des réponses utiles gardées en ligne (coquille, réglages, documents)', s2.cache?.entries > 10 && s2.docs > 5, `${s2.cache?.entries} réponses, ${(s2.cache?.bytes / 1e6).toFixed(1)} Mo, ${s2.docs} documents`);
  await closeApp();
  // Restart: the web session is still there (persistent partition), no second login.
  await launch('online-restart');
  await hook('openApp', 'drive');
  const again = await waitFor(async () => { const w = await win('drive'); return w && w.url.startsWith(APP('drive')) && (await text('drive')).includes(root[0]); }, 30000);
  check('Après redémarrage de l\'application : Drive s\'ouvre sans page de connexion', !!again, (await win('drive'))?.url.split('?')[0]);
  // Leave the app running for the offline scenario.
}

/** Offline search from Drive's own field (ADR 028, step 2): words only found in the text of the docx of /Documents (the
 *  page served offline turns on `cozy.search.stack.enabled`, `/files/search` is answered by the local index). */
async function searchOffline() {
  const docx = DOCS().find(n => /\.docx$/.test(n));
  if (!docx) { check('Hors ligne : recherche dans le contenu depuis Drive', false, 'pas de docx dans /Documents'); return; }
  const words = 'presents claire';
  const typed = await exec('drive', `(() => {
    const vis = e => e && e.offsetParent !== null;
    let el = [...document.querySelectorAll('input[type="search"], input[placeholder*="echerch" i], input[aria-label*="echerch" i]')].find(vis);
    if (!el) { const b = [...document.querySelectorAll('button, [role="button"]')].find(b => vis(b) && /echerch/i.test((b.getAttribute('aria-label') || '') + b.textContent)); if (b) b.click(); return 'opened'; }
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    el.focus(); set.call(el, ${JSON.stringify(words)}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'typed';
  })()`).catch(e => String(e));
  if (typed === 'opened') {
    await sleep(800);
    await exec('drive', `(() => { const el = [...document.querySelectorAll('input')].find(e => e.offsetParent !== null && /echerch/i.test((e.placeholder || '') + (e.getAttribute('aria-label') || '')));
      if (!el) return 'no field'; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      el.focus(); set.call(el, ${JSON.stringify(words)}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'typed'; })()`).catch(() => {});
  }
  const t0 = Date.now();
  const served = await waitFor(() => appLog().some(e => e.event === 'drive-offline-search' && e.count > 0), 15000, 200);
  const shown = await waitFor(async () => (await text('drive')).includes(docx), 15000, 200);
  metrics.offlineSearchMs = Date.now() - t0;
  check('Hors ligne : recherche dans le contenu depuis le champ de Drive (index local, /files/search)', !!served && !!shown,
    `« ${words} » → ${docx} en ${metrics.offlineSearchMs} ms ; ${JSON.stringify(appLog().filter(e => e.event === 'drive-offline-search').slice(-1)[0] ?? {})}`);
  await sleep(800);
  await shot('drive', '12-apps-21-recherche-hors-ligne.png');
  await apps('key', 'drive', 'Escape');
  await sleep(500);
}

async function scOffline() {
  if (!app) { await launch('offline'); await hook('openApp', 'drive'); await waitFor(async () => (await text('drive')).includes('Documents'), 30000); }
  else app.label = 'offline';
  const root = ROOT(), docs = DOCS();
  const t0 = cutNetwork();
  const off = await waitFor(async () => (await apps('state')).offline, 30000, 200);
  metrics.offlineDetectMs = Date.now() - t0;
  const st = await apps('state');
  check('Coupure réelle du réseau → état hors ligne (service de synchro)', !!off, `${metrics.offlineDetectMs} ms, service=${st.svcOffline}, requête échouée=${st.netDown}`);
  // Cold reload of Drive while offline: everything comes from the service and the kept copies.
  const t1 = Date.now();
  await exec('drive', 'location.href = location.origin + "/#/folder/io.cozy.files.root-dir"; location.reload(); true').catch(() => {});
  const shown = await showsAll(root, 30000);
  metrics.offlineColdMs = Date.now() - t1;
  check('Hors ligne, rechargement à froid : racine de Drive affichée depuis le service', !!shown, `${root.join(', ')} en ${metrics.offlineColdMs} ms`);
  // A change made offline shows its own band for 5 s (the upload that ends `views`), then this one comes back.
  const band = await waitFor(async () => { const b = await apps('band', 'drive'); return b?.kind === 'offline' ? b : false; }, 10000);
  check('Bandeau « Hors ligne » de Twake Desktop NG au-dessus de Drive', !!band, (band || await apps('band', 'drive'))?.text);
  const inDocs = await openItem('Documents', () => showsAll(docs, 15000));
  check('Hors ligne : dossier Documents ouvert, même contenu que le service (tree.list)', !!inDocs, docs.join(', '));
  await sleep(1200);
  await shot('drive', '12-apps-2-drive-hors-ligne.png');
  // Preview of a PDF kept on this device (content read from the mount).
  const pdf = docs.find(n => /\.pdf$/.test(n));
  if (pdf) {
    const before = (await apps('state')).stats.drive?.local ?? 0;
    const served = await openItem(pdf, () => waitFor(() => appLog().some(e => e.event === 'drive-offline-content'), 15000));
    check('Hors ligne : aperçu d\'un PDF disponible sur l\'appareil (contenu lu dans le cache du service)', !!served,
      JSON.stringify(appLog().filter(e => e.event === 'drive-offline-content').slice(-1)[0] ?? {}) + `, réponses locales ${before} → ${(await apps('state')).stats.drive?.local}`);
    await sleep(2500);
    await shot('drive', '12-apps-3-apercu-hors-ligne.png');
    await apps('key', 'drive', 'Escape');
    await sleep(800);
  }
  check('Hors ligne : bannière « Installez Twake Drive pour ordinateur » masquée (G.5)', await bannerHidden(), await bannerState());
  await searchOffline();
  // Write action not supported offline (favourite), from Drive's own interface: refused, « disponible au retour du réseau ».
  const refusedBefore = (await apps('state')).stats.drive?.refused ?? 0;
  const target = docs.find(n => /\.pdf$/.test(n)) ?? docs[0];
  let how = 'menu « Plus » introuvable';
  if (await rowMore(target)) { how = await clickMenu(['Ajouter aux favoris']); }
  const refused = await waitFor(async () => ((await apps('state')).stats.drive?.refused ?? 0) > refusedBefore, 15000);
  const nb = await apps('band', 'drive');
  check('Hors ligne : action non prise en charge (favori) refusée, bandeau « disponible au retour du réseau »', !!refused && nb?.kind === 'notice' && /retour du réseau/.test(nb.text),
    `${target} : ${how} ; ${JSON.stringify(appLog().filter(e => e.event === 'drive-offline-write-refused').slice(-1)[0] ?? {})} ; bandeau : ${nb?.text}`);
  await sleep(1500);
  await shot('drive', '12-apps-4-action-refusee.png');
  await apps('key', 'drive', 'Escape').catch(() => {});
  await dump('offline-after-refused');
  // Another application offline: "needs the network" page.
  await hook('openApp', 'settings');
  const nn = await waitFor(async () => (await win('settings'))?.needsNetwork, 10000);
  check('Autre application hors ligne : page « a besoin du réseau »', !!nn, (await apps('band', 'settings'))?.text);
  await sleep(800);
  await shot('settings', '12-apps-5-application-hors-ligne.png');
  // Listening TCP sockets of the app: only the debugging endpoints of the test harness (Playwright starts Electron
  // with a DevTools port and a Node inspector), recognised by their /json/version answer.
  const lines = sh('ss', ['-ltnpH']).split('\n').filter(l => /electron/.test(l));
  const kinds = [];
  for (const l of lines) {
    const port = /127\.0\.0\.1:(\d+)/.exec(l)?.[1];
    const v = port ? await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json()).catch(() => null) : null;
    kinds.push(v ? (v.Browser || '').split('/')[0] || 'devtools' : `autre (${l.trim().split(/\s+/)[3]})`);
  }
  check('Aucun port TCP ouvert par l\'application (ss -ltnp : seulement les points de débogage du banc de test)',
    kinds.every(k => /^(Chrome|node\.js|devtools)$/.test(k)), `${lines.length} socket(s) d'Electron : ${kinds.join(', ') || 'aucun'}`);
}

/** Drive's "Nouveau dossier" from its own toolbar (button "Créer" / "Nouveau" → "Dossier"), then a name. */
async function createFolderViaUi(name) {
  const t = await text('drive');
  for (const label of ['Créer', 'Nouveau', 'Ajouter']) {
    if (await rectOf('drive', label)) {
      await clickText('drive', label, 1);
      await sleep(800);
      for (const item of ['Dossier', 'Nouveau dossier']) {
        if (await rectOf('drive', item)) {
          await menuStill(item);
          await clickText('drive', item, 1);
          await sleep(800);
          await apps('type', 'drive', name);
          await apps('key', 'drive', 'Enter');
          return `« ${label} » → « ${item} » → ${name}`;
        }
      }
      fs.writeFileSync(path.join(LOGS, 'create-menu.txt'), await text('drive'));
      return `menu « ${label} » sans entrée « Dossier »`;
    }
  }
  fs.writeFileSync(path.join(LOGS, 'create-none.txt'), t);
  return 'pas de bouton de création trouvé';
}

/** Capture of the Drive page (diagnosis of a failed UI step). */
const snap = async label => { try { fs.writeFileSync(path.join(LOGS, `${label}-${Date.now()}.png`), Buffer.from(await apps('capture', 'drive'), 'base64')); } catch { /* none */ } };

/** Real click on the « Plus » button (actions menu) of the row that shows `name`. */
async function rowMore(name) {
  const r = await waitFor(() => exec('drive', `(() => {
    let best = null;
    for (const el of document.querySelectorAll('body *')) {
      if (el.textContent.trim() !== ${JSON.stringify(name)}) continue;
      const q = el.getBoundingClientRect();
      if (q.width && q.height && (!best || q.width * q.height < best.a)) best = { el, a: q.width * q.height };
    }
    if (!best) return null;
    const plus = e => [...e.querySelectorAll('button[aria-label="Plus"]')].filter(b => b.dataset.testid !== 'more-button');
    let e = best.el;
    while (e && plus(e).length !== 1) e = e.parentElement;
    if (!e) return null;
    const q = plus(e)[0].getBoundingClientRect();
    return { x: Math.round(q.x + q.width / 2), y: Math.round(q.y + q.height / 2) };
  })()`), 10000);
  if (!r) return false;
  await apps('click', 'drive', r.x, r.y);
  await sleep(700);
  return true;
}

/** Waits until an open menu has finished unfolding. Its entries move until then: on a busy computer, the click went to the
 *  entry that had taken the place of `label`. */
async function menuStill(label) {
  let at = null;
  await waitFor(async () => {
    const was = at;
    at = await rectOf('drive', label);
    return was && at && was.x === at.x && was.y === at.y
      && !(await exec('drive', 'document.getAnimations().some(a => a instanceof CSSTransition && a.playState === "running")'));
  }, 8000, 150);
}
/** Clicks the first entry of an open menu among `labels`. */
async function clickMenu(labels) {
  const label = await waitFor(async () => { for (const l of labels) if (await rectOf('drive', l)) return l; return false; }, 8000);
  if (!label) { fs.writeFileSync(path.join(LOGS, `menu-${Date.now()}.txt`), await text("drive")); await snap("menu"); return `aucune entrée ${labels.join(' / ')}`; }
  await menuStill(label);
  await clickText('drive', label);
  await sleep(700);
  return `« ${label} »`;
}

/** Real click on an element of the open dialog whose text matches `re` (buttons first). */
async function dialogClick(re, { dbl = false } = {}) {
  const r = await waitFor(() => exec('drive', `(() => {
    const d = [...document.querySelectorAll('[role=dialog]')].pop();
    if (!d) return null;
    const re = new RegExp(${JSON.stringify(re.source)}, ${JSON.stringify(re.flags)});
    const cands = [...d.querySelectorAll('button'), ...d.querySelectorAll('*')].filter(e => re.test(e.textContent.trim()) && e.getBoundingClientRect().width && !e.disabled);
    let best = null;
    for (const e of cands) { const q = e.getBoundingClientRect(); if (!best || (e.tagName === 'BUTTON') > (best.e.tagName === 'BUTTON') || ((e.tagName === 'BUTTON') === (best.e.tagName === 'BUTTON') && q.width * q.height < best.a)) best = { e, a: q.width * q.height }; }
    if (!best) return null;
    const q = best.e.getBoundingClientRect();
    return { x: Math.round(q.x + q.width / 2), y: Math.round(q.y + q.height / 2), t: best.e.textContent.trim().slice(0, 40) };
  })()`), 10000);
  if (!r) { fs.writeFileSync(path.join(LOGS, `dialog-${Date.now()}.txt`), await exec('drive', `([...document.querySelectorAll('[role=dialog]')].pop() || {}).innerText || 'pas de dialogue'`)); await snap("dialog"); return null; }
  await apps('click', 'drive', r.x, r.y, dbl ? 2 : 1);
  await sleep(800);
  return r.t;
}

async function scWrites() {
  if (!app || !W.id) { check('écritures : application lancée et dossier du scénario', false); return; }
  app.label = 'writes';
  if (!(await apps('state')).offline) { cutNetwork(); await waitFor(async () => (await apps('state')).offline, 30000, 200); }
  check('Écritures : la fenêtre Drive est hors ligne (réseau coupé)', (await apps('state')).offline && !networkUp());
  await exec('drive', `location.hash = '#/folder/${W.id}'; true`);
  const initial = [WN.target, WN.trashDir, WN.rename, WN.move, WN.trashFile];
  check('Hors ligne : dossier du scénario affiché', !!await showsAll(initial, 20000), `/${W.name} : ${initial.join(', ')}`);
  const kids = () => rpc('tree.list', { id: W.id, files: true });
  const nW = async () => (await apps('state')).stats.drive?.written ?? 0;
  const written = async n0 => waitFor(async () => (await nW()) > n0, 15000);
  const lastWrite = () => JSON.stringify(appLog().filter(e => /^drive-offline-write/.test(e.event)).slice(-1)[0] ?? {});
  const t0 = Date.now();

  // 1. New folder, from Drive's « Créer » menu.
  let n0 = await nW();
  let how = await createFolderViaUi(WN.newDir);
  await written(n0);
  let k = await waitFor(() => kids().find(c => c.name === WN.newDir), 5000);
  check('Hors ligne : « Créer » → « Dossier » → dossier créé dans le montage (identifiant temporaire du service)',
    k && k.id.startsWith('tmp-') && fs.statSync(path.join(MNT, W.name, WN.newDir)).isDirectory(), `${how} ; ${k?.id} ; ${lastWrite()}`);
  check('… et affiché aussitôt par Drive', !!await showsAll([WN.newDir], 10000));
  W.tmpDir = k?.id;
  await apps('key', 'drive', 'Escape').catch(() => {});

  // 2. Upload of a file (Drive's « Importer » file input).
  n0 = await nW();
  const up = await exec('drive', `(() => {
    const i = document.querySelector('input[type=file][data-testid=upload-btn]') || document.querySelector('input[type=file]');
    if (!i) return 'pas de champ fichier';
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(UPLOAD)}], ${JSON.stringify(WN.upload)}, { type: 'text/plain' }));
    i.files = dt.files;
    i.dispatchEvent(new Event('change', { bubbles: true }));
    return 'fichier donné au champ « Importer » de Drive';
  })()`);
  await written(n0);
  k = await waitFor(() => kids().find(c => c.name === WN.upload), 5000);
  const local = await waitFor(() => { try { return fs.readFileSync(path.join(MNT, W.name, WN.upload), 'utf8'); } catch { return false; } }, 5000);
  check('Hors ligne : envoi d\'un fichier → écrit dans le montage (même contenu), identifiant temporaire', k && k.id.startsWith('tmp-') && local === UPLOAD,
    `${up} ; ${k?.id} ; ${local ? `${Buffer.byteLength(local)} octets` : 'absent'} ; ${lastWrite()}`);
  check('… et affiché par Drive', !!await showsAll([WN.upload], 10000));
  await sleep(1500);
  await apps('key', 'drive', 'Escape').catch(() => {});

  // 3. Rename (row menu « Renommer », Drive's inline field).
  n0 = await nW();
  how = (await rowMore(WN.rename)) ? await clickMenu(['Renommer']) : 'menu « Plus » introuvable';
  const field = await waitFor(() => exec('drive', `(() => { const a = document.activeElement; if (!a || a.tagName !== 'INPUT') return false; a.select(); return a.value; })()`), 8000);
  if (field) { await apps('type', 'drive', WN.renamed); await sleep(300); await apps('key', 'drive', 'Enter'); }
  await written(n0);
  k = await waitFor(() => kids().find(c => c.name === WN.renamed), 5000);
  check('Hors ligne : « Renommer » → renommé dans le montage, même identifiant (serveur)', k?.id === W.ids.rename && !kids().some(c => c.name === WN.rename),
    `${how}, champ « ${field} » ; ${k?.id} ; ${lastWrite()}`);
  check('… et affiché par Drive', !!await showsAll([WN.renamed], 10000));

  // 4. Move (row menu « Déplacer vers… », Drive's folder picker).
  n0 = await nW();
  how = (await rowMore(WN.move)) ? await clickMenu(['Déplacer vers…', 'Déplacer']) : 'menu « Plus » introuvable';
  await sleep(1200);
  fs.writeFileSync(path.join(LOGS, 'move-dialog.txt'), await exec('drive', `([...document.querySelectorAll('[role=dialog]')].pop() || {}).innerText || 'pas de dialogue'`));
  const into = await dialogClick(new RegExp(`^${WN.target}$`));
  await sleep(1200);
  fs.writeFileSync(path.join(LOGS, 'move-dialog-2.txt'), await exec('drive', `([...document.querySelectorAll('[role=dialog]')].pop() || {}).innerText || 'pas de dialogue'`));
  const btn = await dialogClick(/^Déplacer/);
  await written(n0);
  k = await waitFor(() => rpc('tree.list', { id: W.ids.target, files: true }).find(c => c.name === WN.move), 5000);
  check('Hors ligne : « Déplacer vers… » → déplacé dans « Cible » par le montage, même identifiant', k?.id === W.ids.move && !kids().some(c => c.name === WN.move),
    `${how} → « ${into} » → « ${btn} » ; ${lastWrite()}`);
  await apps('key', 'drive', 'Escape').catch(() => {});
  await sleep(500);

  // 5. Trash: a file, then a folder with its contents (row menu « Supprimer », Drive's confirmation).
  for (const key of ['trashFile', 'trashDir']) {
    n0 = await nW();
    how = (await rowMore(WN[key])) ? await clickMenu(['Supprimer', 'Mettre à la corbeille']) : 'menu « Plus » introuvable';
    const ok = await dialogClick(/^(Supprimer|Mettre à la corbeille)$/i);
    await written(n0);
    const gone = await waitFor(() => !kids().some(c => c.name === WN[key]) && !fs.existsSync(path.join(MNT, W.name, WN[key])), 5000);
    check(`Hors ligne : « Supprimer » ${key === 'trashDir' ? 'un dossier et son contenu' : 'un fichier'} → retiré du montage (corbeille Twake au retour du réseau)`, !!gone,
      `${how} → « ${ok} » ; ${lastWrite()}`);
  }
  metrics.offlineWritesMs = Date.now() - t0;
  const ops = rpc('ops.list');
  const kinds = ops.map(o => o.kind);
  check('File du service : les opérations attendent le réseau (création, envoi, renommage/déplacement, corbeille)',
    ['mkdir', 'upload', 'move', 'trash'].every(x => kinds.includes(x)), kinds.join(', '));
  metrics.queuedOps = ops.length;

  // 6. Cold reload, still offline: Drive shows the new state, entirely from the service.
  await exec('drive', `location.href = location.origin + '/#/folder/${W.id}'; location.reload(); true`).catch(() => {});
  const after = [WN.target, WN.newDir, WN.upload, WN.renamed];
  const shown = await showsAll(after, 30000);
  const t = await text('drive');
  check('Hors ligne, après rechargement : Drive montre le nouvel état (service), sans les éléments déplacés ou supprimés',
    !!shown && ![WN.rename, WN.move, WN.trashFile, WN.trashDir].some(n => t.includes(n)), after.join(', '));
  await sleep(1000);
  await shot('drive', '12-apps-8-ecritures-hors-ligne.png');
  await exec('drive', `location.hash = '#/folder/${W.ids.target}'; true`);
  check('Hors ligne : « Cible » contient l\'élément déplacé', !!await showsAll([WN.move], 15000));
  // Back to Documents for the network-return scenario (it checks the reload keeps the folder shown).
  const docsId = rpc('item.info', { path: '/Documents' }).id;
  await exec('drive', `location.hash = '#/folder/${docsId}'; true`);
  await showsAll(DOCS(), 15000);
  await dump('writes-end');
}

async function scBack() {
  if (!app) { check('retour du réseau : application lancée', false); return; }
  app.label = 'back';
  const reloadsBefore = (await apps('state')).stats.reloadsAfterReturn;
  const localBefore = (await apps('state')).stats.local;
  const t0 = restoreNetwork();
  const info = await waitFor(async () => { const b = await apps('band', 'drive'); return b?.kind === 'online' ? b : false; }, 40000, 100);
  metrics.backDetectMs = Date.now() - t0;
  check('Retour du réseau : information visible « Connexion rétablie »', !!info, `${info?.text} (${metrics.backDetectMs} ms)`);
  await sleep(300);
  await shot('drive', '12-apps-6-reseau-retabli.png');
  const reloaded = await waitFor(async () => (await apps('state')).stats.reloadsAfterReturn > reloadsBefore, 70000);
  metrics.backReloadMs = Date.now() - t0;
  check('Retour du réseau : fenêtre Drive rechargée automatiquement', !!reloaded, `${metrics.backReloadMs} ms après le retour du réseau`);
  const wrote = W.id && ONLY.includes('writes');
  if (wrote) {
    const sent = await waitFor(() => appLog().find(e => e.event === 'apps-offline-changes-sent'), 70000);
    const st0 = rpc('status');
    check('Modifications hors ligne envoyées par le service AVANT le rechargement de Drive (file vide)', sent?.sent === true && st0.pending_ops === 0,
      `${JSON.stringify(sent ?? {})}, file : ${st0.pending_ops}`);
  }
  const fine = await waitFor(async () => { const b = await apps('band', 'drive'); return b?.kind === 'updated' ? b : false; }, 30000);
  check('Après rechargement : Drive en ligne, bandeau « … est à jour »', !!fine, fine?.text);
  const online = await showsAll(DOCS(), 20000); // the reload keeps the folder that was shown (Documents)
  const st = await apps('state');
  check('Drive affiché depuis le serveur (aucune réponse locale depuis le retour du réseau)', !!online && !st.offline && st.stats.local === localBefore, `passées ${st.stats.passed}, locales ${localBefore} → ${st.stats.local}`);
  await shot('drive', '12-apps-7-drive-a-jour.png');
  const nn = await waitFor(async () => { const w = await win('settings'); return w && !w.needsNetwork && w.url.startsWith(APP('settings')); }, 20000);
  check('Autre application : rechargée seule au retour du réseau', !!nn, (await win('settings'))?.url.split('?')[0]);
  if (wrote) await checkServerAfterWrites();
  if (V.id && ONLY.includes('views')) await checkServerAfterViews();
}

/** The offline changes, as the server has them after the network return. */
async function checkServerAfterWrites() {
  const wk = await apiChildren(W.id);
  const names = wk.map(c => c.name).sort();
  const expected = [WN.target, WN.newDir, WN.upload, WN.renamed].sort();
  check('Serveur : le dossier contient exactement le nouvel état (nouveau dossier, fichier envoyé, renommé), sans doublon ni copie de conflit',
    JSON.stringify(names) === JSON.stringify(expected), names.join(', '));
  check('Serveur : renommage appliqué au même élément (même identifiant)', wk.find(c => c.name === WN.renamed)?.id === W.ids.rename, W.ids.rename);
  const tk = await apiChildren(W.ids.target);
  check('Serveur : déplacement appliqué au même élément (dans « Cible », même identifiant)', tk.length === 1 && tk[0].id === W.ids.move && tk[0].name === WN.move,
    JSON.stringify(tk.map(c => [c.name, c.id])));
  const tf = (await api('GET', `/files/${W.ids.trashFile}`)).data.attributes;
  const td = (await api('GET', `/files/${W.ids.trashDir}`)).data.attributes;
  check('Serveur : fichier et dossier mis à la corbeille Twake (mêmes identifiants, restaurables)', tf.trashed === true && td.dir_id === 'io.cozy.files.trash-dir',
    `${tf.path} ; ${td.path}`);
  const upl = wk.find(c => c.name === WN.upload);
  check('Serveur : fichier envoyé avec le contenu écrit hors ligne (md5)', upl?.md5 === crypto.createHash('md5').update(UPLOAD).digest('base64'), upl?.md5);
  const svc = rpc('tree.list', { id: W.id, files: true });
  const nd = wk.find(c => c.name === WN.newDir);
  check('Identifiants temporaires adoptés : le service a les identifiants du serveur pour les éléments créés hors ligne',
    !svc.some(c => c.id.startsWith('tmp-')) && svc.find(c => c.name === WN.newDir)?.id === nd?.id && svc.find(c => c.name === WN.upload)?.id === upl?.id,
    `${W.tmpDir} → ${nd?.id}`);
  // The Drive page (reloaded after the queue was sent): the new folder opens under its server id.
  await exec('drive', `location.hash = '#/folder/${W.id}'; true`);
  const shown = await showsAll(expected, 20000);
  const url = shown && await openItem(WN.newDir, () => waitFor(async () => { const u = (await win('drive')).url; return u.includes(nd?.id) ? u : false; }, 10000));
  check('Drive en ligne après le retour : le nouveau dossier s\'ouvre sous son identifiant serveur (aucun tmp-)', !!shown && !!url && !url.includes('tmp-'),
    (await win('drive')).url.split('#')[1]);
  await shot('drive', '12-apps-9-ecritures-envoyees.png');
}

/** Deletes the folder of the writes scenario (and the items trashed by it) for good. */
async function cleanupWrites() {
  if (!W.id) return;
  try { await api('DELETE', `/files/${W.id}`); } catch { /* already in the trash */ }
  for (const id of [W.id, W.ids.trashFile, W.ids.trashDir]) { try { await api('DELETE', `/files/trash/${id}`); } catch { /* gone */ } }
}

/** Text of the Drive page after a route change, once it shows all `names` (or after `ms`). */
async function route(hash, names = [], ms = 20000) {
  await exec('drive', `location.hash = ${JSON.stringify(hash)}; true`);
  return (names.length ? await showsAll(names, ms) : (await sleep(3000), await text('drive'))) || await text('drive');
}
/** Main process memory sampled while `p` runs: {base, peak} (MB). */
async function peakRss(p) {
  let done = false;
  const base = (await apps('memory')).rss;
  let peak = base;
  const r = p.finally(() => { done = true; });
  while (!done) { peak = Math.max(peak, (await apps('memory')).rss); await sleep(150); }
  return { base, peak, result: await r };
}

async function scViews() {
  if (!app || !V.id) { check('vues : application lancée et dossier du scénario', false); return; }
  app.label = 'views';
  if ((await apps('state')).offline) { check('vues : la fenêtre doit commencer en ligne', false); return; }
  // A file that Drive cannot show: its viewer promotes the desktop client too, below the download button. Opened from
  // Récents: the scenario folder must not be seen online.
  await route(`#/recent/file/${V.ids.big}`, ['Télécharger ce fichier'], 20000);
  const promo = await waitFor(() => exec('drive', `(() => { const a = document.querySelector('[data-testid="no-viewer"] a[href*="download"]'); return a && (a.getClientRects().length ? 'affiché' : 'dans la page, masqué'); })()`), 10000);
  const noViewer = await text('drive');
  check('Fichier sans aperçu : « Installez l\'outil de synchronisation pour ordinateur » masqué, bouton de téléchargement affiché (G.5)',
    promo === 'dans la page, masqué' && !noViewer.includes('outil de synchronisation') && noViewer.includes('Télécharger ce fichier'), promo || 'absent de la page');
  await shot('drive', '12-apps-9b-fichier-sans-apercu.png');
  // 1. Online visit of the three views (their answers are kept, as before this lot).
  const online = {};
  for (const v of ['recent', 'favorites', 'sharings']) { online[v] = await route(`#/${v}`); fs.writeFileSync(path.join(LOGS, `views-online-${v}.txt`), online[v]); }
  // Partages, tab « Par moi » (alice shares a folder and drives).
  await clickText('drive', 'Par moi').catch(() => {});
  await sleep(2500);
  online.byMe = await text('drive');
  fs.writeFileSync(path.join(LOGS, 'views-online-sharings-by-me.txt'), online.byMe);
  check('En ligne : Récents, Favoris et Partages visités (réponses gardées)', online.recent.includes(VN.big.replace(/\.bin$/, '')), `${online.recent.length} caractères`);
  // 2. Changes on the server after the visit: only the service can know them (changes feed).
  await api('PATCH', `/files/${V.ids.fav}`, JSON.stringify({ data: { type: 'io.cozy.files', id: V.ids.fav, attributes: { cozyMetadata: { favorite: true } } } }),
    { 'Content-Type': 'application/vnd.api+json' });
  V.ids.after = await apiCreate(V.id, VN.after, 'nouveau\n');
  // P6 b: a folder shared after the visit (sharing not accepted yet: alice is its owner). Only the sharings kept by
  // the service can show it offline.
  V.ids.shared = await apiCreate(V.id, VN.shared);
  V.sharing = (await api('POST', '/sharings/', JSON.stringify({ data: { type: 'io.cozy.sharings', attributes: { description: VN.shared,
    rules: [{ title: VN.shared, doctype: 'io.cozy.files', values: [V.ids.shared], add: 'sync', update: 'sync', remove: 'sync' }] },
  relationships: { recipients: { data: [{ type: 'io.cozy.contacts', email: 'e2e-partage@example.invalid' }] } } } }),
  { 'Content-Type': 'application/vnd.api+json' })).data.id;
  V.ids.image2 = (await api('POST', `/files/${V.id}?Type=file&Name=${encodeURIComponent(VN.image2)}`,
    fs.readFileSync('/repo/infra/datasets/small/tree/Photos/2026/Vacances-2026-0002.png'), { 'Content-Type': 'image/png' })).data.id;
  // (the folder is pinned: the new image is downloaded by the service before the cut)
  const seen = await waitFor(() => rpc('item.info', { id: V.ids.fav }).favorite === true && rpc('tree.list', { id: V.id, files: true }).some(n => n.name === VN.after)
    && rpc('item.info', { id: V.ids.image2 }).available === true, 60000, 1000);
  check('Le service voit le nouveau favori et le nouveau fichier (flux des changements : cozyMetadata.favorite)', !!seen,
    JSON.stringify(rpc('files.query', { view: 'favorites' }).map(n => n.name)));
  // Sharings: read again at least every minute (realtime when the account may watch io.cozy.sharings).
  const t0 = Date.now();
  const kept = await waitFor(() => rpc('sharings.list', { filter: 'by_me' }).sharings.some(x => x.id === V.sharing), 90000, 1000);
  check('Le service garde le nouveau partage (sharings.list, membres et règles)', !!kept, `${Math.round((Date.now() - t0) / 1000)} s ; ` +
    JSON.stringify(rpc('sharings.list', { filter: 'by_me' }).sharings.filter(x => x.id === V.sharing).map(x => [x.attributes.description, x.attributes.members?.length])));
  // 3. Real cut.
  cutNetwork();
  check('Coupure réelle du réseau (vues)', !!await waitFor(async () => (await apps('state')).offline, 30000, 200));
  // Cold reload offline (Drive keeps its lists in memory while the page lives: what it asks again now comes from us).
  await exec('drive', 'location.href = location.origin + "/#/recent"; location.reload(); true').catch(() => {});
  await sleep(1500);
  // Récents: from the service (the new file is not in the kept answer).
  const svcRecent = rpc('files.query', { view: 'recent', limit: 5 }).map(n => n.name);
  const rt = await showsAll([VN.after.replace(/\.txt$/, '')], 20000) || await text('drive');
  const views = () => appLog().filter(e => e.event === 'drive-offline-view');
  check('Hors ligne, Récents : liste du service (fichier créé après la visite en ligne en tête)', rt.includes(VN.after.replace(/\.txt$/, '')) && views().some(e => e.view === 'recent'),
    `service : ${svcRecent.join(', ')} ; ${JSON.stringify(views().filter(e => e.view === 'recent').slice(-1)[0] ?? {})}`);
  await sleep(1500);
  const broken = await exec('drive', `[...document.querySelectorAll('img')].filter(i => i.src.includes('/thumbnails/') && i.complete && !i.naturalWidth).map(i => i.src.split('/files/')[1])`);
  check('Hors ligne, Récents : aucune vignette vide (lien seulement si sa copie est gardée, ou faite ici)', broken.length === 0, broken.join(', ') || 'aucune');
  await shot('drive', '12-apps-10-recents-hors-ligne.png');
  const ft = await route('#/favorites', [VN.fav.replace(/\.txt$/, '')], 20000);
  check('Hors ligne, Favoris : favori marqué sur le serveur après la visite (service)', ft.includes(VN.fav.replace(/\.txt$/, '')) && views().some(e => e.view === 'favorites'),
    JSON.stringify(views().filter(e => e.view === 'favorites').slice(-1)[0] ?? {}));
  await shot('drive', '12-apps-11-favoris-hors-ligne.png');
  const st = await route('#/sharings');
  await clickText('drive', 'Par moi').catch(() => {});
  await sleep(2500);
  const stByMe = await text('drive');
  fs.writeFileSync(path.join(LOGS, 'views-offline-sharings.txt'), `${st}\n\n-----\n\n${stByMe}`);
  const shareAnswers = appLog().filter(e => e.event === 'drive-offline-answer' && /^\/(sharings|data\/io\.cozy\.files\/_all_docs)/.test(e.path));
  // The view itself (from its tabs on), not the side menu (which now lists the new favourite).
  const viewText = t => t.slice(t.indexOf('Avec moi')).split('\n').filter(l => l.trim()).join('|');
  const fromService = appLog().filter(e => e.event === 'drive-offline-sharings');
  check('Hors ligne, Partages « Avec moi » : même affichage qu\'en ligne (partages gardés par le service, éléments par le service)',
    // (avatars of members never shown online, e.g. of the folder shared after the visit, are not kept: 503, Drive shows
    // the initials)
    viewText(st) === viewText(online.sharings) && shareAnswers.every(e => e.status === 200 || /\/avatar$/.test(e.path)) && fromService.length > 0,
    `${shareAnswers.length} réponse(s) locale(s) : ${[...new Set(shareAnswers.map(e => `${e.path} ${e.status}`))].join(', ')} ; ${JSON.stringify(fromService.slice(-1)[0] ?? {})}`);
  const byMeOnline = viewText(online.byMe).split('|');
  check('Hors ligne, Partages « Par moi » : les partages vus en ligne, plus le dossier partagé après la visite (P6 b)',
    stByMe.includes(VN.shared) && byMeOnline.filter(l => !/^\d|il y a|Hier|aujourd/i.test(l)).every(l => viewText(stByMe).includes(l)),
    stByMe.includes(VN.shared) ? `« ${VN.shared} » affiché` : `absent : ${viewText(stByMe).slice(0, 300)}`);
  await shot('drive', '12-apps-11b-partages-hors-ligne.png');
  // 4. The scenario folder: empty folder, long and non-ASCII names, thumbnail made here.
  const names = [VN.empty, VN.accents.replace(/\.txt$/, ''), VN.long.slice(0, 40), VN.image.replace(/\.png$/, '')];
  const ft2 = await route(`#/folder/${V.id}`, names, 20000);
  check('Hors ligne : noms très longs et non ASCII affichés (dossier du scénario)', names.every(n => ft2.includes(n)), names.map(n => n.slice(0, 24)).join(' | '));
  const thumb = await waitFor(async () => {
    const imgs = await exec('drive', `[...document.querySelectorAll('img')].filter(i => i.src.includes('/thumbnails/')).map(i => ({ src: i.src, w: i.naturalWidth }))`);
    return imgs.find(i => i.src.includes(V.ids.image2) && i.w > 0) ?? false;
  }, 15000);
  const made = appLog().filter(e => e.event === 'drive-offline-thumbnail' && e.id === V.ids.image2);
  check('Hors ligne : vignette d\'une image jamais vue en ligne, faite sur l\'appareil (contenu du cache)', !!thumb && made.length > 0,
    `${thumb ? thumb.src.split('/files/')[1] : 'aucune image'} ; ${JSON.stringify(made[0] ?? {})}`);
  await shot('drive', '12-apps-12-vignette-locale.png');
  const errorsBefore = appLog().filter(e => e.event === 'drive-offline-answer' && e.status >= 500).length;
  const inEmpty = await openItem(VN.empty, () => waitFor(async () => (await win('drive')).url.includes(V.ids.empty), 10000));
  await sleep(2000);
  const et = await text('drive');
  const errs = appLog().filter(e => e.event === 'drive-offline-answer' && e.status >= 500).slice(errorsBefore);
  check('Hors ligne : dossier vide ouvert sans erreur', !!inEmpty && !errs.length && !names.slice(1).some(n => et.includes(n)), errs.map(e => `${e.path} ${e.status}`).join(', ') || 'aucune erreur');
  await route(`#/folder/${V.id}`, names, 15000);
  // 5. 200 MB file: a range, then the whole content streamed (memory of the main process sampled meanwhile).
  const dl = await peakRss(exec('drive', `(async () => {
    const base = ${JSON.stringify(INSTANCE)};
    const l = await fetch(base + '/files/downloads?Id=${V.ids.big}&Filename=x', { method: 'POST' }).then(r => r.json());
    const url = base + l.links.related;
    const p = await fetch(url, { headers: { Range: 'bytes=100000000-100000015' } });
    const part = Array.from(new Uint8Array(await p.arrayBuffer()));
    const t0 = performance.now();
    const full = await fetch(url);
    const rd = full.body.getReader(); let n = 0, bad = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; if (value[0] !== ((n) & 255)) bad++; n += value.length; }
    return { s206: p.status, range: p.headers.get('content-range'), part, status: full.status, n, bad, ms: Math.round(performance.now() - t0) };
  })()`));
  const r = dl.result;
  const okPart = r.part.length === 16 && r.part.every((b, k) => b === ((100000000 + k) & 255));
  metrics.download200 = { ms: r.ms, rssBase: dl.base, rssPeak: dl.peak };
  check('Hors ligne : 200 Mo, requête partielle (Range) → 206 et les bons octets', r.s206 === 206 && r.range === `bytes 100000000-100000015/${BIG}` && okPart, `${r.s206} ${r.range}`);
  check('Hors ligne : 200 Mo lus en entier en flux (mémoire du processus principal bornée)', r.status === 200 && r.n === BIG && r.bad === 0 && dl.peak - dl.base < 120,
    `${r.n} octets en ${r.ms} ms, RSS ${dl.base} → pic ${dl.peak} Mo`);
  // 6. 200 MB upload from Drive's « Importer » field (a file of this computer, as chosen in the file picker),
  // streamed to the mount.
  const src = path.join('/tmp', VN.bigUp);
  fs.writeFileSync(src, pattern(BIG));
  const n0 = (await apps('state')).stats.drive?.written ?? 0;
  const up = peakRss((async () => {
    const given = await apps('setFiles', 'drive', 'input[type=file]', [src]);
    if (!given) return false;
    return waitFor(async () => ((await apps('state')).stats.drive?.written ?? 0) > n0, 180000, 500);
  })());
  const u = await up;
  const local = path.join(MNT, V.name, VN.bigUp);
  const w = appLog().filter(e => e.event === 'drive-offline-write' && e.action === 'upload').slice(-1)[0];
  // Read back at once by another process: the service commits a written file when it is closed (FUSE flush), so
  // the content must be complete here (an empty file was read before the 2026-12-22 fix: commit on release).
  const md5 = fs.existsSync(local) ? await md5File(local) : null;
  const diag = md5 === BIG_MD5 ? '' : (() => {
    try { return ` ; taille lue ${fs.statSync(local).size} ; service ${JSON.stringify(rpc('item.info', { local_path: local }))}`; } catch (e) { return ` ; ${e}`; }
  })();
  metrics.upload200 = { rssBase: u.base, rssPeak: u.peak };
  check('Hors ligne : envoi de 200 Mo par « Importer » de Drive → écrit en flux dans le montage (taille, md5)', !!u.result && md5 === BIG_MD5 && w?.bytes === BIG,
    `${JSON.stringify(w ?? {})} ; md5 ${md5 === BIG_MD5 ? 'identique' : md5}${diag}`);
  check('… sans copie entière en mémoire dans le processus principal', u.peak - u.base < 150, `RSS ${u.base} → pic ${u.peak} Mo`);
  fs.rmSync(src, { force: true });
  V.ids.bigUpTmp = rpc('item.info', { local_path: local }).id;
  // 7. A file deleted on the server during the cut (another device): still on this device until the network is back.
  const del = await hostApi('DELETE', `/files/${V.ids.deleted}`);
  const gone = await hostApi('DELETE', `/files/trash/${V.ids.deleted}`);
  check('Pendant la coupure : fichier supprimé définitivement sur le serveur par un autre appareil', del.status === 200 && gone.status === 204, `${del.status}, ${gone.status}`);
  const opened = await openItem(VN.deleted, () => waitFor(() => appLog().some(e => e.event === 'drive-offline-content' && e.id === V.ids.deleted), 15000));
  check('Hors ligne : ce fichier s\'ouvre encore depuis l\'appareil (le service ne sait pas encore)', !!opened);
  await apps('key', 'drive', 'Escape').catch(() => {});
  await sleep(800);
  await dump('views-end');
}

/** Network back (in `back`): the 200 MB upload reached the server, the file deleted elsewhere left Drive. */
async function checkServerAfterViews() {
  const vk = await apiChildren(V.id);
  const big = vk.find(c => c.name === VN.bigUp);
  check('Serveur : envoi de 200 Mo fait hors ligne arrivé (md5 identique)', big?.md5 === BIG_MD5, big?.md5 ?? 'absent');
  const goneSvc = await waitFor(() => { try { return !rpc('item.info', { id: V.ids.deleted }); } catch { return true; } }, 60000, 1000);
  await exec('drive', `location.hash = '#/folder/${V.id}'; true`);
  await showsAll([VN.empty], 20000);
  await sleep(1500);
  const t = await text('drive');
  const status = await api('GET', `/files/${V.ids.deleted}`).then(() => 200, e => (/→ (\d+)/.exec(String(e)) ?? [])[1]);
  check('Après le retour : le fichier supprimé sur le serveur a quitté le service et Drive', goneSvc && !t.includes(VN.deleted.replace(/\.txt$/, '')) && status === '404',
    `service : ${goneSvc ? 'oublié' : 'encore là'}, Drive : ${t.includes(VN.deleted.replace(/\.txt$/, '')) ? 'encore affiché' : 'absent'}, serveur : ${status}`);
}

async function scCold() {
  await closeApp();
  if (!networkUp()) restoreNetwork();
  // Drive never opened on this computer: what the window kept is removed (the web session of the wizard stays).
  fs.rmSync(path.join(USER_DATA, 'apps-cache'), { recursive: true, force: true });
  await launch('cold');
  const r = await apps('prefetch', 'test');
  metrics.prefetch = r;
  check('Préchargement en arrière-plan (paquet de la version de Drive + visite cachée)', r.done && r.newVersion && r.files > 50 && r.visited === 'ok',
    `${r.version}, ${r.files} fichiers, ${(r.bytes / 1e6).toFixed(1)} Mo, ${r.skipped} écartés, visite ${r.visited}, ${r.ms} ms`);
  const again = await apps('prefetch', 'test');
  check('Version inchangée : rien n\'est retéléchargé', again.done && !again.newVersion && again.visited === null, `${again.ms} ms`);
  const st = await apps('state');
  metrics.coldCache = st.cache;
  check('Taille gardée bornée', st.cache.bytes < 80e6, `${st.cache.entries} réponses, ${(st.cache.bytes / 1e6).toFixed(1)} Mo`);
  cutNetwork();
  await waitFor(async () => (await apps('state')).offline, 30000, 200);
  await hook('openApp', 'drive');
  const root = ROOT();
  const shown = await showsAll(root, 30000);
  check('Premier démarrage hors ligne sans visite de Drive : la racine s\'affiche (service)', !!shown && !(await win('drive')).needsNetwork, root.join(', '));
  const top = rpc('files.query', { view: 'recent', limit: 3 }).map(n => n.name.replace(/\.[^.]+$/, ''));
  const rt = await route('#/recent', [top[0]], 20000);
  check('… Récents (service)', rt.includes(top[0]), top.join(', '));
  await shot('drive', '12-apps-13-premier-demarrage-hors-ligne.png');
  await route(`#/folder/${rpc('item.info', { path: '/Documents' }).id}`, DOCS(), 20000);
  const pdf = DOCS().find(n => /\.pdf$/.test(n));
  if (pdf) {
    const served = await openItem(pdf, () => waitFor(() => appLog().some(e => e.event === 'drive-offline-content'), 15000));
    await sleep(2500);
    const worker = appLog().filter(e => e.event === 'drive-offline-answer' && /\/static\/resource\//.test(e.path));
    check('… aperçu PDF (lecteur jamais chargé en ligne : fichiers du paquet)', !!served && worker.length > 0 && worker.every(e => e.status === 200),
      worker.map(e => `${e.path} ${e.status}`).join(', '));
    await shot('drive', '12-apps-14-apercu-premier-demarrage.png');
    await apps('key', 'drive', 'Escape').catch(() => {});
  }
  const missing = appLog().filter(e => e.event === 'drive-offline-answer' && e.status === 503 && e.host.includes('-drive.'));
  check('Aucun fichier de Drive manquant hors ligne', missing.length === 0, missing.map(e => e.path).join(', ') || 'aucun');
  restoreNetwork();
  await waitFor(async () => !(await apps('state')).offline, 40000, 200);
}

/** ADR 025: the Twake applications open signed in with single-use session codes minted with the device token. */
async function scAutologin() {
  const FULL = path.join(OUT, 'token-full.json');
  if (!fs.existsSync(FULL)) { check('Compte de portée complète d\'alice fourni (token-full.json)', false, 'absent : voir le journal de bin/e2e apps'); return; }
  const full = JSON.parse(fs.readFileSync(FULL, 'utf8'));
  check('Compte de portée complète d\'alice obtenu (code reçu par e-mail lu dans Mailpit)', full.scope === '*', `portée ${full.scope}`);
  await closeApp();
  if (!networkUp()) restoreNetwork();
  const UD = '/tmp/apps-ud-autologin';
  await launch('autologin-1', true, { userData: UD, token: FULL });
  check('Connexion automatique disponible (jeton de portée complète)', (await hook('autoLogin')) === 'full');
  check('Partition vide au départ : aucune session web', !(await apps('hasWebSession')));
  // Drive from an empty partition: never the login page.
  const seen = new Set();
  await hook('openApp', 'drive');
  const opened = await waitFor(async () => { const w = await win('drive'); if (w) seen.add(new URL(w.url || 'about:blank').pathname); return w && w.url.startsWith(APP('drive')) && (await text('drive')).includes('Mon Drive'); }, 40000, 200);
  const codes = appLog().filter(e => e.event === 'session-code');
  check('Drive s\'ouvre connecté par un code de session, sans page de connexion', !!opened && codes.length >= 1 && ![...seen].includes('/auth/login'),
    `${codes.length} code(s) ; chemins vus : ${[...seen].join(' ')}`);
  check('L\'adresse de la fenêtre ne garde pas le code', !(await win('drive')).url.includes('session_code'), (await win('drive')).url.split('#')[0]);
  const cookies = (await apps('cookies')).filter(c => c.name.startsWith('sess-'));
  check('Session web posée dans la partition (cookie de session)', cookies.length === 1, JSON.stringify(cookies));
  await shot('drive', '12-apps-15-connexion-automatique.png');
  // Session ended on the server, its cookie kept: the redirect to the login page is replaced by a fresh code.
  const ex = await apps('expireSession', 'drive');
  check('Session web terminée côté serveur (cookie gardé)', ex.status === 204 && ex.kept === 1, JSON.stringify(ex));
  const before = appLog().filter(e => e.event === 'app-session-restored').length;
  await apps('close', 'drive');
  await hook('openApp', 'drive');
  const restored = await waitFor(async () => appLog().filter(e => e.event === 'app-session-restored').length > before && (await text('drive')).includes('Mon Drive'), 40000, 250);
  check('Session perdue : rétablie sans page de connexion (nouveau code)', !!restored, `${appLog().filter(e => e.event === 'app-session-restored').length - before} rétablissement(s)`);
  // Browser (simulated): the address carries a single-use code.
  await hook('openUrl', APP('drive'));
  const ext = (await hook('externalOpened')).pop() ?? '';
  const code = new URL(ext || 'https://x/').searchParams.get('session_code');
  check('« Ouvrir dans le navigateur » : adresse de Drive avec un code de session', !!code && ext.startsWith(APP('drive')), ext.replace(/session_code=[^&#]+/, 'session_code=…'));
  const r1 = code ? await fetch(ext, { redirect: 'manual' }) : null;
  const sess = (r1?.headers.getSetCookie?.() ?? []).some(c => c.startsWith('sess-'));
  const r2 = code ? await fetch(ext, { redirect: 'manual' }) : null;
  check('Navigateur simulé : le code ouvre une session une seule fois', r1?.status === 303 && sess && r2?.status === 302 && (r2.headers.get('location') ?? '').includes('/auth/login'),
    `1er : ${r1?.status} ${sess ? 'cookie sess-' : 'sans cookie'} ; 2e : ${r2?.status}`);
  // Restart: same partition (cookie persisted or not, the application opens signed in).
  await closeApp();
  await launch('autologin-2', false, { userData: UD, token: FULL });
  const persisted = await apps('hasWebSession');
  const n0 = appLog().filter(e => e.event === 'session-code').length;
  await hook('openApp', 'drive');
  const again = await waitFor(async () => (await text('drive')).includes('Mon Drive') && !(await win('drive')).url.includes('/auth/login'), 40000, 250);
  check('Après un redémarrage : Drive s\'ouvre connecté', !!again, persisted ? 'cookie de session gardé par la partition' : `cookie perdu au redémarrage : ${appLog().filter(e => e.event === 'session-code').length - n0} nouveau(x) code(s)`);
  metrics.autologin = { sessionCookiePersisted: persisted };
  // Never a code in the logs.
  const logs = fs.readFileSync(path.join(UD, 'logs', 'app.jsonl'), 'utf8');
  check('Aucun code de session dans les journaux de l\'application', !/session_code=[A-Za-z0-9]/.test(logs) && !(code && logs.includes(code)));
  await closeApp();
}

/** P37: the Home application is the « Accueil » of Twake Desktop NG (tray menu, activation), read-only offline. */
async function scHome() {
  const FULL = path.join(OUT, 'token-full.json');
  if (!fs.existsSync(FULL)) { check('Compte de portée complète d\'alice fourni (token-full.json)', false, 'absent : voir le journal de bin/e2e apps'); return; }
  await closeApp();
  if (!networkUp()) restoreNetwork();
  const UD = '/tmp/apps-ud-home';
  await launch('home-1', true, { userData: UD, token: FULL });
  await hook('listApps'); // names of the windows (« Accueil »), as at a normal start
  // Tray menu: « Ouvrir Twake » (Home) before the main window, « Rechercher… » right after it (P41), nothing reshuffled.
  const menu = (await hook('trayMenu')).filter(i => !i.separator).map(i => i.label);
  const i0 = menu.indexOf('Ouvrir Twake');
  check('Menu de l\'icône : « Ouvrir Twake », « Synchronisation et activité », « Rechercher… », puis Préférences, Répertoires synchronisés',
    i0 > 0 && menu.slice(i0, i0 + 5).join(' | ') === 'Ouvrir Twake | Synchronisation et activité | Rechercher… | Préférences | Répertoires synchronisés', menu.join(' | '));
  await hook('trayAction', 'search');
  check('« Rechercher… » (menu de l\'icône) ouvre le lanceur', await waitFor(() => app.evaluate(() => globalThis.__tdesk.launcher.visible()), 5000));
  await app.evaluate(() => globalThis.__tdesk.launcher.hide());
  await hook('trayAction', 'home');
  const opened = await waitFor(async () => { const w = await win('home'); return w && w.url.startsWith(APP('home')) && (await text('home')).includes('Drive') ? w : false; }, 40000, 250);
  check('« Ouvrir Twake » : fenêtre Accueil (application home), ouverte connectée (code de session)', !!opened && !opened.url.includes('/auth/login'),
    `${opened?.title} — ${appLog().filter(e => e.event === 'session-code').length} code(s)`);
  check('Titre « Accueil — domaine »', /^Accueil — .*-home\./.test(opened?.title ?? ''), opened?.title);
  await sleep(6000); // the page settles: its answers are kept
  const online = await text('home');
  // Activation: a second launch without arguments (app grid, dock) brings the Home window back.
  await apps('close', 'home');
  await waitFor(async () => !(await win('home')), 5000);
  await app.evaluate(({ app: a }) => { a.emit('second-instance', {}, [process.execPath, '.'], '/'); });
  const back = await waitFor(async () => (await win('home'))?.url.startsWith(APP('home')), 20000);
  check('Activation (seconde instance sans argument) : fenêtre Accueil', !!back, (await win('home'))?.url.split('?')[0]);
  await waitFor(async () => (await text('home')).includes('Drive'), 30000);
  await sleep(3000);
  await shot('home', '12-apps-16-accueil-en-ligne.png');
  const st = await apps('state');
  const k = st.kept?.home;
  check('Réponses utiles de l\'Accueil gardées en ligne (page, fichiers, réponses de l\'espace)', k?.shell && k.entries > 10, `${k?.entries} réponses, ${((k?.bytes ?? 0) / 1e6).toFixed(1)} Mo`);
  // The page's own application token never reaches the kept copies.
  const pageToken = await exec('home', `(() => { const el = document.querySelector('[data-cozy]'); try { return JSON.parse(el.dataset.cozy).token || ''; } catch { return ''; } })()`);
  const keptDir = await apps('keptDir', 'home');
  const withToken = pageToken ? fs.readdirSync(keptDir).filter(f => fs.readFileSync(path.join(keptDir, f), 'latin1').includes(pageToken)) : ['(jeton de la page introuvable)'];
  check('Aucun jeton dans les copies gardées (page, réponses)', withToken.length === 0, `${fs.readdirSync(keptDir).length} fichiers, ${withToken.join(', ') || 'aucun avec le jeton'}`);
  // Words of the page (application names) to find again offline.
  const words = [...new Set(online.split(/\n+/).map(s => s.trim()).filter(s => /^[\p{L}][\p{L} ]{2,20}$/u.test(s)))].slice(0, 6);
  // ---- offline
  cutNetwork();
  const off = await waitFor(async () => (await apps('state')).offline, 30000, 200);
  check('Coupure réelle du réseau : état hors ligne', !!off);
  const band = await waitFor(async () => { const b = await apps('band', 'home'); return b?.kind === 'offline' ? b : false; }, 10000);
  check('Bandeau « Hors ligne … lecture seule » au-dessus de l\'Accueil', !!band && /lecture seule/.test(band.text), band?.text);
  await exec('home', 'location.reload(); true').catch(() => {});
  const again = await waitFor(async () => { const t = await text('home'); return words.length && words.every(w => t.includes(w)) ? t : false; }, 30000);
  check('Hors ligne, rechargement : l\'Accueil s\'affiche depuis les copies (mêmes applications)', !!again, words.join(', '));
  await sleep(2500);
  await shot('home', '12-apps-17-accueil-hors-ligne.png');
  const answers = appLog().filter(e => e.event === 'app-offline-answer' && e.slug === 'home');
  const missing = answers.filter(e => e.status === 503);
  check('Réponses locales de l\'Accueil hors ligne', answers.length > 5, `${answers.length} réponses, ${missing.length} non disponibles : ${[...new Set(missing.map(e => e.path))].slice(0, 8).join(', ')}`);
  // An action that needs the network (change a setting, run a connector): refused, the band says so.
  const r = await exec('home', `fetch(${JSON.stringify(INSTANCE)} + '/jobs/triggers/x/launch', { method: 'POST', headers: { Authorization: 'Bearer offline' } }).then(r => r.status, e => 'error ' + e.message)`);
  const nb = await waitFor(async () => { const b = await apps('band', 'home'); return b?.kind === 'notice' ? b : false; }, 5000);
  check('Hors ligne : action réseau (lancer un connecteur) refusée, « disponible au retour du réseau »', r === 503 && !!nb && /retour du réseau/.test(nb.text), `${r} — ${nb?.text}`);
  await sleep(500);
  await shot('home', '12-apps-18-accueil-action-refusee.png');
  // A tile of an application without offline mode (Store, where applications are installed), clicked in the page.
  if (words.includes('Store')) {
    await clickText('home', 'Store');
    const store = await waitFor(async () => { const w = await win('store'); return w?.needsNetwork ? w : false; }, 15000);
    check('Hors ligne : clic sur « Store » dans l\'Accueil → sa fenêtre, page « a besoin du réseau »', !!store, store?.band?.text);
    await apps('close', 'store');
  }
  // Cold start offline: the app restarted without network, the Home window still opens from its copies.
  await closeApp();
  await launch('home-2', false, { userData: UD, token: FULL });
  await hook('openHome');
  const cold = await waitFor(async () => { const t = await text('home'); return words.every(w => t.includes(w)) ? t : false; }, 40000);
  const cw = await win('home');
  check('Démarrage hors ligne : l\'Accueil s\'ouvre depuis les copies (pas la page « a besoin du réseau »)', !!cold && !cw?.needsNetwork, `${cw?.band?.text ?? ''}`);
  // ---- network back
  restoreNetwork();
  const info = await waitFor(async () => { const b = await apps('band', 'home'); return b?.kind === 'online' ? b : false; }, 40000, 100);
  check('Retour du réseau : « Connexion rétablie : Accueil se met à jour… »', !!info, info?.text);
  const fine = await waitFor(async () => { const b = await apps('band', 'home'); return b?.kind === 'updated' ? b : false; }, 40000);
  check('Rechargement automatique, puis « Accueil est à jour »', !!fine, fine?.text);
  await shot('home', '12-apps-19-accueil-reseau-retabli.png');
  await closeApp();
  // ---- P56: Home never opened on this computer (empty profile), prefetched in the background, then a cold start offline.
  const UD2 = '/tmp/apps-ud-home-prefetch';
  await launch('home-3', true, { userData: UD2, token: FULL });
  await hook('listApps');
  const p1 = await apps('prefetch', 'test', 'home');
  metrics.homePrefetch = p1;
  check('Préchargement de l\'Accueil (paquet de la version de home + visite cachée), jamais ouvert sur ce poste (P56)',
    p1.done && p1.newVersion && p1.files > 10 && p1.visited === 'ok', `${p1.version}, ${p1.files} fichiers, ${((p1.bytes ?? 0) / 1e6).toFixed(1)} Mo, visite ${p1.visited}, ${p1.ms} ms${p1.error ? `, ${p1.error}` : ''}`);
  const p2 = await apps('prefetch', 'test', 'home');
  check('Version de home inchangée : rien n\'est retéléchargé ni revisité', p2.done && !p2.newVersion && p2.visited === null, `${p2.ms} ms`);
  check('Aucune fenêtre ouverte par le préchargement', !(await win('home')));
  const kd = await apps('keptDir', 'home');
  const leaked = fs.readdirSync(kd).filter(f => /(&#34;|")token(&#34;|"):\s*(&#34;|")eyJ/.test(fs.readFileSync(path.join(kd, f), 'latin1')));
  const k3 = (await apps('state')).kept?.home;
  check('Copies de l\'Accueil préchargées sans jeton', leaked.length === 0 && k3?.shell, `${k3?.entries} réponses, ${((k3?.bytes ?? 0) / 1e6).toFixed(1)} Mo ; ${leaked.join(', ') || 'aucune avec un jeton'}`);
  await closeApp();
  cutNetwork();
  await launch('home-4', false, { userData: UD2, token: FULL });
  await waitFor(async () => (await apps('state')).offline, 30000, 200);
  await hook('openHome');
  const pre = await waitFor(async () => { const t = await text('home'); return words.length && words.every(w => t.includes(w)) ? t : false; }, 40000);
  const pw = await win('home');
  check('Démarrage à froid hors ligne après le seul préchargement : l\'Accueil s\'affiche (mêmes applications)', !!pre && !pw?.needsNetwork, words.join(', '));
  await sleep(2500);
  await shot('home', '12-apps-20-accueil-precharge-hors-ligne.png');
  const ans = appLog().filter(e => e.event === 'app-offline-answer' && e.slug === 'home');
  const files503 = ans.filter(e => e.status === 503 && e.host.includes('-home.'));
  check('Aucun fichier de l\'application home manquant hors ligne', files503.length === 0,
    `${ans.length} réponses locales ; ${files503.map(e => e.path).join(', ') || 'aucun fichier manquant'} ; API non disponibles : ${[...new Set(ans.filter(e => e.status === 503 && !e.host.includes('-home.')).map(e => e.path))].slice(0, 6).join(', ') || 'aucune'}`);
  restoreNetwork();
  await waitFor(async () => !(await apps('state')).offline, 40000, 200);
  await closeApp();
}

/** P47: « Déconnecter cet appareil » ends the web session on the server (application token of a Twake page). */
async function scLogout() {
  const FULL = path.join(OUT, 'token-full.json'), SESS = path.join(OUT, 'token-sessions.json');
  if (!fs.existsSync(FULL) || !fs.existsSync(SESS)) { check('Jetons fournis (token-full.json, token-sessions.json)', false, 'absents'); return; }
  const sessTok = JSON.parse(fs.readFileSync(SESS, 'utf8')).access_token;
  const sessions = async () => (await (await fetch(`${INSTANCE}/settings/sessions`, { headers: { Authorization: `Bearer ${sessTok}`, Accept: 'application/vnd.api+json' } })).json()).data.map(d => d.id);
  await closeApp();
  if (!networkUp()) restoreNetwork();
  const UD = '/tmp/apps-ud-logout';
  await launch('logout', true, { userData: UD, token: FULL });
  await hook('openApp', 'drive');
  await waitFor(async () => (await text('drive')).includes('Mon Drive'), 40000, 250);
  // The session of the partition, as the server knows it.
  const sid = await exec('drive', `(async () => { const d = JSON.parse(document.querySelector('[data-cozy]').dataset.cozy);
    const r = await fetch(${JSON.stringify(INSTANCE)} + '/settings/sessions/current', { credentials: 'include', headers: { Authorization: 'Bearer ' + d.token, Accept: 'application/vnd.api+json' } });
    return r.ok ? (await r.json()).data.id : 'HTTP ' + r.status; })()`);
  const before = await sessions();
  check('Session web de la partition dans la liste des connexions du compte', before.includes(sid), `${sid} parmi ${before.length}`);
  // No application window open: the token is read from a hidden window of the Home application.
  await apps('close', 'drive');
  await waitFor(async () => !(await win('drive')), 5000);
  const t0 = Date.now();
  const res = await hook('logout');
  const after = await sessions();
  check('« Déconnecter cet appareil » : session web terminée sur le serveur (DELETE /auth/login avec le jeton d\'une page Twake)',
    res?.webSession === 'ended' && !after.includes(sid), `${JSON.stringify(res)} en ${Date.now() - t0} ms ; ${before.length} → ${after.length} sessions, ${sid} ${after.includes(sid) ? 'toujours là' : 'disparue'}`);
  check('Partition vidée (aucun cookie)', (await apps('cookies')).length === 0);
  const logs = fs.readFileSync(path.join(UD, 'logs', 'app.jsonl'), 'utf8');
  check('Aucun jeton d\'application dans les journaux', !/Bearer [A-Za-z0-9]/.test(logs) && !/"token":"ey/.test(logs));
  await closeApp();
}

const SC = { launcher: scLauncher, online: scOnline, views: scViews, offline: scOffline, writes: scWrites, back: scBack, cold: scCold, autologin: scAutologin, home: scHome, logout: scLogout };
for (const name of ONLY) {
  cur = name;
  console.log(`\n# ${name}`);
  try { await SC[name](); }
  catch (e) { check(`${name} : déroulé`, false, String(e.stack || e).slice(0, 500)); await dump(`${name}-error`).catch(() => {}); }
}
try { if (defaultRoute && !networkUp()) restoreNetwork(); } catch { /* ignore */ }
await closeApp();
await cleanupWrites();
if (V.sharing) { try { await api('DELETE', `/sharings/${V.sharing}/recipients`); } catch { /* already revoked */ } }
if (V.id) {
  try { rpc('unpin', { path: `/${V.name}` }); } catch { /* gone */ }
  try { await api('DELETE', `/files/${V.id}`); } catch { /* already in the trash */ }
  try { await api('DELETE', `/files/trash/${V.id}`); } catch { /* gone */ }
}
try { rpc('unpin', { path: '/Documents' }); } catch { /* ignore */ }
try { mount?.kill('SIGTERM'); } catch { /* gone */ }
await sleep(1500);
try { sh('fusermount3', ['-u', MNT]); } catch { /* already unmounted */ }

const ok = results.every(r => r.ok);
fs.writeFileSync(path.join(OUT, 'report-apps.md'), `# Rapport e2e — applications Twake en fenêtres (lot 8, ${new Date().toISOString()})\n\n` +
  `Instance ${host}, conteneur tdesk-e2e, vrai twake-sync, coupure réelle du réseau.\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} [${r.scenario}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') +
  `\n\nMesures : \`${JSON.stringify(metrics)}\`\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}** (${results.filter(r => r.ok).length}/${results.length})\n`);
console.log(JSON.stringify(metrics));
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
