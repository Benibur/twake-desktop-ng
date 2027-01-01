// End-to-end tests of the embedded office editor (lot 7). Runs INSIDE tdesk-e2e (bin/e2e office), against the test
// stack (instance claire, folder /OTL-app-<stamp>): the REAL twake-sync mounts claire's Drive (FUSE), the app opens
// files from the mount, the editors come from the stack's OnlyOffice 10.0.0, the container's network is really cut
// (ip link set eth0 down). Platform-side actions that must work while the container is offline go through the
// host-side helper (helper.mjs) via files in $OUT/rpc.
// Scenarios (ONLY=a,b): assets online offline switch div lock crash fonts        Screenshots: $OUT/screenshots/08-*.png
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ONLY = (process.env.ONLY || 'assets,online,offline,switch,div,lock,crash,fonts').split(',').filter(Boolean);
const TOKEN = '/secrets/token.json';
const tok = JSON.parse(fs.readFileSync(TOKEN, 'utf8'));
const DATA = '/tmp/office-sync', CACHE = '/tmp/office-cache', MNT = '/mnt/twake-claire';
const SOCK = `${DATA}/twake-sync.sock`;
const STAMP = new Date().toISOString().replace(/[-:]/g, '').slice(4, 15).replace('T', '-');
const FOLDER = `OTL-app-${STAMP}`;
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

// ---------------------------------------------------------------- host helper RPC
let rpcN = 0;
async function rpc(op, args, timeout = 60000) {
  const id = `${Date.now()}-${++rpcN}`, dir = path.join(OUT, 'rpc');
  fs.writeFileSync(path.join(dir, id + '.req.json.tmp'), JSON.stringify({ op, args }));
  fs.renameSync(path.join(dir, id + '.req.json.tmp'), path.join(dir, id + '.req.json'));
  const res = path.join(dir, id + '.res.json');
  const t = Date.now();
  while (Date.now() - t < timeout) {
    if (fs.existsSync(res)) { const r = JSON.parse(fs.readFileSync(res, 'utf8')); fs.rmSync(res); if (!r.ok) throw new Error(`rpc ${op}: ${r.error}`); return r.data; }
    await sleep(100);
  }
  throw new Error(`rpc ${op} timeout`);
}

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
function ensureNetwork() { try { if (defaultRoute && !networkUp()) restoreNetwork(); } catch { /* ignore */ } }

// ---------------------------------------------------------------- sync service (real twake-sync on claire)
const env = { ...process.env, TWAKE_TOKEN_FILE: TOKEN };
const D = ['--data-dir', DATA, '--cache-dir', CACHE];
for (const d of [DATA, CACHE, MNT]) fs.mkdirSync(d, { recursive: true });
let mount;
function startMount() {
  mount = spawn('twake-sync', [...D, 'mount', MNT, '--poll', '30'], { env, stdio: ['ignore', fs.openSync(path.join(LOGS, 'mount.log'), 'a'), fs.openSync(path.join(LOGS, 'mount.err.log'), 'a')] });
}
const xattr = p => { try { return Object.fromEntries(sh('getfattr', ['-d', '-m', '^user\\.twake\\.', '--absolute-names', p]).split('\n').map(l => /^user\.twake\.(\w+)="(.*)"$/.exec(l)).filter(Boolean).map(m => [m[1], m[2]])); } catch { return {}; } };
/** JSON-RPC call to the sync service (twake-sync rpc: its own connection). */
const svc = (method, params) => { try { return JSON.parse(sh('twake-sync', [...D, 'rpc', method, JSON.stringify(params)])).result; } catch (e) { return { error: String(e.stdout || e) }; } };
const textOf = f => execFileSync('python3', ['-I', 'tests/e2e/office/ooxml-text.py', f], { encoding: 'utf8', maxBuffer: 256 << 20 });
const waitFor = async (pred, ms = 10000, every = 250) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await pred()) return true; } catch { /* retry */ } await sleep(every); } return false; };

// ---------------------------------------------------------------- app
let app = null;
async function launch(label, extraEnv = {}, fresh = false) {
  const userData = '/tmp/office-ud';
  if (fresh) fs.rmSync(userData, { recursive: true, force: true });
  app = await electron.launch({
    executablePath: path.resolve('node_modules/electron/dist/electron'), args: ['--no-sandbox', '.'],
    env: { ...process.env, TDESK_TEST: '1', TDESK_USER_DATA: userData, TDESK_SERVICE: `socket:${SOCK}`, TDESK_OPEN: 'activity',
      TDESK_TEST_ACCOUNT: JSON.stringify({ url: tok.instance, name: 'Claire', deviceName: 'Twake Desktop NG (e2e office)' }),
      TDESK_TEST_TOKEN_FILE: TOKEN, TDESK_MOUNT_POINT: MNT, ...extraEnv },
  });
  app.label = label;
  app.userData = userData;
  app.startedAt = new Date().toISOString();
  const out = fs.createWriteStream(path.join(LOGS, `${label}.stdout.log`), { flags: 'a' });
  app.process().stdout?.on('data', d => out.write(d)); app.process().stderr?.on('data', d => out.write(d));
  await waitFor(() => app.evaluate(() => !!globalThis.__tdesk?.office), 30000); // test hooks set at the end of start-up
  return app;
}
async function closeApp() {
  if (!app) return;
  try { fs.copyFileSync(path.join(app.userData, 'logs', 'app.jsonl'), path.join(LOGS, `${app.label}.app.jsonl`)); } catch { /* none */ }
  const done = app.close().then(() => true, () => true);
  if (!(await Promise.race([done, sleep(8000).then(() => false)]))) { try { app.process().kill('SIGKILL'); } catch { /* gone */ } }
  app = null;
}
const office = (fn, ...args) => app.evaluate((_e, [f, a]) => globalThis.__tdesk.office[f](...a), [fn, args]);
const appLog = () => { try { return fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.ts >= app.startedAt); } catch { return []; } };
async function waitMode(id, modes, timeout) {
  const t = Date.now();
  for (;;) {
    const s = await office('state', id);
    if (s && [].concat(modes).includes(s.mode)) return s;
    if (s && s.mode === 'error') throw new Error('session error: ' + s.lastError);
    if (Date.now() - t > timeout) throw new Error(`timeout waiting for ${modes} (mode=${s && s.mode}, err=${s && s.lastError})`);
    await sleep(250);
  }
}
async function pageOf(winId) {
  for (let i = 0; i < 80; i++) {
    for (const p of app.windows()) {
      try { const id = await (await app.browserWindow(p)).evaluate(w => w.id); if (id === winId) return p; } catch { /* closing */ }
    }
    await sleep(250);
  }
  throw new Error('no page for window ' + winId);
}
/** Real screen capture of a window (X11), with the window manager's title bar. */
async function shot(winId, file) {
  const b = await app.evaluate(({ BrowserWindow }, id) => { const w = BrowserWindow.fromId(id); if (!w) return null; w.show(); w.focus(); w.moveTop(); return w.getBounds(); }, winId);
  if (!b) return;
  await sleep(700);
  try { sh('import', ['-window', 'root', '-crop', `${b.width}x${b.height + 24}+${b.x}+${Math.max(0, b.y - 24)}`, '+repage', path.join(SHOTS, file)]); }
  catch (e) { console.log('screenshot failed', file, e.message); }
}

// Type a marker in the editor (docx: new paragraph at the end; xlsx: a cell of column A; pptx: end of the title).
async function typeMarker(page, ext, text, { first = false, row = 10 } = {}) {
  const frame = page.frameLocator('iframe[name="frameEditor"]');
  await page.bringToFront();
  if (ext === 'docx') {
    if (first) { await frame.locator('#editor_sdk').click({ position: { x: 400, y: 300 } }); await page.keyboard.press('Control+End'); }
    await page.keyboard.press('Enter');
    await page.keyboard.type(text, { delay: 12 });
  } else if (ext === 'xlsx') {
    if (first) {
      await frame.locator('#editor_sdk').click({ position: { x: 300, y: 200 } });
      await page.keyboard.press('Control+Home');
      for (let i = 0; i < row; i++) await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.type(text, { delay: 12 });
    await page.keyboard.press('Enter');
  } else {
    if (first) {
      const box = await frame.locator('#editor_sdk').boundingBox();
      await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.42);
      await sleep(400);
      await page.keyboard.press('Control+End');
    }
    await page.keyboard.type(' ' + text, { delay: 12 });
  }
}
const M = k => `OTA${k}-${Date.now().toString(36)}`;
// Local save: Ctrl+S once the typed changes reached the editor's (fake) server; pressed again if the editor ignored it
// (a Ctrl+S right after typing, before the changes are sent, does not start a save).
async function ctrlS(page) {
  for (let i = 0; i < 3; i++) {
    const n = appLog().filter(e => e.event === 'local-save').length;
    await sleep(1500);
    await page.keyboard.press('Control+s');
    if (await waitFor(() => appLog().filter(e => e.event === 'local-save').length > n, 6000, 250)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- setup
const FILES = { 'Polices.docx': 'gen:fonts', 'Plan.docx': 'Plan de lancement.docx', 'Local.docx': 'Plan de lancement.docx', 'Budget.xlsx': 'Budget 2027.xlsx', 'Comite.pptx': 'Présentation comité.pptx',
  'Bascule.docx': 'Plan de lancement.docx', 'Divergence.docx': 'Plan de lancement.docx', 'Crash.docx': 'Plan de lancement.docx', 'Verrou.docx': 'Plan de lancement.docx' };
let setup;
try {
  setup = await rpc('setup', { folder: FOLDER, files: FILES });
  check('copies de test sur claire', Object.keys(setup.files).length === Object.keys(FILES).length, `/${FOLDER} : ${Object.keys(setup.files).join(', ')}`);
  const sync = spawnSync('twake-sync', [...D, 'sync'], { env, encoding: 'utf8' });
  check('twake-sync sync (claire)', sync.status === 0, (sync.stdout || sync.stderr).trim().slice(0, 160));
  startMount();
  check('montage FUSE du Drive de claire', await waitFor(() => fs.existsSync(path.join(MNT, FOLDER, 'Plan.docx')), 30000), `${MNT}/${FOLDER}`);
  for (const n of Object.keys(FILES)) fs.readFileSync(path.join(MNT, FOLDER, n)); // in the cache: available offline
  const x = xattr(path.join(MNT, FOLDER, 'Plan.docx'));
  check('chemin du montage → identifiant serveur (xattr user.twake.id)', x.id === setup.files['Plan.docx'].id, JSON.stringify(x));
} catch (e) { check('mise en place', false, String(e.stack || e).slice(0, 400)); }
const mp = n => path.join(MNT, FOLDER, n);
const fid = n => setup.files[n].id;

// OnlyOffice server of the test stack (bin/stack domain), passed by bin/e2e.
const ONLYOFFICE_URL = `https://onlyoffice.${process.env.TDESK_STACK_DOMAIN || 'cozy.tdesk.dev.sonadresse.com'}`;

// ---------------------------------------------------------------- scenarios
async function scAssets() {
  await launch('assets', {}, true);
  await waitFor(() => office('online'), 15000);
  const t0 = Date.now();
  const r = await office('prefetch', ONLYOFFICE_URL);
  metrics.prefetchMs = Date.now() - t0;
  check('éditeurs téléchargés depuis le serveur OnlyOffice de la stack, par version', /^10\.0\.0-\d+-[0-9a-f]{8}$/.test(r.build.id),
    `build ${r.build.id} (api.js), ${r.files} fichiers, ${(r.bytes / 1e6).toFixed(0)} Mo dont ${r.fonts} polices, ${r.missing} absents, ${metrics.prefetchMs} ms → ${r.dir}`);
  const fp = await office('fonts');
  const served = appLog().filter(e => e.event === 'asset-fetch-through' && /^(fonts\/|sdkjs\/common\/AllFonts)/.test(e.path)).length;
  check('polices : jeu libre de l\'application (AllFonts.js régénéré), aucune police prise sur le serveur', !!fp && fp.files > 50 && r.fonts === 0 && served === 0
    && !(fs.existsSync(path.join(r.dir, 'fonts')) && fs.readdirSync(path.join(r.dir, 'fonts')).length), fp ? `${fp.files} polices, jeu ${fp.version} (${fp.dir}) ; 0 police téléchargée` : 'pas de jeu de polices (pnpm fetch-fonts)');
  const x = await office('x2t');
  const pinned = fs.readFileSync('src/office/x2t.ts', 'utf8').match(/version: '([^']+)'/)[1];
  check('x2t-wasm : ressource versionnée de l\'application', x.version === pinned && fs.existsSync(path.join(x.dir, 'x2t.wasm')), `${x.version}, formats ${x.formats.join(' ')}, ${x.dir}`);
  const again = Date.now(); await office('prefetch', ONLYOFFICE_URL);
  check('2e passage : rien à retélécharger (cache par version)', Date.now() - again < 3000, `${Date.now() - again} ms`);
  await closeApp();
}

async function scOnline() {
  await launch('online');
  await waitFor(() => office('online'), 15000);
  const id = fid('Plan.docx');
  const t0 = Date.now();
  const s0 = await office('open', { path: mp('Plan.docx') });
  check('ouverture depuis le montage → magasin « mount » (service de synchro)', s0.store === 'mount' && s0.fileId === id, `${s0.mountPath}`);
  const s = await waitMode(id, 'online', 90000);
  metrics.openOnlineMs = Date.now() - t0;
  const page = await pageOf(s.winId);
  check('éditeur en ligne (GET /office/:id/open, jeton OAuth), indicateur « Collaboratif »', s.ui.pill.text === 'Collaboratif' && (await page.locator('#mode-text').textContent()) === 'Collaboratif',
    `${metrics.openOnlineMs} ms ; clé ${s.ooKeys[0]} ; titre « ${(await office('windows')).find(w => w.id === s.winId).title} »`);
  await sleep(2500);
  const m1 = M('1'), m2 = M('2');
  await typeMarker(page, 'docx', `Saisie en ligne ${m1}`, { first: true });
  // Co-editing: second window on the same document (new GET /office/:id/open → same session key).
  const s2 = await office('open', { path: mp('Plan.docx'), newWindow: true, x: 500 });
  const w2 = await (async () => { for (let i = 0; i < 360; i++) { const ss = (await office('sessions')).filter(x => x.fileId === id && x.winId !== s.winId && x.mode === 'online'); if (ss[0]) return ss[0]; await sleep(250); } throw new Error('2nd window not online'); })();
  check('2e fenêtre sur la même session collaborative (même clé)', w2.ooKeys[0] === s.ooKeys[0], `clé ${w2.ooKeys[0]} ; ${s2.mode}`);
  await sleep(2000);
  await typeMarker(page, 'docx', `Coédition ${m2}`);
  const tp = Date.now(); let seen = null;
  while (Date.now() - tp < 20000) {
    const r = await office('extractContains', String(w2.winId), [m2]);
    if (r.found[m2]) { seen = Date.now() - tp; break; }
    await sleep(200);
  }
  metrics.coeditMs = seen;
  check('coédition : le texte tapé dans la fenêtre 1 apparaît dans la fenêtre 2', seen !== null, seen !== null ? `${seen} ms` : 'non vu en 20 s');
  const st = await office('state', String(s.winId));
  await shot(s.winId, '08-01-collaboratif.png');
  check('avatars des co-éditeurs dans la barre de titre', st.participants.length >= 2, st.participants.join(', '));
  const page2 = await pageOf(w2.winId);
  await page2.close().catch(() => {});
  await app.evaluate(({ BrowserWindow }, wid) => BrowserWindow.fromId(wid)?.close(), w2.winId);
  await sleep(3000);
  // Ctrl+S (forcesave) → the DS writes a new version on the platform → the sync service pulls it into the mount.
  const before = (await rpc('check', { id, markers: [] })).rev;
  const ts = Date.now();
  await page.bringToFront();
  await page.keyboard.press('Control+s');
  let saved = null;
  while (Date.now() - ts < 40000) {
    const c = await rpc('check', { id, markers: [m1, m2] });
    if (c.rev !== before && c.found[m1] && c.found[m2]) { saved = { ms: Date.now() - ts, ...c }; break; }
    await sleep(1000);
  }
  check('Ctrl+S en ligne → nouvelle version écrite par OnlyOffice sur la plateforme', !!saved, saved ? `${saved.ms} ms, rév. ${saved.rev}, ${JSON.stringify(saved.uploadedBy)}` : 'non vue');
  // B.4: document edited here, content in the cache → marked "keep fresh": the service downloads the Document
  // Server's version into the cache by itself (state "cached" at the new revision, before anything reads the file).
  const info = svc('item.info', { local_path: mp('Plan.docx') });
  const fresh = await waitFor(() => { const x = xattr(mp('Plan.docx')); return x.rev === saved?.rev && x.state === 'cached'; }, 60000, 500);
  check('B.4 : version du Document Server téléchargée dans le cache sans lecture (document marqué « garder à jour »)', fresh && info.keep_fresh_until > Date.now() / 1000,
    `xattr ${JSON.stringify(xattr(mp('Plan.docx')))} ; keep_fresh_until ${info.keep_fresh_until && new Date(info.keep_fresh_until * 1000).toISOString()}`);
  const pulled = await waitFor(() => textOf(mp('Plan.docx')).includes(m2), 60000, 1000);
  const xa = xattr(mp('Plan.docx'));
  check('le service de synchro rapatrie la version dans le montage (l\'éditeur n\'écrit rien en ligne)', pulled && xa.rev === saved?.rev, `xattr ${JSON.stringify(xa)}`);
  const writes = appLog().filter(e => /mount-written|local-save/.test(e.event));
  check('aucune écriture de l\'éditeur dans le montage en mode collaboratif', writes.length === 0, `${writes.length} écriture(s)`);
  await closeApp();
}

async function scOffline() {
  for (const [name, ext, row] of [['Local.docx', 'docx', 10], ['Budget.xlsx', 'xlsx', 12], ['Comite.pptx', 'pptx', 0]]) {
    cur = `offline-${ext}`;
    await launch(`offline-${ext}`);
    await waitFor(() => office('online'), 15000);
    const id = fid(name);
    fs.readFileSync(mp(name)); // latest version in the cache (an earlier scenario may have left a newer server version)
    const cutAt = cutNetwork();
    await waitFor(async () => !(await office('online')), 10000);
    const t0 = Date.now();
    await office('open', { path: mp(name) });
    const s = await waitMode(id, 'local', 60000);
    metrics[`openOffline_${ext}`] = Date.now() - t0;
    const page = await pageOf(s.winId);
    const typed = await waitFor(async () => (await office('state', String(s.winId)))?.icon === 'type', 10000);
    const typeId = `app.twake.desktop.ng.office-${ext}`;
    const classed = await waitFor(() => appLog().some(e => e.event === 'window-class' && e.id === typeId && e.ok), 10000);
    check(`${name} : fenêtre de l'éditeur avec l'icône du type de document et son propre groupe (classe X11 ${typeId}, hors ligne aussi)`, !!typed && !!classed,
      `${(await office('state', String(s.winId)))?.icon}, classe ${classed ? 'posée' : 'absente'}`);
    check(`${name} ouvert hors ligne dans l'éditeur local (« Local · hors ligne »)`, s.origin === 'cold' && (await page.locator('#mode-text').textContent()) === 'Local · hors ligne', `${metrics[`openOffline_${ext}`]} ms, build ${s.build}`);
    await sleep(2000);
    const m = M(ext);
    await typeMarker(page, ext, `Hors ligne ${m}`, { first: true, row });
    await sleep(800);
    await page.keyboard.press('Control+s');
    const inMount = await waitFor(() => textOf(mp(name)).includes(m), 20000, 500);
    const xa = xattr(mp(name));
    check('Ctrl+S → écrit dans le montage (le service l\'enverra), état « pending »', inMount && /pending|syncing/.test(xa.state), `xattr ${JSON.stringify(xa)}`);
    const logs = appLog().filter(e => e.ts >= new Date(cutAt).toISOString());
    const blocked = logs.filter(e => e.event === 'office-blocked-network').length, misses = logs.filter(e => e.event === 'asset-miss-offline').length;
    check('aucun accès réseau ni fichier d\'éditeur manquant pendant l\'édition hors ligne', blocked === 0 && misses === 0, `${blocked} requête(s) bloquée(s), ${misses} fichier(s) absent(s) du cache`);
    await shot(s.winId, `08-0${ext === 'docx' ? 2 : ext === 'xlsx' ? 3 : 4}-hors-ligne-${ext}.png`);
    const back = restoreNetwork();
    const s2 = await waitMode(id, 'online', 180000);
    metrics[`return_${ext}`] = Date.now() - back;
    const c = await rpc('check', { id, markers: [m] });
    check('retour du réseau : le service envoie, retour automatique en collaboratif', c.found[m] && s2.ooKeys.length >= 1, `${metrics[`return_${ext}`]} ms ; plateforme rév. ${c.rev} contient la saisie : ${c.found[m]}`);
    const sends = appLog().filter(e => e.event === 'send-back');
    check('un seul envoi (par le service de synchro), pas de copie de conflit', sends.length === 1 && sends[0].result === 'uploaded' && !(await rpc('list', { dirId: setup.dirId })).some(f => /conflit|\(2\)/.test(f.name)), JSON.stringify(sends.map(x => x.result)));
    if (ext === 'docx') await shot(s2.winId, '08-05-retour-collaboratif.png');
    await closeApp();
  }
}

async function scSwitch(div) {
  const name = div ? 'Divergence.docx' : 'Bascule.docx', id = fid(name);
  await launch(div ? 'div' : 'switch');
  await waitFor(() => office('online'), 15000);
  await office('open', { path: mp(name) });
  const s = await waitMode(id, 'online', 90000);
  const keyAtCut = s.ooKeys.at(-1);
  const page = await pageOf(s.winId);
  await sleep(2500);
  const mk = { a: M('a'), b: M('b'), c: M('c'), o: M('o') };
  await typeMarker(page, 'docx', `Acquitté ${mk.a}`, { first: true });
  await sleep(4000);
  await typeMarker(page, 'docx', `Juste avant la coupure ${mk.b}`);
  const cutAt = cutNetwork();
  await sleep(1200);
  await shot(s.winId, div ? '08-11-div-coupure.png' : '08-06-reconnexion.png');
  const sl = await waitMode(id, 'local', 60000);
  metrics[`${cur}_cutToLocal`] = Date.now() - cutAt;
  const x = await office('extractContains', id, [mk.a, mk.b]);
  const ev = appLog().find(e => e.event === 'extract');
  check('coupure → bascule en local (délai de grâce 3 s), document extrait de la mémoire de l\'éditeur en ligne', sl.origin === 'switched' && x.found[mk.a] && x.found[mk.b],
    `${metrics[`${cur}_cutToLocal`]} ms ; origine ${ev && ev.origin} ; texte non acquitté conservé : ${x.found[mk.b]}`);
  await sleep(1500);
  if (!div) await shot(sl.winId, '08-07-bascule-locale.png');
  await typeMarker(page, 'docx', `Hors ligne ${mk.c}`, { first: true });
  await sleep(800);
  await page.keyboard.press('Control+s');
  await sleep(2500);
  const j = await office('journalContains', id, [mk.c]);
  check('Ctrl+S après bascule → journal local, rien dans le montage avant le retour (D2 bis)', j && j[mk.c] && !textOf(mp(name)).includes(mk.c), JSON.stringify(j));
  if (div) {
    await sleep(15000);
    const o = await rpc('other', { id, marker: mk.o });
    check('un autre client modifie le fichier pendant la coupure', o.status === 200, JSON.stringify(o));
  }
  while (Date.now() - cutAt < 30000) await sleep(250);
  const back = restoreNetwork();
  if (div) {
    // F.2 (Ben, 2026-12-15): our version becomes the conflict copy, the window stays on it, reopened in collaborative
    // mode, with « Modifié par <nom> pendant votre absence : ouvrir sa version ».
    const win = String(s.winId);
    let sd = null;
    const t = Date.now();
    while (Date.now() - t < 240000) {
      sd = await office('state', win);
      if (sd && sd.mode === 'online' && sd.fileId !== id && sd.conflict) break;
      if (sd && ['diverged', 'error'].includes(sd.mode)) break;
      await sleep(500);
    }
    metrics.div_backToCopyOnline = Date.now() - back;
    await sleep(2000);
    await shot(sd.winId, '08-09-divergence.png');
    const files = await rpc('list', { dirId: setup.dirId });
    const copy = files.find(f => f.name === sd.conflict?.copyName);
    const cc = copy && await rpc('check', { id: copy.id, markers: [mk.a, mk.b, mk.c] });
    const orig = await rpc('check', { id, markers: [mk.o, mk.c] });
    const today = (d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`)(new Date());
    check('divergence : copie de conflit « Nom (conflit Claire AAAA-MM-JJ).docx » (date locale) créée dans le dossier Twake Drive et envoyée par le service', !!copy && copy.name.endsWith(`(conflit Claire ${today}).docx`), `${sd.conflict?.copyName} (${metrics.div_backToCopyOnline} ms)`);
    check('rien de perdu : la copie a toutes nos saisies, l\'original garde celle de l\'autre', cc && Object.values(cc.found).every(Boolean) && orig.found[mk.o] && !orig.found[mk.c], `copie ${JSON.stringify(cc && cc.found)} ; original ${JSON.stringify(orig.found)}`);
    check('la fenêtre reste sur notre version : la copie, rouverte en collaboratif', sd.mode === 'online' && copy && sd.fileId === copy.id && sd.ui.pill.text === 'Collaboratif', `mode ${sd.mode}, fichier ${sd.name}`);
    const bt = sd.ui.banner?.title || '';
    check('bandeau « Modifié par <nom> pendant votre absence : ouvrir sa version »', /^Modifié par .+ pendant votre absence :$/.test(bt) && (sd.ui.banner?.actions || []).some(a => a.id === 'open-theirs' && a.label === 'ouvrir sa version'),
      `${bt} [${(sd.ui.banner?.actions || []).map(a => a.label).join(', ')}] ${sd.ui.banner?.small || ''}`);
    const page2 = await pageOf(sd.winId);
    await page2.click('#action-open-theirs');
    const st = await waitMode(id, 'online', 90000);
    check('« ouvrir sa version » → la version du serveur (l\'original) dans sa propre fenêtre, en collaboratif', st.winId !== sd.winId && st.fileId === id, `fenêtre ${st.winId} : ${st.name}`);
  } else {
    const so = await waitMode(id, 'online', 180000);
    metrics.switch_backToOnline = Date.now() - back;
    const c = await rpc('check', { id, markers: [mk.a, mk.b, mk.c] });
    const files = await rpc('list', { dirId: setup.dirId });
    const dec = appLog().find(e => e.event === 'return-decision');
    check('retour : pas de divergence, la version locale devient la version courante (envoyée par le service)', Object.values(c.found).every(Boolean) && !files.some(f => /^Bascule.*(conflit|\(2\))/.test(f.name)),
      `${metrics.switch_backToOnline} ms ; décision ${dec && dec.change} (attente ${dec && dec.waitedMs} ms) ; ${JSON.stringify(c.found)} ; rév. ${c.rev}`);
    // Compared with the key of the session cut by the network, not with the previous entry: openOnline() retries
    // (editor not ready right after the upload) push the same new key again (flaky run of 2026-12-17: k0 → k1 → k1).
    const retries = appLog().filter(e => e.event === 'online-open-attempt-failed' && e.ts >= new Date(back).toISOString());
    check('réouverture automatique en collaboratif, nouvelle clé de session', !!keyAtCut && so.ooKeys.at(-1) !== keyAtCut,
      `${keyAtCut} → ${so.ooKeys.at(-1)} (clés : ${so.ooKeys.join(' → ')} ; ${retries.length} nouvelle(s) tentative(s) d'ouverture${retries.length ? ' : ' + retries.map(e => e.error).join(' ; ') : ''})`);
    await sleep(2000);
    await shot(so.winId, '08-08-retour-sans-divergence.png');
  }
  await closeApp();
}

// F.3 (Ben, 2026-12-15): preference « Édition collaborative » off = always local, online too. The edit lock keeps
// the service from replacing the file under the editor; a server change meanwhile → at our next save, our version
// goes into the conflict copy (made by the service), the original keeps the server version, and the window goes on
// with our version.
// Free font pack: a docx in Calibri, Cambria, Arial, Times New Roman, Courier New, opened online (platform's
// Document Server, its own fonts) then offline (the app's pack): substitutes used, same page count.
async function scFonts() {
  cur = 'fonts';
  const name = 'Polices.docx', id = fid(name);
  const pages = async winId => { const page = await pageOf(winId);
    for (let i = 0; i < 40; i++) {
      const n = await page.frameLocator('iframe[name="frameEditor"]').locator('body').evaluate(() => { const e = window.editor || (window.Asc && Asc.editor); return e && e.getCountPages ? e.getCountPages() : 0; }).catch(() => 0);
      if (n > 0) return n;
      await sleep(500);
    }
    return 0; };
  await launch('fonts-online');
  await waitFor(() => office('online'), 15000);
  fs.readFileSync(mp(name));
  await office('open', { path: mp(name) });
  const so = await waitMode(id, 'online', 90000);
  await sleep(4000);
  const pOnline = await pages(so.winId);
  await shot(so.winId, '08-13-polices-en-ligne.png');
  await closeApp();
  await launch('fonts-local');
  await waitFor(() => office('online'), 15000);
  cutNetwork();
  await waitFor(async () => !(await office('online')), 10000);
  await office('open', { path: mp(name) });
  const sl = await waitMode(id, 'local', 60000);
  await sleep(4000);
  const pLocal = await pages(sl.winId);
  await shot(sl.winId, '08-14-polices-libres-hors-ligne.png');
  // Font files the local editor loaded (from the pack), named through the pack's AllFonts.js.
  const fp = await office('fonts');
  const all = fs.readFileSync(path.join(fp.dir, 'sdkjs/common/AllFonts.js'), 'utf8');
  const files = JSON.parse(/__fonts_files"\]\s*=\s*(\[[^\]]*\])/.exec(all)[1]);
  const infos = JSON.parse(/__fonts_infos"\]\s*=\s*(\[[\s\S]*?\]\s*\]);/.exec(all)[1]);
  const used = new Set();
  for (const e of appLog().filter(x => x.event === 'office-font')) {
    const idx = files.indexOf(e.file);
    for (const i of infos) if ([i[1], i[3], i[5], i[7]].includes(idx)) used.add(i[0]);
  }
  const want = ['Carlito', 'Caladea', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono'];
  check('hors ligne : Calibri, Cambria, Arial, Times New Roman, Courier New affichées avec Carlito, Caladea, Liberation Sans / Serif / Mono (jeu libre)',
    want.every(f => used.has(f)), `polices chargées : ${[...used].sort().join(', ')}`);
  check('mise en page gardée : même nombre de pages qu\'en ligne (polices du Document Server)', pLocal > 0 && pLocal === pOnline, `${pOnline} page(s) en ligne, ${pLocal} hors ligne`);
  restoreNetwork();
  await closeApp();
}

async function scLock() {
  const name = 'Verrou.docx', id = fid(name);
  const cfgFile = '/tmp/office-ud/config.json';
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { return {}; } })();
  fs.mkdirSync('/tmp/office-ud', { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, officeCollaborative: false }));
  try {
    await launch('lock');
    await waitFor(() => office('online'), 15000);
    fs.readFileSync(mp(name));
    await office('open', { path: mp(name) });
    const s = await waitMode(id, 'local', 60000);
    const win = String(s.winId);
    const i0 = svc('item.info', { local_path: mp(name) });
    check('préférence « toujours en local » : ouvert en local alors que le réseau est là, fichier verrouillé (edit.begin)', s.origin === 'cold' && await office('online') && !!i0.edit_lock, `item.info ${JSON.stringify({ state: i0.state, edit_lock: i0.edit_lock })}`);
    const page = await pageOf(s.winId);
    await sleep(2000);
    const mk = { a: M('la'), o: M('lo'), b: M('lb'), c: M('lc') };
    await typeMarker(page, 'docx', `Local 1 ${mk.a}`, { first: true });
    await sleep(800);
    await ctrlS(page);
    const up = await waitFor(async () => (await rpc('check', { id, markers: [mk.a] })).found[mk.a], 60000, 1000);
    check('Ctrl+S → écrit dans le dossier Twake Drive, envoyé par le service', up);
    await sleep(3000); // our own upload settled (rev seen by the editor)
    const o = await rpc('other', { id, marker: mk.o });
    const held = await waitFor(() => !!svc('item.info', { local_path: mp(name) }).held_rev, 60000, 1000);
    const i1 = svc('item.info', { local_path: mp(name) });
    check('un autre client modifie le document : version retenue par le service, le fichier n\'est pas remplacé sous l\'éditeur', o.status === 200 && held && !textOf(mp(name)).includes(mk.o),
      `held_rev ${i1.held_rev} (serveur ${o.rev}) ; rév. du fichier ${i1.rev}`);
    await typeMarker(page, 'docx', `Local 2 ${mk.b}`);
    await sleep(800);
    await ctrlS(page);
    let sc = null;
    const t = Date.now();
    while (Date.now() - t < 120000) { sc = await office('state', win); if (sc && sc.fileId !== id) break; await sleep(500); }
    const files = await rpc('list', { dirId: setup.dirId });
    const copy = files.find(f => /^Verrou \(conflit Claire \d{4}-\d{2}-\d{2}\)\.docx$/.test(f.name));
    const cc = copy && await rpc('check', { id: copy.id, markers: [mk.a, mk.b] });
    const orig = await rpc('check', { id, markers: [mk.o, mk.b] });
    check('enregistrement après le changement distant → copie de conflit = notre version, l\'original garde la version du serveur (rien d\'écrasé)',
      cc && cc.found[mk.a] && cc.found[mk.b] && orig.found[mk.o] && !orig.found[mk.b], `${copy && copy.name} ${JSON.stringify(cc && cc.found)} ; original ${JSON.stringify(orig.found)}`);
    check('la fenêtre continue en local sur notre version (la copie), bandeau « Modifié par … : ouvrir sa version »',
      sc && copy && sc.fileId === copy.id && sc.mode === 'local' && /^Modifié par .+ pendant que vous l'éditiez :$/.test(sc.ui.banner?.title || ''), `${sc && sc.name} (${sc && sc.mode}) — ${sc && sc.ui.banner?.title}`);
    await shot(s.winId, '08-12-toujours-local-conflit.png');
    await typeMarker(page, 'docx', `Local 3 ${mk.c}`);
    await sleep(800);
    await ctrlS(page);
    const inCopy = await waitFor(async () => copy && (await rpc('check', { id: copy.id, markers: [mk.c] })).found[mk.c], 60000, 1000);
    const orig2 = await rpc('check', { id, markers: [mk.c] });
    check('l\'enregistrement suivant va dans la copie, l\'original n\'est pas touché', inCopy && !orig2.found[mk.c], `original ${JSON.stringify(orig2.found)}`);
    await closeApp();
    const i2 = copy ? svc('item.info', { id: copy.id }) : {};
    check('application fermée → plus de verrou (lié à la connexion)', !i2.edit_lock && !svc('item.info', { id }).edit_lock, JSON.stringify({ copy: i2.edit_lock }));
  } finally {
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, officeCollaborative: true }));
  }
}

async function scCrash() {
  const name = 'Crash.docx', id = fid(name);
  await launch('crash-1');
  await waitFor(() => office('online'), 15000);
  fs.readFileSync(mp(name));
  cutNetwork();
  await waitFor(async () => !(await office('online')), 10000);
  await office('open', { path: mp(name) });
  const s = await waitMode(id, 'local', 60000);
  const page = await pageOf(s.winId);
  await sleep(2000);
  const m = M('k');
  await typeMarker(page, 'docx', `Avant le plantage ${m}`, { first: true });
  const snap = await waitFor(async () => { const j = await office('journalContains', id, [m]); return j && j[m]; }, 15000, 500);
  check('journal anti-plantage : instantané écrit après la saisie (sans Ctrl+S)', snap, 'snapshot.bin contient la saisie');
  check('le montage n\'a pas encore la saisie (pas enregistrée)', !textOf(mp(name)).includes(m));
  await app.evaluate(() => globalThis.__tdesk.office.crash()).catch(() => {});
  await sleep(1500);
  app = null;
  await launch('crash-2', { TDESK_OFFICE_RECOVER: 'auto' });
  const sr = await waitMode(id, 'local', 60000);
  const r = await office('extractContains', id, [m]);
  await sleep(1500);
  await shot(sr.winId, '08-10-recuperation.png');
  check('au redémarrage : document récupéré du journal, saisie présente', r.found[m] && /récupéré/.test(sr.ui.banner?.title || ''), sr.ui.banner?.title);
  restoreNetwork();
  await waitMode(id, 'online', 180000);
  const c = await rpc('check', { id, markers: [m] });
  check('retour du réseau : la saisie récupérée est envoyée', c.found[m], `rév. ${c.rev}`);
  await closeApp();
}

const SC = { assets: scAssets, online: scOnline, offline: scOffline, switch: () => scSwitch(false), div: () => scSwitch(true), lock: scLock, crash: scCrash, fonts: scFonts };
if (setup) {
  for (const name of ONLY) {
    cur = name;
    try { await SC[name](); } catch (e) {
      check('scénario terminé sans erreur', false, String(e.stack || e).slice(0, 600));
      if (app) { try { const ss = await office('sessions'); for (const s of ss) if (s.winId) await shot(s.winId, `erreur-${name}.png`); } catch { /* ignore */ } }
      ensureNetwork();
      await closeApp();
    }
    ensureNetwork();
  }
}
ensureNetwork();
try { mount?.kill('SIGTERM'); await sleep(1500); spawnSync('fusermount3', ['-u', MNT]); } catch { /* ignore */ }

const ok = results.every(r => r.ok);
const md = [`# Éditeur Office intégré (lot 7) — ${new Date().toISOString()}`, '', `Instance claire, dossier /${FOLDER} ; OnlyOffice de la stack ; vrai twake-sync (FUSE) ; coupure réseau réelle du conteneur.`, ''];
let last = null;
for (const r of results) { if (r.scenario !== last) { md.push('', `## ${r.scenario}`, ''); last = r.scenario; } md.push(`- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`); }
md.push('', '```json', JSON.stringify(metrics, null, 1), '```', '', `Résultat : **${ok ? 'tout est vert' : 'échecs'}** (${results.filter(r => r.ok).length}/${results.length})`, '');
fs.writeFileSync(path.join(OUT, 'report-office.md'), md.join('\n'));
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
