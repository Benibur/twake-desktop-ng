// End-to-end tests of the Twake applications in windows (lot 8, first step). Runs INSIDE tdesk-e2e (bin/e2e apps),
// against the test stack, instance alice (read-only: nothing is written on her Drive):
//   launcher   GET /apps/ through the app (all installed applications)
//   online     Drive window: login page in the window (shared persistent partition), Drive online, folder opened,
//              links (other application → its window, external → browser), error reports blocked, office document
//              → our editor, session kept after a restart (no second login)
//   offline    real network cut (ip link set eth0 down): band, cold reload of Drive answered by the REAL twake-sync
//              (tree.list / item.info) and the copies kept online, folder contents == service, PDF preview from
//              the cache, write actions refused (« disponible au retour du réseau »), other app → "needs network"
//   back       network back: band « Connexion rétablie », automatic reload, Drive online again
// Screenshots: $OUT/screenshots/12-*.png       Report: $OUT/report-apps.md
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ONLY = (process.env.ONLY || 'launcher,online,offline,back').split(',').filter(Boolean);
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
function cutNetwork() { defaultRoute = sh('ip', ['route', 'show', 'default']); sh('ip', ['link', 'set', 'eth0', 'down']); return Date.now(); }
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
async function launch(label, fresh = false) {
  if (fresh) fs.rmSync(USER_DATA, { recursive: true, force: true });
  app = await electron.launch({
    executablePath: path.resolve('node_modules/electron/dist/electron'), args: ['--no-sandbox', '.'],
    env: { ...process.env, TDESK_TEST: '1', TDESK_USER_DATA: USER_DATA, TDESK_SERVICE: `socket:${SOCK}`, TDESK_OPEN: 'main',
      TDESK_TEST_ACCOUNT: JSON.stringify({ url: INSTANCE, name: 'Alice', deviceName: 'Twake Desktop NG (e2e apps)' }),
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

/** Waits for the Drive list to show `names` (all). */
const showsAll = async (names, ms = 20000) => waitFor(async () => { const t = await text('drive'); return names.every(n => t.includes(n)) ? t : false; }, ms);

// ---------------------------------------------------------------- setup
try {
  const sync = spawnSync('twake-sync', [...D, 'sync'], { env, encoding: 'utf8' });
  check('twake-sync sync (alice)', sync.status === 0, (sync.stdout || sync.stderr).trim().slice(0, 160));
  startMount();
  check('montage FUSE du Drive d\'alice', await waitFor(() => fs.existsSync(path.join(MNT, 'Documents')), 30000), MNT);
  await waitFor(() => { try { rpc('status'); return true; } catch { return false; } }, 20000);
  rpc('pin', { path: '/Documents' });
  const ready = await waitFor(() => rpc('tree.list', { path: '/Documents', files: true }).every(n => n.type !== 'file' || n.offline_state === 'up_to_date'), 60000);
  check('/Documents épinglé et téléchargé (disponible hors ligne)', ready, JSON.stringify(rpc('tree.list', { path: '/Documents', files: true }).map(n => [n.name, n.offline_state])));
  const it = rpc('item.info', { path: '/Documents' });
  check('item.info du service (Linux) : identifiant, chemin, parent', it.id && it.path === '/Documents' && it.dir_id === 'io.cozy.files.root-dir', JSON.stringify(it).slice(0, 200));
} catch (e) { check('mise en place', false, String(e.stack || e).slice(0, 400)); }

const DOCS = () => rpc('tree.list', { path: '/Documents', files: true }).map(n => n.name);
const ROOT = () => rpc('tree.list', { path: '/', files: true }).filter(n => !n.id.startsWith('local.')).map(n => n.name);

// ---------------------------------------------------------------- scenarios
async function scLauncher() {
  await launch('launcher', true);
  const l = await hook('listApps');
  const r = await fetch(`${INSTANCE}/apps/`, { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/vnd.api+json' } });
  const server = (await r.json()).data.map(d => d.attributes.slug).filter(s => s !== 'onboarding');
  const slugs = l.apps.map(a => a.slug);
  check('Lanceur : toutes les applications installées sur l\'espace (GET /apps/, sauf onboarding)', server.every(s => slugs.includes(s)) && slugs[0] === 'drive',
    `${slugs.join(', ')} (serveur : ${server.length})`);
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

async function scOnline() {
  await launch('online', !ONLY.includes('launcher'));
  await hook('openApp', 'drive');
  const w0 = await waitFor(() => win('drive'), 10000);
  check('Fenêtre Drive ouverte (une fenêtre par application)', !!w0);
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
  await clickText('drive', 'Documents', 2);
  const docs = DOCS();
  const inDocs = await showsAll(docs, 20000);
  if (!inDocs) { await clickText('drive', 'Documents', 1).catch(() => {}); }
  check('Drive en ligne : dossier Documents ouvert', !!(inDocs || await showsAll(docs, 10000)), docs.join(', '));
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
    await clickText('drive', docx, 2);
    const opened = await waitFor(async () => (await hook('state')) && (await app.evaluate(() => globalThis.__tdesk.office?.sessions() ?? [])).length > 0, 20000);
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
  const band = await apps('band', 'drive');
  check('Bandeau « Hors ligne » de Twake Desktop NG au-dessus de Drive', band?.kind === 'offline', band?.text);
  await clickText('drive', 'Documents', 2).catch(() => {});
  let inDocs = await showsAll(docs, 15000);
  if (!inDocs) { await clickText('drive', 'Documents', 1).catch(() => {}); inDocs = await showsAll(docs, 10000); }
  check('Hors ligne : dossier Documents ouvert, même contenu que le service (tree.list)', !!inDocs, docs.join(', '));
  await sleep(1200);
  await shot('drive', '12-apps-2-drive-hors-ligne.png');
  // Preview of a PDF kept on this device (content read from the mount).
  const pdf = docs.find(n => /\.pdf$/.test(n));
  if (pdf) {
    const before = (await apps('state')).stats.drive?.local ?? 0;
    await clickText('drive', pdf, 2).catch(() => {});
    const served = await waitFor(() => appLog().some(e => e.event === 'drive-offline-content'), 15000);
    check('Hors ligne : aperçu d\'un PDF disponible sur l\'appareil (contenu lu dans le cache du service)', !!served,
      JSON.stringify(appLog().filter(e => e.event === 'drive-offline-content').slice(-1)[0] ?? {}) + `, réponses locales ${before} → ${(await apps('state')).stats.drive?.local}`);
    await sleep(2500);
    await shot('drive', '12-apps-3-apercu-hors-ligne.png');
    await apps('key', 'drive', 'Escape');
    await sleep(800);
  }
  // Write action from Drive's own interface: refused, with the information « disponible au retour du réseau ».
  const refusedBefore = (await apps('state')).stats.drive?.refused ?? 0;
  const created = await createFolderViaUi(`Hors-ligne-${Date.now().toString(36)}`);
  const refused = await waitFor(async () => ((await apps('state')).stats.drive?.refused ?? 0) > refusedBefore, 15000);
  const nb = await apps('band', 'drive');
  check('Hors ligne : création de dossier depuis Drive refusée, bandeau « disponible au retour du réseau »', !!refused && nb?.kind === 'notice' && /retour du réseau/.test(nb.text),
    `${created}; bandeau : ${nb?.text}`);
  await sleep(1500);
  await shot('drive', '12-apps-4-action-refusee.png');
  await dump('offline-after-write');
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
  const reloaded = await waitFor(async () => (await apps('state')).stats.reloadsAfterReturn > reloadsBefore, 15000);
  check('Retour du réseau : fenêtre Drive rechargée automatiquement', !!reloaded);
  const fine = await waitFor(async () => { const b = await apps('band', 'drive'); return b?.kind === 'updated' ? b : false; }, 30000);
  check('Après rechargement : Drive en ligne, bandeau « … est à jour »', !!fine, fine?.text);
  const online = await showsAll(DOCS(), 20000); // the reload keeps the folder that was shown (Documents)
  const st = await apps('state');
  check('Drive affiché depuis le serveur (aucune réponse locale depuis le retour du réseau)', !!online && !st.offline && st.stats.local === localBefore, `passées ${st.stats.passed}, locales ${localBefore} → ${st.stats.local}`);
  await shot('drive', '12-apps-7-drive-a-jour.png');
  const nn = await waitFor(async () => { const w = await win('settings'); return w && !w.needsNetwork && w.url.startsWith(APP('settings')); }, 20000);
  check('Autre application : rechargée seule au retour du réseau', !!nn, (await win('settings'))?.url.split('?')[0]);
}

const SC = { launcher: scLauncher, online: scOnline, offline: scOffline, back: scBack };
for (const name of ONLY) {
  cur = name;
  console.log(`\n# ${name}`);
  try { await SC[name](); }
  catch (e) { check(`${name} : déroulé`, false, String(e.stack || e).slice(0, 500)); await dump(`${name}-error`).catch(() => {}); }
}
try { if (defaultRoute && !networkUp()) restoreNetwork(); } catch { /* ignore */ }
await closeApp();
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
