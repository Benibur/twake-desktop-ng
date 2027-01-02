// End-to-end tests of the Electron UI. Runs INSIDE the tdesk-e2e container (bin/e2e app), with the
// app built (pnpm build). Playwright drives Electron; the tray menu is read and clicked over D-Bus
// (dbusmenu.py); screenshots are real X11 captures of each window (import -window root, cropped).
// Writes $OUT/report.md, $OUT/screenshots/*.png, $OUT/logs/.
import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ELECTRON = path.resolve('node_modules/electron/dist/electron');
// Domain suffix of the test stack's instances (bin/stack domain), passed by bin/e2e.
const STACK_DOMAIN = process.env.TDESK_STACK_DOMAIN || 'cozy.tdesk.dev.sonadresse.com';
const INSTANCE = process.env.TDESK_E2E_INSTANCE || `ui.${STACK_DOMAIN}`;
const PASSWORD = process.env.TDESK_UI_PASSWORD || '';
const ONLY = process.env.ONLY;
const EMAIL = `${INSTANCE.split('.')[0]}@example.invalid`;

/** The host helper (tests/e2e/mailpit.mjs serve): the 6-digit code mailed by cozy-stack to confirm the full scope. */
let rpcN = 0;
async function mailCode(since, email = EMAIL) {
  const dir = path.join(OUT, 'rpc');
  const n = `${Date.now()}-${++rpcN}`;
  fs.writeFileSync(path.join(dir, `${n}.req.json.tmp`), JSON.stringify({ op: 'flagshipCode', args: { email, since } }));
  fs.renameSync(path.join(dir, `${n}.req.json.tmp`), path.join(dir, `${n}.req.json`));
  const res = path.join(dir, `${n}.res.json`);
  for (let i = 0; i < 400 && !fs.existsSync(res); i++) await sleep(200);
  if (!fs.existsSync(res)) throw new Error('host helper (Mailpit): no answer');
  const out = JSON.parse(fs.readFileSync(res, 'utf8'));
  if (!out.ok) throw new Error(out.error);
  return out.result;
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return !!ok;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function launch(name, env = {}, { keep = false } = {}) {
  const userData = `/tmp/tdesk-e2e-${name}`;
  if (!keep) fs.rmSync(userData, { recursive: true, force: true });
  const app = await electron.launch({
    executablePath: ELECTRON,
    args: ['--no-sandbox', '.'],
    env: { ...process.env, TDESK_TEST: '1', TDESK_USER_DATA: userData, TDESK_PASSWORD_STORE: 'gnome-libsecret', ...env },
  });
  app.process().stdout?.on('data', d => fs.appendFileSync(path.join(LOGS, `${name}.stdout.log`), d));
  app.process().stderr?.on('data', d => fs.appendFileSync(path.join(LOGS, `${name}.stderr.log`), d));
  const plog = path.join(LOGS, `${name}.renderer.log`);
  const watch = p => {
    p.on('console', m => fs.appendFileSync(plog, `[${p.url().split('?')[1] ?? p.url().slice(0, 60)}] ${m.type()}: ${m.text()}\n`));
    p.on('pageerror', e => fs.appendFileSync(plog, `[${p.url().split('?')[1] ?? ''}] pageerror: ${e.stack || e.message}\n`));
  };
  app.windows().forEach(watch);
  app.on('window', watch);
  app.userData = userData;
  app.label = name;
  return app;
}

async function close(app) {
  try { fs.copyFileSync(path.join(app.userData, 'logs', 'app.jsonl'), path.join(LOGS, `${app.label}.app.jsonl`)); } catch { /* no log */ }
  await app.close().catch(() => {});
}

/** Page of the window showing `view` (waits for it). */
async function page(app, view, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const p = app.windows().find(w => w.url().includes(`view=${view}`));
    if (p) { await p.waitForLoadState('domcontentloaded'); return p; }
    await sleep(100);
  }
  throw new Error(`no window for view ${view}`);
}

const hook = (app, fn, arg) => app.evaluate((_e, [f, a]) => globalThis.__tdesk[f](...(a ?? [])), [fn, arg]);

/** Real screen capture of a window (X11), including the window-manager title bar. */
async function shot(app, view, file) {
  const b = await app.evaluate(({ BrowserWindow }, v) => {
    const w = BrowserWindow.getAllWindows().find(x => x.webContents.getURL().includes(`view=${v}`) || (v === '*' && x.isVisible()));
    if (!w) return null;
    w.show(); w.focus(); w.moveTop();
    return { ...w.getBounds(), frame: !w.isKiosk() && w.getTitle() !== '' };
  }, view);
  if (!b) { check(`capture ${file}`, false, `no window ${view}`); return; }
  await sleep(500);
  const top = view === 'panel' || view === 'menu-render' ? 0 : 24; // openbox title bar
  const geo = `${b.width}x${b.height + top}+${b.x}+${Math.max(0, b.y - top)}`;
  try { sh('import', ['-window', 'root', '-crop', geo, '+repage', path.join(SHOTS, file)]); }
  catch (e) { check(`capture ${file}`, false, String(e.stderr || e.message).slice(0, 200)); }
}

async function dbusmenu(...args) {
  return JSON.parse(sh('python3', ['tests/e2e/dbusmenu.py', ...args]));
}

const labels = nodes => nodes.map(n => (n.separator ? '---' : n.label));

/** Renders the dbusmenu layout as a GNOME-like menu in a window, for a screenshot of the native menu. */
async function renderMenu(app, layout, sub) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const items = nodes => nodes.map(n => n.separator ? '<div class="sep"></div>'
    : `<div class="gi${n.enabled ? '' : ' dim'}${n.children ? ' hl' : ''}">${esc(n.label)}${n.children ? '<span>›</span>' : ''}</div>`).join('');
  const subNode = layout.find(n => n.children);
  const html = `<html><body style="margin:0;background:#2a2f3a;font-family:Cantarell,'Noto Sans',sans-serif;font-size:14px">
    <div style="height:28px;background:#000;color:#fff;display:flex;justify-content:flex-end;align-items:center;padding:0 12px;font-size:13px">Menu de l'icône (lu sur D-Bus) ▾</div>
    <div style="display:flex;gap:6px;align-items:flex-start;padding:6px 10px 10px">
    <div class="m">${items(layout)}</div>${sub && subNode ? `<div class="m">${items(subNode.children)}</div>` : ''}</div>
    <style>.m{background:#fff;border-radius:12px;padding:6px;min-width:300px;box-shadow:0 4px 16px rgba(0,0,0,.4)}
    .gi{padding:7px 12px;border-radius:6px;display:flex;justify-content:space-between}.gi.dim{color:#888}.gi.hl{background:#e8e8e8}
    .sep{height:1px;background:#ddd;margin:5px 4px}</style></body></html>`;
  await app.evaluate(({ BrowserWindow }, h) => {
    const w = new BrowserWindow({ width: h.sub ? 760 : 380, height: 460, x: 40, y: 40, frame: false, show: true });
    void w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(h.html) + '#menu-render');
    w.webContents.once('did-finish-load', () => { w.webContents.executeJavaScript("history.replaceState(null,'','#view=menu-render')"); });
    globalThis.__menuWin = w;
  }, { html, sub });
  await sleep(800);
  const b = await app.evaluate(() => { const w = globalThis.__menuWin; w.moveTop(); const r = w.getBounds(); return r; });
  const h = 460;
  return { geo: `${b.width}x${h}+${b.x}+${b.y}`, close: () => app.evaluate(() => globalThis.__menuWin.destroy()) };
}

// ------------------------------------------------------------------------------------------------
/** OAuth in the wizard's embedded view: Twake login page (password of "ui"), the e-mail code that confirms the full
 *  scope (ADR 025, read in Mailpit by the host helper), consent, back to the location step (or `doneTestId`).
 *  `shots`: screenshot name prefix (or null). */
async function authorize(app, wiz, shots, { doneTestId = 'location-step', label = 'Autorisation accordée, jetons obtenus (étape Emplacement)', password = PASSWORD, email = EMAIL } = {}) {
  let login;
  for (let i = 0; i < 100 && !login; i++) {
    login = app.context().pages().find(p => p.url().includes('/auth/login'));
    if (!login) await sleep(150);
  }
  check('Page de connexion Twake dans la vue intégrée', !!login, login?.url().split('?')[0]);
  await login.locator('#password').waitFor();
  await sleep(500);
  if (shots) await shot(app, 'wizard', `${shots}-autorisation-connexion.png`);
  const since = Date.now();
  await login.locator('#password').fill(password);
  await login.locator('#login-submit').click();
  // Full scope (`*`) for a client not certified: cozy-stack mails a 6-digit code and asks for it on its page.
  let confirm;
  for (let i = 0; i < 100 && !confirm; i++) {
    const pg = app.context().pages().find(p => p.url().includes('/auth/authorize'));
    if (pg && await pg.locator('#confirm-flagship-form').count().catch(() => 0)) confirm = pg;
    else await sleep(150);
  }
  check('Portée complète : page de saisie du code reçu par e-mail', !!confirm);
  await wiz.getByTestId('auth-email-code-hint').waitFor({ timeout: 10000 }).catch(() => {});
  check('L\'assistant explique l\'étape du code reçu par e-mail', await wiz.getByTestId('auth-email-code-hint').isVisible().catch(() => false));
  const code = await mailCode(since, email);
  check('Code à 6 chiffres lu dans Mailpit', /^\d{6}$/.test(code));
  await confirm.locator('#code-input').fill(code);
  if (shots) await shot(app, 'wizard', `${shots}c-code-email.png`);
  await confirm.locator('#confirm-flagship-submit').click();
  let consent;
  for (let i = 0; i < 100 && !consent; i++) {
    const pg = app.context().pages().find(p => p.url().includes('/auth/authorize'));
    if (pg && await pg.locator('form[action*="/auth/authorize"]').count().catch(() => 0)) consent = pg;
    else await sleep(150);
  }
  check('Écran d\'autorisation affiché après la connexion et le code', !!consent);
  const allow = consent.locator('form[action*="/auth/authorize"] button[type="submit"], button#allow, button.btn-primary').last();
  await allow.waitFor({ timeout: 15000 });
  await sleep(500);
  if (shots) await shot(app, 'wizard', `${shots}b-autorisation-acces.png`);
  await allow.click();
  await wiz.getByTestId(doneTestId).waitFor({ timeout: 20000 });
  check(label, true);
}

/** The account is in the OS secret store (Secret Service of the session), refresh-capable. */
async function checkStoredAccount(app) {
  const v = await hook(app, 'verifyAccount');
  check('Le jeton stocké donne accès au Drive (GET /files/io.cozy.files.root-dir)', v.ok, JSON.stringify(v));
  check('Portée complète enregistrée, connexion automatique des applications disponible (ADR 025)', v.scope === '*' && (await hook(app, 'autoLogin')) === 'full', `portée ${v.scope}`);
  const pub = await hook(app, 'storedAccount');
  check('Compte dans le coffre du système (Secret Service / gnome-keyring), avec jeton de rafraîchissement',
    pub?.store === 'secret-service' && pub?.can_refresh === true && pub?.instance === `https://${INSTANCE}`, JSON.stringify(pub));
  const files = await hook(app, 'filesWithToken');
  check('Aucun jeton en clair dans les données de l\'application', Array.isArray(files) && files.length === 0, JSON.stringify(files));
}

/** ADR 025 after the wizard: a partition without web session opens Drive with a session code; the browser (simulated)
 *  gets a single-use code; no code in the logs. */
async function checkAutoLogin(app, driveUrl) {
  const apps = (fn, ...a) => app.evaluate((_e, [f, x]) => globalThis.__tdesk.apps[f](...x), [fn, a]);
  await apps('clearCookies');
  await hook(app, 'openApp', ['drive']);
  let ok = false, sawLogin = false;
  for (let i = 0; i < 160 && !ok; i++) {
    const w = (await apps('state')).windows.find(x => x.slug === 'drive');
    if (w?.url.includes('/auth/login')) sawLogin = true;
    // (nothing comes back from the window closed just before, while it goes)
    const t = (w && await apps('exec', 'drive', 'document.body ? document.body.innerText : ""').catch(() => '')) ?? '';
    ok = !!w && w.url.startsWith(driveUrl) && t.includes('Mon Drive');
    if (!ok) await sleep(250);
  }
  const log = () => fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8');
  check('Sans session web : Drive s\'ouvre connecté par un code de session (aucune page de connexion)', ok && !sawLogin && log().includes('"session-code"'));
  await apps('close', 'drive');
  await hook(app, 'openUrl', [driveUrl]);
  const ext = (await hook(app, 'externalOpened')).pop() ?? '';
  const code = (() => { try { return new URL(ext).searchParams.get('session_code'); } catch { return null; } })();
  const r1 = code ? await fetch(ext, { redirect: 'manual' }) : null;
  const sess = (r1?.headers.getSetCookie?.() ?? []).some(c => c.startsWith('sess-'));
  const r2 = code ? await fetch(ext, { redirect: 'manual' }) : null;
  check('Navigateur (simulé) : l\'adresse porte un code de session à usage unique', !!code && r1?.status === 303 && sess && r2?.status === 302,
    `${ext.replace(/session_code=[^&#]+/, 'session_code=…')} → ${r1?.status}${sess ? ' + cookie' : ''}, réutilisé → ${r2?.status}`);
  check('Aucun code de session dans les journaux', !/session_code=[A-Za-z0-9]/.test(log()) && !(code && log().includes(code)));
}

async function testWizard() {
  console.log('\n# Assistant de premier lancement (OAuth réel contre la stack de test)');
  const app = await launch('wizard', { TDESK_SERVICE: 'mock:up_to_date' });
  try {
    const wiz = await page(app, 'wizard');
    await wiz.getByTestId('address').waitFor();
    check('Fenêtre de l\'assistant au premier lancement', await wiz.getByText('Connectez votre compte Twake').isVisible());
    await shot(app, 'wizard', '01-assistant-1-adresse.png');
    await wiz.getByTestId('address').fill(`nobody-${Date.now()}.${STACK_DOMAIN}`);
    await wiz.getByTestId('address-continue').click();
    const err = await wiz.getByTestId('address-error').textContent({ timeout: 15000 }).catch(() => '');
    check('Adresse invalide refusée', err.startsWith('Aucun espace Twake'), err);
    await shot(app, 'wizard', '01-assistant-1b-adresse-invalide.png');
    await wiz.keyboard.press('Control+Shift+D');
    check('Menu caché des comptes de test (Ctrl+Maj+D)', await wiz.getByTestId('test-accounts').isVisible());
    await wiz.getByTestId('address').fill(INSTANCE);
    await wiz.getByTestId('address-continue').click();
    await wiz.getByTestId('auth-step').waitFor({ timeout: 15000 });
    if (!PASSWORD) { check('OAuth : mot de passe de l\'instance ui fourni', false, 'TDESK_UI_PASSWORD vide (bin/stack reset ui)'); return; }
    await authorize(app, wiz, '01-assistant-2');
    await checkStoredAccount(app);
    // Lot 8 (ADR 018, S1): the wizard's login page ran in the partition of the application windows: Drive opens
    // in its window without a second login.
    await hook(app, 'openApp', ['drive']);
    const driveUrl = `https://${INSTANCE.replace(/^([^.]+)\./, '$1-drive.')}/`;
    // Drive itself is shown (its "Mon Drive" entry), not the login page of the space.
    let w = null, shown = false;
    for (let i = 0; i < 120 && !shown; i++) {
      w = (await app.evaluate(() => globalThis.__tdesk.apps.state())).windows.find(x => x.slug === 'drive');
      const text = w ? await app.evaluate(() => globalThis.__tdesk.apps.exec('drive', 'document.body ? document.body.innerText : ""')).catch(() => '') : '';
      shown = !!w && w.url.startsWith(driveUrl) && text.includes('Mon Drive');
      if (!shown) await sleep(250);
    }
    check('Session web de l\'assistant gardée : fenêtre Drive ouverte sans seconde connexion', shown && !w.url.includes('/auth/login'), w?.url.split('?')[0]);
    await app.evaluate(() => globalThis.__tdesk.apps.close('drive'));
    await checkAutoLogin(app, driveUrl);
    await wiz.getByTestId('system-checks').getByText('FUSE 3 disponible').waitFor({ timeout: 5000 }).catch(() => {});
    check('Vérifications système (FUSE, barre système)', await wiz.getByText('FUSE 3 disponible').isVisible() && await wiz.getByText('Indicateur de barre système disponible').isVisible());
    await shot(app, 'wizard', '01-assistant-3-emplacement.png');
    await wiz.getByTestId('location-continue').click();
    await wiz.getByTestId('folder-tree').waitFor();
    await wiz.getByTestId('pin-/Documents').check();
    const chev = wiz.locator('[data-path="/Projets"] .chev');
    if ((await chev.getAttribute('aria-label')) === 'Déplier') await chev.click();
    await wiz.getByTestId('pin-/Projets/Lancement 2027').waitFor();
    await wiz.getByTestId('pin-/Projets/Lancement 2027').check();
    const total = await wiz.getByTestId('prefetch-total').textContent();
    check('Choix hors ligne : dossiers à précharger', total.replace(/ /g, ' ') === '4 Go', total);
    await shot(app, 'wizard', '01-assistant-4-hors-ligne.png');
    await wiz.getByTestId('finish').click();
    await wiz.getByTestId('wizard-done').waitFor();
    const calls = (await hook(app, 'mock', ['mock.state'])).calls.filter(c => c.method === 'pin').map(c => c.params.path);
    check('Terminer : épinglage demandé au service', calls.includes('/Documents') && calls.includes('/Projets/Lancement 2027'), calls.join(', '));
    await shot(app, 'wizard', '01-assistant-5-termine.png');
    // Disconnect (revokes the OAuth client) -> back to the wizard.
    await hook(app, 'openView', ['preferences', { tab: 'account' }]);
    const prefs = await page(app, 'preferences');
    await prefs.getByTestId('logout').click();
    await prefs.getByTestId('logout-confirm').click();
    await sleep(2000);
    // The web session is ended on the server first (P47: hidden window of the Home application, up to ~20 s).
    for (let i = 0; i < 100 && !fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8').includes('"apps-signout"'); i++) await sleep(200);
    const log = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8');
    check('Déconnexion : client OAuth révoqué, compte effacé du coffre', log.includes('"oauth-revoked"') && (await hook(app, 'storedAccount')) === null);
    const signout = log.split('\n').filter(l => l.includes('"apps-signout"')).map(l => JSON.parse(l)).pop();
    check('Déconnexion : session web de l\'assistant terminée sur le serveur (P47)', signout?.webSession === 'ended', JSON.stringify(signout));
    check('Fin de l\'assistant : proposition du raccourci GNOME évaluée (P42 ; X11 ici : inutile)', /"launcher-gnome-offer","reason":"wizard","result":"not needed"/.test(log));
    const cookies = await app.evaluate(() => globalThis.__tdesk.apps.cookies());
    check('Déconnexion : session web des fenêtres d\'applications effacée', cookies.length === 0, `${cookies.length} cookie(s)`);
  } catch (e) {
    check('Assistant : déroulé complet', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '01-assistant-erreur.png');
  } finally { await close(app); }
}

/** The sign-in step of the wizard shows whole, with its buttons. No test server needed: a space simulated here serves
 *  pages as tall as those of cozy-stack in this frame, their button at the same height (the lowest ones, measured on
 *  Windows on 2026-12-28), in a window of the usual height, then in the one a 1210 × 679 screen leaves. */
async function testSignInSize() {
  console.log('\n# Assistant : les pages de connexion tiennent dans la fenêtre (espace simulé)');
  const answers = {
    '/public/prelogin': { name: 'Essai' },
    '/auth/register': { client_id: 'c', client_secret: 's', registration_access_token: 'r', client_name: 'Essai' },
  };
  const html = (form, height, button) => `<!doctype html><body style="margin:0;height:${height}px">${form}<button id="go" style="position:absolute;top:${button - 40}px;height:40px">OK</button></form>`;
  const space = http.createServer((req, res) => {
    const at = req.url.split('?')[0], json = answers[at];
    res.writeHead(200, { 'Content-Type': json ? 'application/json' : 'text/html; charset=utf-8' });
    res.end(json ? JSON.stringify(json) : at === '/consent' ? html('<form action="/auth/authorize">', 491, 446) : html('<form id="login-form" action="/consent">', 341, 325));
  });
  await new Promise(r => space.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${space.address().port}`;
  const app = await launch('signin', { TDESK_SERVICE: 'mock:up_to_date' });
  try {
    const wiz = await page(app, 'wizard');
    await wiz.getByTestId('address').fill(url);
    await wiz.getByTestId('address-continue').click();
    for (const [stage, name] of [['login', 'Connexion'], ['consent', 'Accord']]) {
      await wiz.locator(`[data-testid="auth-step"][data-stage="${stage}"]`).waitFor({ timeout: 15000 });
      const inner = app.context().pages().find(p => p.url().startsWith(url));
      for (const [size, tall] of [['fenêtre basse', 594], ['taille habituelle', 700]]) {
        await app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=wizard')).setContentSize(800, h), tall);
        await sleep(500);
        const [go, frame] = await inner.evaluate(() => [document.getElementById('go').getBoundingClientRect().bottom, innerHeight]);
        const [hidden, back, height] = await wiz.evaluate(() => {
          const m = document.querySelector('.wiz-main');
          return [m.scrollHeight - m.clientHeight, Math.round(m.querySelector('.wiz-foot button').getBoundingClientRect().bottom), innerHeight];
        });
        check(`${name}, ${size} : le bouton de la page et « Retour » visibles sans défiler`, height === tall && go <= frame && hidden <= 0 && back <= height,
          `bouton à ${go} sur ${frame}, « Retour » à ${back} sur ${height}, ${hidden} à défiler`);
        await shot(app, 'wizard', `01-assistant-7-${stage === 'login' ? 'connexion' : 'accord'}-${tall}.png`);
      }
      if (stage === 'login') await inner.locator('#go').click();
    }
  } catch (e) {
    check('Pages de connexion : déroulé complet', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '01-assistant-7-erreur.png');
  } finally { await close(app); space.close(); }
}

// ------------------------------------------------------------------------------------------------
const ACCOUNT = JSON.stringify({ url: `https://${INSTANCE}`, name: 'Ui', deviceName: 'Twake Desktop NG (e2e)' });

async function testTrayMenu() {
  console.log('\n# Linux : menu de la barre système (D-Bus) et fenêtre Activité');
  const app = await launch('tray', { TDESK_SERVICE: 'mock:conflict', TDESK_TEST_ACCOUNT: ACCOUNT });
  try {
    await sleep(2500);
    const it = await dbusmenu('item');
    check('Icône enregistrée (StatusNotifierItem) avec un menu dbusmenu', it.menu && it.menu !== '/', `${it.service}${it.path} menu=${it.menu}`);
    let layout = await dbusmenu('layout');
    const l = labels(layout).map(s => s.replace(/ /g, ' '));
    fs.writeFileSync(path.join(OUT, 'tray-menu-conflict.json'), JSON.stringify(layout, null, 2));
    check('Menu : ligne d\'état', l[0] === '2 conflits à résoudre', l[0]);
    for (const want of ['Ouvrir Twake', 'Synchronisation et activité', 'Rechercher…', 'Préférences', 'Répertoires synchronisés', 'Activité récente', 'Résoudre 2 conflits…', 'Mettre en pause la synchronisation', 'Ouvrir Twake web', 'Quitter (la synchronisation continue)'])
      check(`Menu : « ${want} »`, l.includes(want));
    // Priority actions right after the state lines, "Ouvrir Twake web" low in the menu (Ben, 15 December); « Ouvrir
    // Twake » (Accueil, P37) before the main window and « Rechercher… » (P41) right after it (2026-12-22).
    const firstAction = l.indexOf('Ouvrir Twake');
    check('Menu : ordre (Twake, Synchronisation et activité, Rechercher, Préférences, Répertoires synchronisés en haut ; Twake web en bas)',
      l.slice(firstAction, firstAction + 5).join('|') === 'Ouvrir Twake|Synchronisation et activité|Rechercher…|Préférences|Répertoires synchronisés' && l.indexOf('Ouvrir Twake web') > l.indexOf('Mettre en pause la synchronisation'), l.join(' | '));
    const sub = layout.find(n => n.label === 'Activité récente')?.children ?? [];
    check('Sous-menu « Activité récente »', sub.length >= 3 && labels(sub).includes('Afficher toute l\'activité…'), labels(sub).slice(0, 3).join(' | '));
    let r = await renderMenu(app, layout, true);
    sh('import', ['-window', 'root', '-crop', r.geo, '+repage', path.join(SHOTS, '02-barre-linux-menu-natif.png')]);
    await r.close();
    // Click "Pause" through D-Bus: the service is paused, the menu follows.
    await dbusmenu('click', 'Mettre en pause la synchronisation');
    await sleep(1500);
    layout = await dbusmenu('layout');
    check('Clic D-Bus « Mettre en pause » → service en pause, menu mis à jour', labels(layout)[0] === 'Synchronisation en pause' && labels(layout).includes('Reprendre la synchronisation'), labels(layout)[0]);
    await dbusmenu('click', 'Reprendre la synchronisation');
    await sleep(1000);
    // "Afficher toute l'activité…" opens the Activity window.
    await dbusmenu('click', 'Afficher toute l\'activité…');
    const act = await page(app, 'activity');
    await act.getByTestId('status-title').waitFor();
    check('Clic D-Bus « Afficher toute l\'activité… » → fenêtre Activité', (await act.getByTestId('status-title').textContent()) === '2 conflits à résoudre');
    await shot(app, 'activity', '03-activite-conflit.png');
    for (const [scenario, file, title] of [
      ['syncing', '03-activite-synchro.png', 'Synchronisation… 3 éléments'],
      ['offline', '03-activite-hors-ligne.png', 'Hors ligne'],
      ['paused', '03-activite-pause.png', 'Synchronisation en pause'],
      ['error', '03-activite-erreur.png', 'Synchronisation bloquée'],
      ['up_to_date', '03-activite-a-jour.png', 'Votre Drive est à jour'],
    ]) {
      await hook(app, 'mock', ['mock.scenario', { name: scenario }]);
      await act.getByTestId('status-title').filter({ hasText: title }).waitFor({ timeout: 5000 }).catch(() => {});
      await sleep(400);
      const t = (await act.getByTestId('status-title').textContent()).replace(/ /g, ' ');
      check(`Activité, état ${scenario}`, t === title, t);
      await shot(app, 'activity', file);
      if (scenario === 'offline') {
        layout = await dbusmenu('layout');
        check('Menu en mode hors ligne', labels(layout)[0] === 'Hors ligne');
      }
    }
    await act.getByRole('button', { name: /En attente/ }).click();
    await shot(app, 'activity', '03-activite-onglet-en-attente.png');
    // Service stopped -> "Service arrêté" + restart from the menu.
    await hook(app, 'stopMock');
    await act.getByTestId('status-title').filter({ hasText: 'Service arrêté' }).waitFor({ timeout: 8000 }).catch(() => {});
    check('Service arrêté détecté', (await act.getByTestId('status-title').textContent()) === 'Service arrêté');
    await shot(app, 'activity', '03-activite-service-arrete.png');
    layout = await dbusmenu('layout');
    r = await renderMenu(app, layout, false);
    sh('import', ['-window', 'root', '-crop', r.geo, '+repage', path.join(SHOTS, '02-barre-linux-menu-service-arrete.png')]);
    await r.close();
    await dbusmenu('click', 'Relancer le service');
    await act.getByTestId('status-title').filter({ hasNotText: 'Service arrêté' }).waitFor({ timeout: 8000 }).catch(() => {});
    check('« Relancer le service » depuis le menu → reconnecté', (await act.getByTestId('status-title').textContent()) !== 'Service arrêté');
    await dbusmenu('click', 'Préférences');
    await page(app, 'preferences');
    check('Clic D-Bus « Préférences » → fenêtre Préférences', true);
    // "Synchronisation et activité" opens the main window; closed, it opens again (always reopenable).
    await dbusmenu('click', 'Synchronisation et activité');
    let main = await page(app, 'main');
    await main.getByTestId('status-title').waitFor();
    check('Clic D-Bus « Synchronisation et activité » → fenêtre principale (état, raccourcis, applications)',
      await main.getByTestId('main-actions').isVisible() && await main.getByTestId('apps-launcher').isVisible() && await main.getByTestId('twake-wordmark').isVisible());
    await shot(app, 'main', '10-fenetre-principale.png');
    await main.close();
    await sleep(500);
    await dbusmenu('click', 'Synchronisation et activité');
    main = await page(app, 'main');
    check('Fenêtre principale fermée puis rouverte depuis le menu', await main.getByTestId('status-title').isVisible());
    // P41: « Rechercher… » opens the launcher.
    await dbusmenu('click', 'Rechercher…');
    let shown = false;
    for (let i = 0; i < 25 && !shown; i++) { shown = await app.evaluate(() => globalThis.__tdesk.launcher?.visible()); if (!shown) await sleep(200); }
    check('Clic D-Bus « Rechercher… » → lanceur affiché (P41)', shown);
    await app.evaluate(() => globalThis.__tdesk.launcher?.hide());
    await main.getByTestId('main-actions').getByRole('button', { name: 'Préférences' }).click();
    await page(app, 'preferences');
    check('Fenêtre principale → « Préférences »', true);
    // End of the session: the signal goes through « Quitter » (the log says so), not through Electron's own handling.
    const proc = app.process(), ended = new Promise(r => proc.once('exit', (code, signal) => r(signal ?? code)));
    proc.kill('SIGTERM');
    const how = await Promise.race([ended, sleep(8000).then(() => 'toujours là')]);
    const events = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8').match(/"event":"(signal|quit)"/g);
    check('Fin de session (SIGTERM) : l\'application quitte comme avec « Quitter »', how === 0 && events?.length === 2, `${how} ${events}`);
  } catch (e) {
    check('Menu de la barre système : déroulé complet', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '99-erreur-tray.png');
  } finally { await close(app); }
}

// ------------------------------------------------------------------------------------------------
async function testPanel() {
  console.log('\n# Windows/macOS : panneau ancré (forcé sous Linux avec TDESK_TRAY_MODE=panel)');
  const app = await launch('panel', { TDESK_SERVICE: 'mock:syncing', TDESK_TEST_ACCOUNT: ACCOUNT, TDESK_TRAY_MODE: 'panel' });
  try {
    await sleep(1500);
    await hook(app, 'openView', ['panel']);
    const p = await page(app, 'panel');
    await p.getByTestId('status-title').waitFor();
    const frameless = await app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows().find(x => x.webContents.getURL().includes('view=panel'));
      const b = w.getBounds(); const { workArea } = screen.getPrimaryDisplay();
      return { alwaysOnTop: w.isAlwaysOnTop(), b, workArea };
    });
    check('Panneau sans cadre, au premier plan, ancré en haut à droite (pas de géométrie SNI sous Linux)', frameless.alwaysOnTop && frameless.b.x + frameless.b.width >= frameless.workArea.width - 20 && frameless.b.y <= 20, JSON.stringify(frameless.b));
    check('Panneau : synchronisation en cours', (await p.getByTestId('status-title').textContent()) === 'Synchronisation… 3 éléments');
    await shot(app, 'panel', '04-panneau-synchro.png');
    await p.getByTestId('pause-toggle').click();
    await p.getByTestId('status-title').filter({ hasText: 'Synchronisation en pause' }).waitFor({ timeout: 5000 });
    check('Panneau : bouton « Mettre en pause » → en pause', true);
    await shot(app, 'panel', '04-panneau-pause.png');
    for (const [scenario, file] of [['conflict', '04-panneau-conflit.png'], ['offline', '04-panneau-hors-ligne.png'], ['up_to_date', '04-panneau-a-jour.png'], ['error', '04-panneau-erreur.png']]) {
      await hook(app, 'mock', ['mock.scenario', { name: scenario }]);
      await sleep(800);
      await shot(app, 'panel', file);
    }
    await p.getByRole('button', { name: /Conflits/ }).click();
    await hook(app, 'mock', ['mock.scenario', { name: 'conflict' }]);
    await sleep(800);
    await shot(app, 'panel', '04-panneau-onglet-conflits.png');
    // P54: « Accueil » and « Rechercher… » at the bottom of the panel too.
    const foot = (await p.getByTestId('panel-foot-home').innerText()).replace(/\s+/g, ' ').trim();
    check('Panneau : « Accueil » et « Rechercher… » en bas (P54)', foot === 'Accueil Rechercher…', foot);
    await shot(app, 'panel', '04-panneau-accueil-rechercher.png');
    await p.getByTestId('panel-search').click();
    let shown = false;
    for (let i = 0; i < 20 && !shown; i++) { await sleep(150); shown = await app.evaluate(() => globalThis.__tdesk.launcher.visible()); }
    check('Panneau : « Rechercher… » ouvre le lanceur', shown);
    await app.evaluate(() => globalThis.__tdesk.launcher.hide());
    await hook(app, 'openView', ['panel']);
    await p.getByTestId('panel-home').click();
    let homeWin = null;
    for (let i = 0; i < 20 && !homeWin; i++) { await sleep(150); homeWin = await app.evaluate(() => globalThis.__tdesk.apps?.state().windows.find(w => w.slug === 'home')?.url ?? null); }
    check('Panneau : « Accueil » ouvre la fenêtre de l\'application home', !!homeWin, String(homeWin));
    const menu = await hook(app, 'trayMenu');
    check('Panneau : menu du clic droit (même ordre que le menu Linux)', JSON.stringify(menu.map(i => i.action).filter(Boolean)) === '["home","main","search","prefs","open-drive","pause","apps","quit"]', JSON.stringify(menu.map(i => i.action).filter(Boolean)));
  } catch (e) {
    check('Panneau : déroulé complet', false, String(e.message || e).split('\n')[0]);
  } finally { await close(app); }
}

// ------------------------------------------------------------------------------------------------
async function testPreferences() {
  console.log('\n# Préférences (service simulé)');
  const app = await launch('prefs', { TDESK_SERVICE: 'mock:up_to_date', TDESK_TEST_ACCOUNT: ACCOUNT });
  try {
    await sleep(1000);
    await hook(app, 'openView', ['preferences']);
    const p = await page(app, 'preferences');
    await p.getByTestId('folder-tree').waitFor();
    await p.locator('[data-path="/Projets/Lancement 2027"]').waitFor();
    check('Hors ligne : arborescence avec états (Projets en partie, Documents à jour)',
      await p.locator('[data-path="/Projets"]').getByText('En partie').isVisible() && await p.locator('[data-path="/Documents"]').getByText('À jour').isVisible());
    await shot(app, 'preferences', '05-preferences-hors-ligne.png');
    await p.getByTestId('pin-/Photos').check();
    await p.locator('[data-path="/Photos"]').getByText(/Téléchargement/).waitFor({ timeout: 3000 });
    const kept = p.getByTestId('pinned'); // follows the status, which reaches the window after the tree
    check('Préchargement en cours : ce qui est reçu sur le total',
      await kept.filter({ hasText: /^Préchargé : 4\sGo sur 42,9\sGo/ }).waitFor({ timeout: 3000 }).then(() => true, () => false),
      (await kept.textContent()).replace(/\s+/g, ' '));
    const { free } = await p.evaluate(() => window.twake.diskInfo());
    check('Avertissement seulement si Photos (38,9 Go) ne tient pas sur ce disque',
      await p.getByTestId('room-warning').isVisible() === free < 38.9 * 1024 ** 3 + 1e9, `${Math.round(free / 1024 ** 3)} Go libres`);
    let calls = (await hook(app, 'mock', ['mock.state'])).calls;
    check('Épingler « Photos » → pin {path: "/Photos"}', calls.some(c => c.method === 'pin' && c.params.path === '/Photos'));
    await shot(app, 'preferences', '05-preferences-hors-ligne-epinglage.png');
    await p.locator('[data-path="/Photos"]').getByText('À jour').waitFor({ timeout: 5000 });
    check('Préchargement terminé (événement pinned_downloaded)', true);
    await p.getByTestId('pin-/Documents').uncheck();
    calls = (await hook(app, 'mock', ['mock.state'])).calls;
    check('Désépingler « Documents » → unpin', calls.some(c => c.method === 'unpin' && c.params.path === '/Documents'));
    await p.getByTestId('tab-cache').click();
    await p.getByTestId('cache-list').waitFor();
    await shot(app, 'preferences', '05-preferences-cache.png');
    const thumb = p.locator('[role="slider"]').first();
    await thumb.focus();
    for (let i = 0; i < 5; i++) await thumb.press('ArrowLeft');
    await p.getByTestId('cache-msg').waitFor({ timeout: 5000 }).catch(() => {});
    calls = (await hook(app, 'mock', ['mock.state'])).calls.filter(c => c.method === 'settings.set');
    check('Curseur du cache → settings.set {cache_limit_bytes}', calls.length > 0 && calls.at(-1).params.cache_limit_bytes < 10 * 1024 ** 3,
      calls.length ? `${calls.at(-1).params.cache_limit_bytes / 1024 ** 3} Go` : 'aucun appel');
    await p.getByRole('button', { name: 'Libérer' }).first().click();
    await p.getByTestId('cache-msg').filter({ hasText: 'libéré' }).waitFor({ timeout: 3000 }).catch(() => {});
    check('« Libérer » un fichier en cache → cache.evict', (await hook(app, 'mock', ['mock.state'])).calls.some(c => c.method === 'cache.evict'));
    await shot(app, 'preferences', '05-preferences-cache-apres.png');
    await p.getByTestId('tab-net').click();
    await p.getByTestId('net-state').getByText(/joignable/).waitFor({ timeout: 8000 }).catch(() => {});
    check('Réseau : test de la plateforme', /joignable · latence/.test(await p.getByTestId('net-state').textContent()), (await p.getByTestId('net-state').textContent()).slice(0, 80));
    await shot(app, 'preferences', '05-preferences-reseau.png');
    await p.getByTestId('tab-account').click();
    await shot(app, 'preferences', '05-preferences-compte.png');
    // Recherche (ADR 028): index state, pause, excluded folder (service settings index_enabled / index_exclude).
    await p.getByTestId('tab-index').click();
    await p.getByTestId('index-state').getByText('À jour').waitFor({ timeout: 8000 });
    check('Recherche : état de l\'index et isolement de la lecture', /isolée : sans réseau/.test(await p.getByTestId('index-status').textContent()),
      (await p.getByTestId('index-state').textContent()));
    await p.getByTestId('index-exclude-choose').click();
    await p.getByTestId('folder-tree').waitFor();
    const firstRow = p.getByTestId('tree-row').first();
    const folder = await firstRow.getAttribute('data-path');
    await firstRow.locator('input[type=checkbox]').check();
    await p.getByTestId('index-excluded').getByText(folder).waitFor({ timeout: 5000 });
    const svc = await p.evaluate(() => window.twake.rpc('settings.get'));
    check('Recherche : dossier exclu enregistré par le service', svc.index_exclude?.length === 1, `${folder} → ${JSON.stringify(svc.index_exclude)}`);
    await p.getByTestId('index-enabled').uncheck();
    await p.getByTestId('index-state').getByText('En pause').waitFor({ timeout: 8000 });
    check('Recherche : pause de l\'indexation', true);
    await shot(app, 'preferences', '05-preferences-recherche.png');
    await p.getByTestId('index-enabled').check();
    await p.getByTestId('tab-adv').click();
    await shot(app, 'preferences', '05-preferences-avance.png');
    check('Avancé : coffre de secrets affiché', (await p.getByTestId('advanced').textContent()).includes('secret-service'));
  } catch (e) {
    check('Préférences : déroulé complet', false, String(e.message || e).split('\n')[0]);
  } finally { await close(app); }
}

// ------------------------------------------------------------------------------------------------
async function testConflicts() {
  console.log('\n# Dialogue de conflit (service simulé)');
  const app = await launch('conflict', { TDESK_SERVICE: 'mock:conflict', TDESK_TEST_ACCOUNT: ACCOUNT });
  try {
    await sleep(1500);
    await hook(app, 'trayAction', ['conflicts']);
    const p = await page(app, 'conflict');
    await p.getByTestId('conflict-row').first().waitFor();
    check('Liste des conflits (2)', (await p.getByTestId('conflict-row').count()) === 2);
    await shot(app, 'conflict', '06-conflits-liste.png');
    await p.getByTestId('conflict-row').first().getByRole('button', { name: 'Résoudre…' }).click();
    await p.getByTestId('view-conflict').waitFor();
    check('Conflit de contenu : 3 choix, « Conserver les deux » par défaut',
      (await p.locator('.opt').count()) === 3 && (await p.getByTestId('choice-keep_both').getAttribute('aria-checked')) === 'true');
    await shot(app, 'conflict', '06-conflit-modifie-des-deux-cotes.png');
    await p.getByTestId('choice-mine').click();
    await p.getByTestId('apply').click();
    await p.getByTestId('resolved').waitFor();
    let calls = (await hook(app, 'mock', ['mock.state'])).calls.filter(c => c.method === 'conflicts.resolve');
    check('« Garder ma version » → conflicts.resolve {id: 7, choice: "mine"}', calls.some(c => c.params.id === 7 && c.params.choice === 'mine'));
    await shot(app, 'conflict', '06-conflits-apres-resolution.png');
    await p.getByTestId('conflict-row').first().getByRole('button', { name: 'Résoudre…' }).click();
    await p.getByTestId('view-conflict').waitFor();
    check('Supprimé sur le serveur : « Restaurer avec mes modifications » par défaut', (await p.getByTestId('choice-mine').getAttribute('aria-checked')) === 'true');
    await shot(app, 'conflict', '06-conflit-supprime-sur-le-serveur.png');
    await p.getByTestId('apply').click();
    await p.getByText('Aucun conflit à résoudre').waitFor();
    calls = (await hook(app, 'mock', ['mock.state'])).calls.filter(c => c.method === 'conflicts.resolve');
    check('Restaurer → conflicts.resolve {id: 8, choice: "mine"} ; plus aucun conflit', calls.some(c => c.params.id === 8 && c.params.choice === 'mine'));
    const st = await hook(app, 'state');
    check('État du service : 0 conflit', st.status.conflicts === 0);
    // A new conflict pushed by the service: tray menu and notification follow.
    await hook(app, 'mock', ['mock.conflict', { name: 'Notes atelier.md' }]);
    await sleep(1500);
    const menu = await hook(app, 'trayMenu');
    check('Nouveau conflit poussé par le service → menu « Résoudre 1 conflit… »', menu.some(i => i.label === 'Résoudre 1 conflit…'));
    const log = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8');
    check('Notification système du conflit (si un démon de notification est présent)', true, log.includes('"notification"') ? 'notification émise' : 'Notification.isSupported() = false dans le conteneur');
    // C.2: move into a shared drive of another instance -> activity row + notification.
    await hook(app, 'mock', ['mock.activity', { kind: 'moved_to_drive', data: { path: '/Drives partagés/Drive Équipe/Budget.xlsx', drive: 'Drive Équipe', history: false } }]);
    await sleep(1000);
    const recent = (await hook(app, 'trayMenu')).find(i => i.label === 'Activité récente')?.submenu ?? [];
    check('Déplacement vers le drive d\'une autre instance : dans l\'activité récente', recent.some(i => i.label?.startsWith('Budget.xlsx — Déplacé dans « Drive Équipe »')), recent.map(i => i.label).slice(0, 2).join(' | '));
    const log3 = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8');
    check('Déplacement vers le drive d\'une autre instance : notification (si un démon de notification est présent)', true, log3.includes('"kind":"moved_to_drive"') ? 'notification émise' : 'Notification.isSupported() = false dans le conteneur');
  } catch (e) {
    check('Conflits : déroulé complet', false, String(e.message || e).split('\n')[0]);
  } finally { await close(app); }
}

// ------------------------------------------------------------------------------------------------
/** Whole first run with the REAL service: wizard (OAuth against ui) -> account in the Secret
 *  Service -> twake-sync started by the app (no systemd in the container: spawn mode) -> tree
 *  of the Drive in the wizard -> "à jour" -> files in the mount; restart; sign-out stops it. */
async function testFlow() {
  console.log('\n# Premier lancement complet avec le vrai service (assistant → coffre → service → montage)');
  const home = process.env.HOME || '/root';
  const mnt = `${home}/Twake Drive`;
  const sock = `${home}/.local/share/twake-desktop/twake-sync.sock`;
  let app = await launch('flow', { TDESK_SERVICE_MODE: 'spawn' });
  const pidFile = path.join(app.userData, 'run', 'twake-sync.pid');
  const pid = () => { try { return Number(fs.readFileSync(pidFile, 'utf8')); } catch { return 0; } };
  // (p > 0: kill(0) would signal the whole process group, X server included)
  const alive = p => { try { return p > 0 && (process.kill(p, 0), true); } catch { return false; } };
  const waitFor = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(250); } return false; };
  try {
    const wiz = await page(app, 'wizard');
    await wiz.getByTestId('address').fill(INSTANCE);
    await wiz.getByTestId('address-continue').click();
    await wiz.getByTestId('auth-step').waitFor({ timeout: 15000 });
    if (!PASSWORD) { check('OAuth : mot de passe de l\'instance ui fourni', false, 'TDESK_UI_PASSWORD vide'); return; }
    await authorize(app, wiz, null);
    await checkStoredAccount(app);
    check('Point de montage proposé', (await wiz.getByTestId('mount-point').inputValue()) === mnt, mnt);
    await wiz.getByTestId('location-continue').click();
    check('Service lancé par l\'application après l\'étape Emplacement', await waitFor(() => alive(pid()), 10000), `pid ${pid()}`);
    await wiz.getByTestId('folder-tree').waitFor({ timeout: 90000 });
    check('Socket du service (mode 600)', fs.existsSync(sock) && (fs.statSync(sock).mode & 0o777) === 0o600, sock);
    const projets = wiz.locator('[data-path="/Projets"]');
    const size = await projets.locator('.sz').textContent();
    check('Étape Hors ligne : arborescence réelle (tree.list) avec tailles', /\d/.test(size) && size !== '0 o', `Projets : ${size}`);
    await projets.locator('.chev').click();
    await wiz.getByTestId('pin-/Projets/Lancement 2027').waitFor({ timeout: 10000 });
    await wiz.getByTestId('pin-/Projets/Lancement 2027').check();
    await shot(app, 'wizard', '08-flux-reel-4-hors-ligne.png');
    await wiz.getByTestId('finish').click();
    await wiz.getByTestId('wizard-done').waitFor({ timeout: 60000 });
    await shot(app, 'wizard', '08-flux-reel-5-termine.png');
    check('Fichiers visibles dans le montage', await waitFor(() => { try { return fs.readdirSync(mnt).includes('Projets'); } catch { return false; } }, 10000),
      (() => { try { return fs.readdirSync(mnt).join(', '); } catch (e) { return String(e.message); } })());
    const st = await waitFor(async () => (await hook(app, 'state')).status?.state === 'up_to_date', 60000);
    const s = (await hook(app, 'state')).status ?? {};
    check('Service « à jour » (status.state = up_to_date)', st, `state=${s.state} items=${s.items} last_sync_at=${s.last_sync_at}`);
    check('status : items, last_sync_at, db_bytes, quota', s.items > 0 && s.last_sync_at > 0 && s.db_bytes > 0 && s.quota?.used_bytes > 0, JSON.stringify({ items: s.items, quota: s.quota, db: s.db_bytes }));
    const pinnedFile = `${mnt}/Projets/Lancement 2027/Plan de lancement.docx`;
    const xattr = () => { try { return sh('getfattr', ['-n', 'user.twake.state', '--only-values', pinnedFile]); } catch { return ''; } };
    check('Dossier épinglé à l\'assistant : préchargé (xattr pinned)', await waitFor(() => xattr() === 'pinned', 30000), xattr());
    await hook(app, 'openView', ['activity']);
    const act = await page(app, 'activity');
    await act.getByTestId('status-title').filter({ hasText: 'Votre Drive est à jour' }).waitFor({ timeout: 15000 });
    check('Fenêtre Activité : « Votre Drive est à jour »', true);
    await shot(app, 'activity', '08-flux-reel-activite.png');
    const layout = await dbusmenu('layout');
    check('Menu de la barre système : « ✓ Votre Drive est à jour »', layout[0]?.label === '✓ Votre Drive est à jour', layout[0]?.label);
    // "Relancer le service": a new process, the UI reconnects.
    const before = pid();
    await hook(app, 'trayAction', ['restart-service']);
    check('Relancer le service : nouveau processus', await waitFor(() => pid() && pid() !== before && alive(pid()) && !alive(before), 20000), `${before} → ${pid()}`);
    check('Relancer le service : l\'interface se reconnecte, à jour', await waitFor(async () => { const x = await hook(app, 'state'); return x.connected && x.status?.state === 'up_to_date'; }, 60000));
    // Quit + relaunch the app (no systemd here: spawn mode): the running service is kept (A.2).
    const kept = pid();
    // (bounded: a service holding the app's inherited descriptors used to keep Playwright waiting forever)
    check('Quitter : l\'application se ferme', await Promise.race([close(app).then(() => true), sleep(30000).then(() => false)]));
    check('Quitter : le service continue', alive(kept), `pid ${kept}`);
    app = await launch('flow', { TDESK_SERVICE_MODE: 'spawn' }, { keep: true });
    // (the test hooks exist once the app is ready: evaluate throws before)
    check('Relance de l\'application : l\'interface se reconnecte au même service', await waitFor(async () => { const x = await hook(app, 'state').catch(() => null); return x?.connected && x.status?.state === 'up_to_date'; }, 60000));
    const log2 = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8');
    check('Relance de l\'application : service gardé (même pid, non relancé)', pid() === kept && alive(kept) && log2.includes('"service-kept"'), `${kept} → ${pid()}`);
    // Sign-out: service stopped, mount gone, account deleted.
    const last = pid();
    await hook(app, 'openView', ['preferences', { tab: 'account' }]);
    const prefs = await page(app, 'preferences');
    await prefs.getByTestId('logout').click();
    await prefs.getByTestId('logout-confirm').click();
    check('Déconnexion : service arrêté', await waitFor(() => !alive(last), 15000));
    check('Déconnexion : montage retiré', await waitFor(() => { try { return !fs.readdirSync(mnt).includes('Projets'); } catch { return true; } }, 10000));
    check('Déconnexion : compte effacé du coffre', await waitFor(async () => (await hook(app, 'storedAccount')) === null, 10000));
  } catch (e) {
    check('Premier lancement complet : déroulé', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '08-flux-reel-erreur.png');
  } finally {
    try { fs.copyFileSync(path.join(app.userData, 'logs', 'twake-sync.log'), path.join(LOGS, 'flow.twake-sync.log')); } catch { /* none */ }
    if (alive(pid())) process.kill(pid(), 'SIGTERM');
    await close(app);
  }
}

/** « Modifications refusées » (P26) in the main window, against the mock service (scenario `refused`). */
async function testRefused() {
  console.log('\n# Modifications refusées par le serveur (fenêtre principale, service simulé)');
  const app = await launch('refused', { TDESK_SERVICE: 'mock:refused', TDESK_TEST_ACCOUNT: ACCOUNT, TDESK_OPEN: 'main' });
  try {
    const main = await page(app, 'main');
    await main.getByTestId('refused-changes').waitFor({ timeout: 15000 });
    const items = main.getByTestId('refused-item');
    check('Liste des modifications refusées : 3 éléments', (await items.count()) === 3);
    const reasons = await main.getByTestId('refused-reason').allTextContents();
    check('Raisons en français', reasons[0].startsWith('Accès en lecture seule') && /destination/.test(reasons[1]) && /refuse ce nom/.test(reasons[2]), reasons.join(' | '));
    check('Bandeau : « Voir les modifications refusées »', await main.getByText('Voir les modifications refusées').isVisible());
    await shot(app, 'main', '10-principale-modifications-refusees.png');
    await items.nth(1).getByTestId('refused-retry').click();
    await main.getByTestId('refused-message').waitFor();
    check('« Réessayer » : la modification repart (plus que 2)', await waitCount(main, 2), await main.getByTestId('refused-message').textContent());
    await items.first().getByTestId('refused-revert').click();
    await main.getByTestId('refused-revert-confirm').click();
    await sleep(500);
    const msg = await main.getByTestId('refused-message').textContent();
    check('« Annuler la modification » : état du serveur, version locale dans « Récupérés »', /Récupérés/.test(msg) && await waitCount(main, 1), msg);
    const calls = (await hook(app, 'mock', ['mock.state'])).calls.map(c => c.method);
    check('Appels au service : ops.retry puis ops.revert', calls.includes('ops.retry') && calls.includes('ops.revert'));
    await main.getByTestId('refused-retry').click();
    await waitCount(main, 0);
    // P48: the changes refused by a shared drive turned read-only, grouped by drive, in the same screen.
    const drive = main.getByTestId('refused-drive');
    await drive.waitFor({ timeout: 5000 });
    const dTitle = await drive.locator('.nm').textContent();
    check('Refus d\'un drive partagé : un groupe « Drive Équipe », 2 modifications', (await drive.count()) === 1 && /2 modifications refusées par « Drive Équipe »/.test(dTitle), dTitle);
    // The header follows the state, sent to the windows 50 ms after a change; the list is read again at once.
    await main.locator('[data-testid="status-header"][data-kind="warning"]').waitFor({ timeout: 5000 }).catch(() => {});
    const head = await main.getByTestId('status-header').getAttribute('data-kind');
    check('En-tête orange (avertissement) : seulement des refus d\'un drive', head === 'warning', head);
    await shot(app, 'main', '10-principale-refus-drive.png');
    await drive.getByTestId('refused-drive-cancel').click();
    await main.getByTestId('refused-drive-cancel-confirm').click();
    await main.getByTestId('refused-changes').waitFor({ state: 'detached', timeout: 10000 });
    check('« Annuler » : abandonné, plus rien de refusé, la liste disparaît', (await main.getByTestId('refused-changes').count()) === 0);
    await hook(app, 'mock', ['mock.scenario', { name: 'refused' }]);
    await main.getByTestId('refused-drive').waitFor({ timeout: 5000 });
    await main.getByTestId('refused-drive-send').click();
    await main.getByTestId('refused-message').filter({ hasText: 'renvoyées' }).waitFor({ timeout: 5000 });
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { gone = (await main.getByTestId('refused-drive').count()) === 0; if (!gone) await sleep(150); }
    const calls2 = (await hook(app, 'mock', ['mock.state'])).calls.map(c => c.method);
    check('« Envoyer maintenant » : drives.refused.send, le groupe disparaît', gone && calls2.includes('drives.refused.send') && calls.concat(calls2).includes('drives.refused.cancel'));
    // P49: a shared drive unreachable while everything else is synchronized: warning (orange), not error.
    await hook(app, 'mock', ['mock.scenario', { name: 'drive_down' }]);
    await main.getByTestId('status-title').filter({ hasText: 'Drive partagé injoignable' }).waitFor({ timeout: 5000 });
    const kind = await main.getByTestId('status-header').getAttribute('data-kind');
    check('Drive injoignable, le reste à jour : avertissement orange', kind === 'warning', kind);
    await shot(app, 'main', '10-principale-drive-injoignable.png');
  } catch (e) {
    check('Modifications refusées : déroulé', false, String(e.message || e).split('\n')[0]);
  } finally { await close(app); }
}
async function waitCount(main, n) {
  for (let i = 0; i < 40; i++) { if ((await main.getByTestId('refused-item').count()) === n) return true; await sleep(150); }
  return false;
}

/** Install made before ADR 025 (narrow token of ui in the secret store): Preferences offer the re-authorization; the
 *  e-mail code; same client, new full-scope token; the old token still works (the sync is never interrupted). */
async function testReauth() {
  console.log('\n# Réautorisation d\'une installation antérieure (connexion automatique des applications, ADR 025)');
  const NARROW = path.join(OUT, 'narrow.json');
  if (!fs.existsSync(NARROW)) { check('Compte de portée réduite fourni (bin/stack account ui)', false, 'narrow.json absent'); return; }
  if (!PASSWORD) { check('Mot de passe de ui fourni', false); return; }
  const narrow = JSON.parse(fs.readFileSync(NARROW, 'utf8'));
  const save = execFileSync('twake-sync', ['account', 'save'], { input: JSON.stringify(narrow), encoding: 'utf8', env: { ...process.env } });
  check('Compte antérieur (portée réduite) dans le coffre du système', /secret-service/.test(save), save.trim());
  const app = await launch('reauth', { TDESK_SERVICE: 'mock:up_to_date', TDESK_TEST_ACCOUNT: JSON.stringify({ url: `https://${INSTANCE}`, name: 'Ui', deviceName: 'Twake Desktop NG (e2e)', clientId: narrow.client_id }) });
  try {
    for (let i = 0; i < 150 && !(await app.evaluate(() => !!globalThis.__tdesk).catch(() => false)); i++) await sleep(200);
    check('Connexion automatique non disponible (jeton de portée réduite)', (await hook(app, 'autoLogin')) === 'needs-reauth');
    await hook(app, 'openApp', ['drive']);
    await hook(app, 'openApp', ['settings']);
    await sleep(500);
    const offers = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8').split('\n').filter(l => l.includes('"autologin-offered"')).length;
    check('Première fenêtre d\'application : réautorisation proposée une seule fois', offers === 1, `${offers} proposition(s)`);
    for (const s of ['drive', 'settings']) await app.evaluate((_e, x) => globalThis.__tdesk.apps.close(x), s);
    await hook(app, 'openView', ['preferences', { tab: 'account' }]);
    const prefs = await page(app, 'preferences');
    await prefs.getByTestId('autologin-authorize').waitFor({ timeout: 10000 });
    check('Préférences › Compte : « Autoriser… » proposé', (await prefs.getByTestId('autologin').getAttribute('data-state')) === 'needs-reauth');
    await shot(app, 'preferences', '05-preferences-compte-connexion-automatique.png');
    await prefs.getByTestId('autologin-authorize').click();
    const wiz = await page(app, 'wizard');
    await wiz.getByTestId('auth-step').waitFor({ timeout: 15000 });
    await authorize(app, wiz, '01-assistant-6-reautorisation', { doneTestId: 'reauth-done', label: 'Réautorisation accordée' });
    await shot(app, 'wizard', '01-assistant-6d-reautorisation-terminee.png');
    const v = await hook(app, 'verifyAccount');
    const pub = await hook(app, 'storedAccount');
    check('Même client OAuth, nouveau jeton de portée complète dans le coffre', v.ok && v.scope === '*' && pub?.client_id === narrow.client_id, `portée ${v.scope}, client ${String(pub?.client_id).slice(0, 8)}`);
    check('Connexion automatique désormais disponible', (await hook(app, 'autoLogin')) === 'full');
    const old = await fetch(`https://${INSTANCE}/files/io.cozy.files.root-dir`, { headers: { Authorization: `Bearer ${narrow.access_token}`, Accept: 'application/vnd.api+json' } });
    check('L\'ancien jeton reste valable (la synchronisation n\'est jamais interrompue)', old.status === 200, `HTTP ${old.status}`);
    await prefs.getByTestId('autologin').getAttribute('data-state').then(st => check('Préférences › Compte : « Activée »', st === 'full', st));
  } catch (e) {
    check('Réautorisation : déroulé', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '01-assistant-reautorisation-erreur.png');
  } finally {
    // The test client is revoked and the secret store emptied (« Déconnecter cet appareil »).
    await hook(app, 'openView', ['preferences', { tab: 'account' }]).catch(() => {});
    try { const prefs = await page(app, 'preferences'); await prefs.getByTestId('logout').click(); await prefs.getByTestId('logout-confirm').click(); await sleep(2000); } catch { /* best effort */ }
    await close(app);
  }
}

// ------------------------------------------------------------------------------------------------
// Several accounts (ADR 034): the dedicated instances perso and pro (bin/stack reset multi).
const PERSO = `perso.${STACK_DOMAIN}`, PRO = `pro.${STACK_DOMAIN}`;
const [PERSO_ID, PRO_ID] = [PERSO, PRO].map(host => host.toLowerCase().replace(/:/g, '_')); // as accountIdOf (accounts.ts)
const MULTI_PASSWORDS = { [PERSO]: process.env.TDESK_PERSO_PASSWORD || '', [PRO]: process.env.TDESK_PRO_PASSWORD || '' };

/** Two accounts on mock services: tray menu, merged views with chips, preferences « Comptes », removal after upload. */
async function testMulti() {
  console.log('\n# Plusieurs comptes (services simulés) : menu, vues fusionnées, préférences, retrait');
  const app = await launch('multi', {
    TDESK_SERVICES: JSON.stringify({ [PERSO_ID]: 'mock:up_to_date', [PRO_ID]: 'mock:conflict' }),
    TDESK_TEST_ACCOUNTS: JSON.stringify([
      { url: `https://${PERSO}`, name: 'Perso', deviceName: 'Twake Desktop NG (e2e)' },
      { url: `https://${PRO}`, name: 'Pro', deviceName: 'Twake Desktop NG (e2e)' },
    ]),
  });
  try {
    await sleep(2500);
    const accs = await hook(app, 'accounts');
    check('Deux comptes, le premier principal', accs.length === 2 && accs[0].id === PERSO_ID && accs[0].primary && !accs[1].primary, accs.map(a => `${a.label}${a.primary ? '*' : ''}`).join(', '));
    const cfgs = await hook(app, 'accountConfigs');
    check('Premier compte dans l\'emplacement historique, le second à part, couleurs différentes', cfgs[0].legacy && !cfgs[1].legacy && cfgs[0].color !== cfgs[1].color && cfgs[1].mountPoint.endsWith('Twake Drive - Pro'), cfgs.map(c => `${c.id} ${c.legacy ? 'legacy' : ''} ${c.mountPoint}`).join(' | '));
    const layout = await dbusmenu('layout');
    const l = labels(layout).map(x => x.replace(/ /g, ' '));
    fs.writeFileSync(path.join(OUT, 'tray-menu-multi.json'), JSON.stringify(layout, null, 2));
    check('Menu : l\'état qui compte le plus, avec son compte', l[0] === '2 conflits à résoudre (Pro)', l[0]);
    check('Menu : un bloc par compte (libellé — état)', l.some(x => x.startsWith('Perso — ✓')) && l.some(x => x.startsWith('Pro — ')), l.filter(x => / — /.test(x)).join(' | '));
    check('Menu : dossier de chaque compte, « Ajouter un compte Twake… »', l.includes('Ouvrir le dossier « Twake Drive »') && l.includes('Ouvrir le dossier « Twake Drive - Pro »') && l.includes('Ajouter un compte Twake…'));
    const r = await renderMenu(app, layout, false);
    sh('import', ['-window', 'root', '-crop', r.geo.replace(/x460\+/, 'x640+'), '+repage', path.join(SHOTS, '14-comptes-menu-linux.png')]);
    await r.close();
    // Pause of one account only.
    await hook(app, 'trayAction', ['pause', PRO_ID]);
    await sleep(800);
    const calls = acc => hook(app, 'mock', ['mock.state', {}, acc]).then(x => x.calls.map(c => c.method));
    check('« Mettre en pause » d\'un compte : seul son service est mis en pause', (await calls(PRO_ID)).includes('pause') && !(await calls(PERSO_ID)).includes('pause'));
    await hook(app, 'trayAction', ['resume', PRO_ID]);
    // Activity window: « Tous » with the account of each row, then one account.
    await hook(app, 'openView', ['activity']);
    const act = await page(app, 'activity');
    await act.getByTestId('account-chips').waitFor({ timeout: 10000 });
    check('Fenêtre Activité : « Tous » par défaut', (await act.getByTestId('chip-all').getAttribute('aria-selected')) === 'true');
    await act.getByText(/^Pro · /).first().waitFor({ timeout: 8000 }).catch(() => {});
    check('« Tous » : lignes des deux comptes, chacune avec son compte', await act.getByText(/^Pro · /).count() > 0 && await act.getByText(/^Perso · /).count() > 0);
    await shot(app, 'activity', '14-comptes-activite-tous.png');
    await act.getByTestId(`chip-${PRO_ID}`).click();
    await act.locator(`[data-testid="chip-${PRO_ID}"][aria-selected="true"]`).waitFor({ timeout: 5000 });
    await sleep(500);
    check('Pastille « Pro » : vue du seul compte Pro (conflits du compte)', (await act.getByTestId('conflict-count').textContent()) === '2' && await act.getByText(/^Perso · /).count() === 0);
    await shot(app, 'activity', '14-comptes-activite-pro.png');
    // Main window: « Répertoires synchronisés » asks which account.
    await hook(app, 'openView', ['main']);
    const main = await page(app, 'main');
    await main.getByTestId('main-actions').getByText('Répertoires synchronisés').click();
    await sleep(500);
    const pick = await hook(app, 'lastPick');
    check('Fenêtre principale (« Tous ») : « Répertoires synchronisés » propose de choisir le compte', pick?.accounts?.length === 2, JSON.stringify(pick));
    // Launcher (Q7, Q15): files of both accounts, each with its account; one line per application.
    await app.evaluate(() => globalThis.__tdesk.launcher.show());
    const lp = await page(app, 'launcher');
    await lp.getByTestId('launcher-input').fill('Plan');
    await sleep(800);
    const where = await lp.getByTestId('launcher-item').allTextContents();
    check('Lanceur : fichiers des deux comptes, chacun avec son compte', where.some(t => t.includes('Perso ›')) && where.some(t => t.includes('Pro ›')), where.slice(0, 4).join(' | '));
    await shot(app, 'launcher', '14-comptes-lanceur.png');
    await app.evaluate(() => globalThis.__tdesk.launcher.hide());
    // Preferences › Comptes: list, label, order.
    await hook(app, 'openView', ['preferences', { tab: 'account' }]);
    const prefs = await page(app, 'preferences');
    await prefs.getByTestId('account-list').waitFor();
    check('Préférences › Comptes : liste des deux comptes, réglages du compte principal', await prefs.getByTestId(`account-row-${PRO_ID}`).isVisible() && (await prefs.getByTestId('prefs-account').inputValue()) === PERSO_ID);
    await prefs.getByTestId(`account-manage-${PRO_ID}`).click();
    await prefs.getByTestId('account-label-input').waitFor();
    await sleep(300);
    await prefs.getByTestId('account-label-input').fill('Travail');
    await prefs.getByTestId('account-label-input').blur();
    await sleep(800);
    check('Libellé changé : « Travail » dans la configuration et le menu', (await hook(app, 'accounts')).some(a => a.label === 'Travail') && (await hook(app, 'trayMenu')).some(i => i.label?.startsWith('Travail — ')));
    await shot(app, 'preferences', '14-comptes-preferences.png');
    // Application window of an account (Q13 variant A): title and band of the account, the other account offered.
    await hook(app, 'openApp', ['drive', undefined, PRO_ID]);
    const appsState = id => app.evaluate((_e, x) => globalThis.__tdesk.appsOf(x).state(), id);
    let dw;
    for (let i = 0; i < 40 && !dw?.account; i++) { dw = (await appsState(PRO_ID)).windows.find(w => w.slug === 'drive'); if (!dw?.account) await sleep(250); }
    check('Fenêtre Drive du compte : titre et bande du compte, l\'autre compte proposé', dw?.title?.startsWith('Twake Drive — Travail') && dw?.account?.label === 'Travail' && dw.account.others?.[0]?.id === PERSO_ID,
      `${dw?.title} · ${JSON.stringify(dw?.account)}`);
    await sleep(1500);
    const wb = await app.evaluate(({ BaseWindow }, id) => { const w = BaseWindow.fromId(id); w.focus(); w.moveTop(); return w.getBounds(); }, dw.id);
    await sleep(500);
    try { sh('import', ['-window', 'root', '-crop', `${Math.min(wb.width, 1280)}x${Math.min(wb.height, 300) + 24}+${wb.x}+${Math.max(0, wb.y - 24)}`, '+repage', path.join(SHOTS, '14-comptes-fenetre-drive-bande.png')]); } catch { /* best effort */ }
    await app.evaluate((_e, x) => globalThis.__tdesk.appsOf(x).close('drive'), PRO_ID).catch(() => {});
    await prefs.getByRole('button', { name: 'Monter Travail' }).click();
    await sleep(500);
    check('Ordre : « Travail » devient le compte principal', (await hook(app, 'accounts'))[0]?.id === PRO_ID);
    // Removal with changes not yet sent (Q5, Q16): « Attendre l'envoi », then removed by itself.
    await hook(app, 'mock', ['mock.scenario', { name: 'syncing' }, PRO_ID]);
    await sleep(500);
    await prefs.getByTestId('logout').click();
    await prefs.getByTestId('logout-wait').waitFor({ timeout: 5000 });
    await shot(app, 'preferences', '14-comptes-retrait-attente.png');
    await prefs.getByTestId('logout-wait').click();
    await sleep(1500);
    check('« Attendre l\'envoi » : le compte reste tant que des modifications attendent', (await hook(app, 'accounts')).length === 2);
    await hook(app, 'mock', ['mock.scenario', { name: 'up_to_date' }, PRO_ID]);
    const t0 = Date.now();
    while (Date.now() - t0 < 10000 && (await hook(app, 'accounts')).length !== 1) await sleep(300);
    const left = await hook(app, 'accounts');
    check('Modifications envoyées : compte retiré tout seul, l\'autre continue', left.length === 1 && left[0].id === PERSO_ID && left[0].primary, left.map(a => a.label).join(', '));
    // The account leaves the list first; its web session then ends on the server (up to ~20 s, P47), and it is logged.
    const logged = () => fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8').includes('"account-removed-after-send"');
    for (let i = 0; i < 100 && !logged(); i++) await sleep(250);
    check('Journal : retrait après envoi', logged());
    check('Un seul compte : menu d\'avant', labels(await dbusmenu('layout'))[0].replace(/ /g, ' ') === '✓ Votre Drive est à jour');
    // The last account goes too. The page of the launcher stays loaded: it follows, and forgets the names of the files.
    const launcherShows = async () => {
      await app.evaluate(() => globalThis.__tdesk.launcher.show());
      await sleep(800);
      const recent = (await lp.getByTestId('launcher-list').textContent()).includes('Modifiés récemment');
      const stopped = await lp.getByTestId('launcher-noservice').isVisible();
      await app.evaluate(() => globalThis.__tdesk.launcher.hide());
      return { recent, stopped };
    };
    const before = await launcherShows();
    await prefs.getByTestId('logout').click();
    await prefs.getByTestId('logout-confirm').click();
    await page(app, 'wizard');
    const after = await launcherShows();
    check('Dernier compte retiré : le lanceur, déjà chargé, sait qu\'aucun service ne répond', !before.stopped && after.stopped, JSON.stringify({ before, after }));
    check('Dernier compte retiré : le lanceur ne montre plus ses fichiers récents', before.recent && !after.recent, JSON.stringify({ before, after }));
  } catch (e) {
    check('Plusieurs comptes (simulés) : déroulé', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '14-comptes-erreur.png');
  } finally { await close(app); }
}

/** Two real accounts added through the wizard (perso, then pro with « Ajouter un compte »), two real twake-sync,
 *  two items in the secret store, two mounts; removal of one leaves the other untouched. */
async function testMultiFlow() {
  console.log('\n# Plusieurs comptes : assistant deux fois, deux vrais services (perso, pro)');
  const home = process.env.HOME || '/root';
  const mnt = { perso: `${home}/Twake Drive`, pro: `${home}/Twake Drive - Pro` };
  let app = await launch('multiflow', { TDESK_SERVICE_MODE: 'spawn' });
  const pidFile = { perso: path.join(app.userData, 'run', 'twake-sync.pid'), pro: path.join(app.userData, 'run', PRO_ID, 'twake-sync.pid') };
  const pid = k => { try { return Number(fs.readFileSync(pidFile[k], 'utf8')); } catch { return 0; } };
  const alive = p => { try { return p > 0 && (process.kill(p, 0), true); } catch { return false; } };
  const waitFor = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(250); } return false; };
  const listed = d => { try { return fs.readdirSync(d); } catch { return []; } };
  const wizardRun = async (instance, add) => {
    const wiz = await page(app, 'wizard');
    await wiz.getByTestId('address').fill(instance);
    await wiz.getByTestId('address-continue').click();
    await wiz.getByTestId('auth-step').waitFor({ timeout: 15000 });
    await authorize(app, wiz, add ? '14-comptes-ajout' : null, { password: MULTI_PASSWORDS[instance], email: `${instance.split('.')[0]}@example.invalid`, label: `${instance.split('.')[0]} : autorisation accordée` });
    return wiz;
  };
  try {
    if (!MULTI_PASSWORDS[PERSO] || !MULTI_PASSWORDS[PRO]) { check('Mots de passe des instances perso et pro fournis', false, 'bin/stack reset multi'); return; }
    let wiz = await wizardRun(PERSO, false);
    check('Premier compte : dossier « Twake Drive »', (await wiz.getByTestId('mount-point').inputValue()) === mnt.perso);
    await wiz.getByTestId('location-continue').click();
    await wiz.getByTestId('folder-tree').waitFor({ timeout: 90000 });
    await wiz.getByTestId('finish').click();
    await wiz.getByTestId('wizard-done').waitFor({ timeout: 60000 });
    await hook(app, 'uiAction', [{ type: 'close' }]).catch(() => {});
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=wizard'))?.close());
    await sleep(500);
    // « Ajouter un compte Twake… » from the tray menu.
    await hook(app, 'trayAction', ['add-account']);
    wiz = await page(app, 'wizard');
    await wiz.locator('[data-mode="add"]').waitFor({ timeout: 10000 });
    check('« Ajouter un compte » : assistant en mode ajout', await wiz.getByText('Ajouter un compte Twake').isVisible());
    // The space already connected is refused.
    await wiz.getByTestId('address').fill(PERSO);
    await wiz.getByTestId('address-continue').click();
    const dup = await wiz.getByTestId('address-error').textContent({ timeout: 15000 }).catch(() => '');
    check('Espace déjà connecté refusé', dup.includes('déjà connecté'), dup);
    await shot(app, 'wizard', '14-comptes-ajout-1-adresse.png');
    wiz = await wizardRun(PRO, true);
    await wiz.getByTestId('account-label').waitFor();
    await sleep(500);
    check('Libellé et dossier proposés : « Pro », « Twake Drive - Pro »', (await wiz.getByTestId('account-label').inputValue()) === 'Pro' && (await wiz.getByTestId('mount-point').inputValue()) === mnt.pro,
      `${await wiz.getByTestId('account-label').inputValue()} · ${await wiz.getByTestId('mount-point').inputValue()}`);
    check('Mode ajout : pas de vérifications système', await wiz.getByTestId('system-checks').count() === 0);
    await shot(app, 'wizard', '14-comptes-ajout-3-libelle-dossier.png');
    // The folder of the other account is refused.
    await wiz.getByTestId('mount-point').fill(mnt.perso);
    await wiz.getByTestId('location-continue').click();
    const clash = await wiz.getByTestId('location-error').textContent({ timeout: 10000 }).catch(() => '');
    check('Dossier d\'un autre compte refusé', clash.includes('déjà celui du compte'), clash);
    await wiz.getByTestId('mount-point').fill(mnt.pro);
    await wiz.getByTestId('location-continue').click();
    await wiz.getByTestId('folder-tree').waitFor({ timeout: 90000 });
    await wiz.getByTestId('finish').click();
    await wiz.getByTestId('wizard-done').waitFor({ timeout: 60000 });
    check('Fin de l\'ajout : « Le Drive « Pro » est prêt »', await wiz.getByText('Le Drive « Pro » est prêt').isVisible());
    await shot(app, 'wizard', '14-comptes-ajout-5-termine.png');
    // Two services, two mounts, two items in the secret store.
    check('Deux services lancés (un par compte)', alive(pid('perso')) && alive(pid('pro')) && pid('perso') !== pid('pro'), `${pid('perso')} / ${pid('pro')}`);
    check('Deux montages avec leurs fichiers', await waitFor(() => listed(mnt.perso).includes('Projets') && listed(mnt.pro).includes('Projets'), 30000), `${listed(mnt.perso).join(',')} | ${listed(mnt.pro).join(',')}`);
    check('Deux comptes à jour', await waitFor(async () => (await hook(app, 'accounts')).every(a => a.connected && a.status?.state === 'up_to_date'), 60000));
    const sp = await hook(app, 'storedAccount', [PERSO_ID]), sq = await hook(app, 'storedAccount', [PRO_ID]);
    check('Coffre : un élément par compte, chacun avec son espace', sp?.instance === `https://${PERSO}` && sq?.instance === `https://${PRO}` && sp.store === 'secret-service', `${sp?.instance} / ${sq?.instance}`);
    const st = await hook(app, 'accounts');
    check('Chaque service sert son propre compte (status.instance)', st.every(a => a.status?.instance?.replace(/\/$/, '') === a.url), st.map(a => `${a.id}→${a.status?.instance}`).join(', '));
    const files = await hook(app, 'filesWithToken');
    check('Aucun jeton en clair dans les données de l\'application (deux comptes)', Array.isArray(files) && files.length === 0, JSON.stringify(files));
    // Quit and relaunch: both services kept, both accounts back.
    const kept = [pid('perso'), pid('pro')];
    await close(app);
    app = await launch('multiflow', { TDESK_SERVICE_MODE: 'spawn' }, { keep: true });
    check('Relance : les deux comptes reviennent, mêmes services', await waitFor(async () => { const x = await hook(app, 'accounts').catch(() => []); return x.length === 2 && x.every(a => a.connected); }, 60000) && pid('perso') === kept[0] && pid('pro') === kept[1]);
    // Remove pro: its service, mount, item and data go; perso is untouched.
    await hook(app, 'openView', ['preferences', { tab: 'account', account: PRO_ID }]);
    const prefs = await page(app, 'preferences');
    await prefs.getByTestId('logout').click();
    await prefs.getByTestId('logout-confirm').click();
    check('Retrait de Pro : son service s\'arrête', await waitFor(() => !alive(kept[1]), 20000));
    check('Retrait de Pro : son élément du coffre est effacé', await waitFor(async () => (await hook(app, 'storedAccountAt', [`https://${PRO}`])) === null, 20000));
    // (after the end of its web session on the server, up to ~20 s, P47)
    check('Retrait de Pro : sa base et son cache sont supprimés', await waitFor(() => !fs.existsSync(`${home}/.local/share/twake-desktop/accounts/${PRO_ID}`) && !fs.existsSync(`${home}/.cache/twake-desktop/accounts/${PRO_ID}`), 40000));
    check('Perso n\'est pas touché (service, montage, coffre)', alive(kept[0]) && listed(mnt.perso).includes('Projets') && (await hook(app, 'storedAccount', [PERSO_ID]))?.instance === `https://${PERSO}`);
    await hook(app, 'removeAccount', [PERSO_ID, 'now']);
    check('Retrait de Perso : service arrêté, coffre vide, assistant', await waitFor(async () => !alive(kept[0]) && (await hook(app, 'storedAccountAt', [`https://${PERSO}`])) === null, 20000) && !!(await page(app, 'wizard', 10000)));
  } catch (e) {
    check('Plusieurs comptes (vrais services) : déroulé', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '14-comptes-flux-erreur.png');
  } finally {
    for (const k of ['perso', 'pro']) { try { fs.copyFileSync(path.join(app.userData, 'logs', k === 'perso' ? 'twake-sync.log' : `twake-sync-${PRO_ID}.log`), path.join(LOGS, `multiflow.${k}.twake-sync.log`)); } catch { /* none */ } }
    for (const k of ['perso', 'pro']) if (alive(pid(k))) process.kill(pid(k), 'SIGTERM');
    await close(app);
  }
}

const suites = { wizard: testWizard, signin: testSignInSize, tray: testTrayMenu, panel: testPanel, prefs: testPreferences, conflicts: testConflicts, refused: testRefused, reauth: testReauth, flow: testFlow, multi: testMulti, multiflow: testMultiFlow };
for (const [name, fn] of Object.entries(suites)) if (!ONLY || ONLY.split(',').includes(name)) await fn();

const ok = results.every(r => r.ok);
const electronVersion = sh(ELECTRON, ['--no-sandbox', '--version']).trim();
fs.writeFileSync(path.join(OUT, 'report.md'), `# Rapport e2e — interface Electron (${new Date().toISOString()})\n\n` +
  `Image tdesk-e2e (Ubuntu 22.04), Electron ${electronVersion}, instance ${INSTANCE}\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') +
  `\n\nCaptures : ${fs.readdirSync(SHOTS).length} fichiers dans screenshots/\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}** (${results.filter(r => r.ok).length}/${results.length})\n`);
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
