// End-to-end tests of the embedded office editor (lot 7). Runs INSIDE tdesk-e2e (bin/e2e office), against the test
// stack (instance claire, folder /OTL-app-<stamp>): the REAL twake-sync mounts claire's Drive (FUSE), the app opens
// files from the mount, the editors come from the stack's OnlyOffice 10.0.0, the container's network is really cut
// (ip link set eth0 down). Platform-side actions that must work while the container is offline go through the
// host-side helper (helper.mjs) via files in $OUT/rpc.
// Scenarios (ONLY=a,b): assets online offline switch div crash        Screenshots: $OUT/screenshots/08-*.png
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ONLY = (process.env.ONLY || 'assets,online,offline,switch,div,crash').split(',').filter(Boolean);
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

// ---------------------------------------------------------------- setup
const FILES = { 'Plan.docx': 'Plan de lancement.docx', 'Local.docx': 'Plan de lancement.docx', 'Budget.xlsx': 'Budget 2027.xlsx', 'Comite.pptx': 'Présentation comité.pptx',
  'Bascule.docx': 'Plan de lancement.docx', 'Divergence.docx': 'Plan de lancement.docx', 'Crash.docx': 'Plan de lancement.docx' };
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

// ---------------------------------------------------------------- scenarios
async function scAssets() {
  await launch('assets', {}, true);
  await waitFor(() => office('online'), 15000);
  const t0 = Date.now();
  const r = await office('prefetch', 'https://onlyoffice.cozy.tdesk.dev.sonadresse.com');
  metrics.prefetchMs = Date.now() - t0;
  check('éditeurs téléchargés depuis le serveur OnlyOffice de la stack, par version', /^10\.0\.0-\d+-[0-9a-f]{8}$/.test(r.build.id),
    `build ${r.build.id} (api.js), ${r.files} fichiers, ${(r.bytes / 1e6).toFixed(0)} Mo dont ${r.fonts} polices, ${r.missing} absents, ${metrics.prefetchMs} ms → ${r.dir}`);
  check('polices venues du serveur (AllFonts.js), aucune police livrée avec l\'application', r.fonts > 50 && !sh('find', ['dist', 'vendor', '-iname', '*.ttf', '-o', '-iname', '*.otf']).length, `${r.fonts} polices dans le cache`);
  const x = await office('x2t');
  check('x2t-wasm : ressource versionnée de l\'application', x.version === '9.3.2+4' && fs.existsSync(path.join(x.dir, 'x2t.wasm')), `${x.version}, formats ${x.formats.join(' ')}, ${x.dir}`);
  const again = Date.now(); await office('prefetch', 'https://onlyoffice.cozy.tdesk.dev.sonadresse.com');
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
    const sd = await waitMode(id, 'diverged', 180000);
    metrics.div_backToDiverged = Date.now() - back;
    await sleep(1500);
    await shot(sd.winId, '08-09-divergence.png');
    const files = await rpc('list', { dirId: setup.dirId });
    const copy = files.find(f => f.name === sd.conflict.copyName);
    const cc = copy && await rpc('check', { id: copy.id, markers: [mk.a, mk.b, mk.c] });
    const orig = await rpc('check', { id, markers: [mk.o, mk.c] });
    check('divergence : copie de conflit « Nom (conflit Claire AAAA-MM-JJ).docx » créée dans le montage et envoyée par le service', !!copy && /\(conflit Claire \d{4}-\d{2}-\d{2}\)\.docx$/.test(copy.name), `${sd.conflict.copyName} (${metrics.div_backToDiverged} ms)`);
    check('rien de perdu : la copie a toutes nos saisies, l\'original garde celle de l\'autre', cc && Object.values(cc.found).every(Boolean) && orig.found[mk.o] && !orig.found[mk.c], `copie ${JSON.stringify(cc && cc.found)} ; original ${JSON.stringify(orig.found)}`);
    await page.click('#action-open-online');
    const so = await waitMode(id, 'online', 90000);
    check('« Ouvrir la version collaborative » → éditeur en ligne', so.mode === 'online');
  } else {
    const so = await waitMode(id, 'online', 180000);
    metrics.switch_backToOnline = Date.now() - back;
    const c = await rpc('check', { id, markers: [mk.a, mk.b, mk.c] });
    const files = await rpc('list', { dirId: setup.dirId });
    const dec = appLog().find(e => e.event === 'return-decision');
    check('retour : pas de divergence, la version locale devient la version courante (envoyée par le service)', Object.values(c.found).every(Boolean) && !files.some(f => /^Bascule.*(conflit|\(2\))/.test(f.name)),
      `${metrics.switch_backToOnline} ms ; décision ${dec && dec.change} (attente ${dec && dec.waitedMs} ms) ; ${JSON.stringify(c.found)} ; rév. ${c.rev}`);
    check('réouverture automatique en collaboratif, nouvelle clé de session', so.ooKeys.length >= 2 && so.ooKeys.at(-1) !== so.ooKeys.at(-2), so.ooKeys.join(' → '));
    await sleep(2000);
    await shot(so.winId, '08-08-retour-sans-divergence.png');
  }
  await closeApp();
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

const SC = { assets: scAssets, online: scOnline, offline: scOffline, switch: () => scSwitch(false), div: () => scSwitch(true), crash: scCrash };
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
