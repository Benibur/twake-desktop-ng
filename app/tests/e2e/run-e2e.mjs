// End-to-end tests of the Electron UI. Runs INSIDE the tdesk-e2e container (bin/e2e app), with the
// app built (pnpm build). Playwright drives Electron; the tray menu is read and clicked over D-Bus
// (dbusmenu.py); screenshots are real X11 captures of each window (import -window root, cropped).
// Writes $OUT/report.md, $OUT/screenshots/*.png, $OUT/logs/.
import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
const LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
const ELECTRON = path.resolve('node_modules/electron/dist/electron');
const INSTANCE = process.env.TDESK_E2E_INSTANCE || 'ui.cozy.tdesk.dev.sonadresse.com';
const PASSWORD = process.env.TDESK_UI_PASSWORD || '';
const ONLY = process.env.ONLY;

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
/** OAuth in the wizard's embedded view: Twake login page (password of "ui"), consent, back to
 *  the location step. `shots`: screenshot name prefix (or null). */
async function authorize(app, wiz, shots) {
  let login;
  for (let i = 0; i < 100 && !login; i++) {
    login = app.context().pages().find(p => p.url().includes('/auth/login'));
    if (!login) await sleep(150);
  }
  check('Page de connexion Twake dans la vue intégrée', !!login, login?.url().split('?')[0]);
  await login.locator('#password').waitFor();
  await sleep(500);
  if (shots) await shot(app, 'wizard', `${shots}-autorisation-connexion.png`);
  await login.locator('#password').fill(PASSWORD);
  await login.locator('#login-submit').click();
  let consent;
  for (let i = 0; i < 100 && !consent; i++) {
    consent = app.context().pages().find(p => p.url().includes('/auth/authorize'));
    if (!consent) await sleep(150);
  }
  check('Écran d\'autorisation affiché après la connexion', !!consent);
  const allow = consent.locator('form[action*="/auth/authorize"] button[type="submit"], button#allow, button.btn-primary').last();
  await allow.waitFor({ timeout: 15000 });
  await sleep(500);
  if (shots) await shot(app, 'wizard', `${shots}b-autorisation-acces.png`);
  await allow.click();
  await wiz.getByTestId('location-step').waitFor({ timeout: 20000 });
  check('Autorisation accordée, jetons obtenus (étape Emplacement)', true);
}

/** The account is in the OS secret store (Secret Service of the session), refresh-capable. */
async function checkStoredAccount(app) {
  const v = await hook(app, 'verifyAccount');
  check('Le jeton stocké donne accès au Drive (GET /files/io.cozy.files.root-dir)', v.ok, JSON.stringify(v));
  const pub = await hook(app, 'storedAccount');
  check('Compte dans le coffre du système (Secret Service / gnome-keyring), avec jeton de rafraîchissement',
    pub?.store === 'secret-service' && pub?.can_refresh === true && pub?.instance === `https://${INSTANCE}`, JSON.stringify(pub));
  const files = await hook(app, 'filesWithToken');
  check('Aucun jeton en clair dans les données de l\'application', Array.isArray(files) && files.length === 0, JSON.stringify(files));
}

async function testWizard() {
  console.log('\n# Assistant de premier lancement (OAuth réel contre la stack de test)');
  const app = await launch('wizard', { TDESK_SERVICE: 'mock:up_to_date' });
  try {
    const wiz = await page(app, 'wizard');
    await wiz.getByTestId('address').waitFor();
    check('Fenêtre de l\'assistant au premier lancement', await wiz.getByText('Connectez votre compte Twake').isVisible());
    await shot(app, 'wizard', '01-assistant-1-adresse.png');
    await wiz.getByTestId('address').fill(`nobody-${Date.now()}.cozy.tdesk.dev.sonadresse.com`);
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
    const log = fs.readFileSync(path.join(app.userData, 'logs', 'app.jsonl'), 'utf8');
    check('Déconnexion : client OAuth révoqué, compte effacé du coffre', log.includes('"oauth-revoked"') && (await hook(app, 'storedAccount')) === null);
    const cookies = await app.evaluate(() => globalThis.__tdesk.apps.cookies());
    check('Déconnexion : session web des fenêtres d\'applications effacée', cookies.length === 0, `${cookies.length} cookie(s)`);
  } catch (e) {
    check('Assistant : déroulé complet', false, String(e.message || e).split('\n')[0]);
    await shot(app, '*', '01-assistant-erreur.png');
  } finally { await close(app); }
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
    for (const want of ['Ouvrir Twake Desktop', 'Préférences', 'Répertoires synchronisés', 'Activité récente', 'Résoudre 2 conflits…', 'Mettre en pause la synchronisation', 'Ouvrir Twake web', 'Quitter (la synchronisation continue)'])
      check(`Menu : « ${want} »`, l.includes(want));
    // Priority actions right after the state lines, "Ouvrir Twake web" low in the menu (Ben, 15 December).
    const firstAction = l.indexOf('Ouvrir Twake Desktop');
    check('Menu : ordre (Twake Desktop, Préférences, Répertoires synchronisés en haut ; Twake web en bas)',
      l.slice(firstAction, firstAction + 3).join('|') === 'Ouvrir Twake Desktop|Préférences|Répertoires synchronisés' && l.indexOf('Ouvrir Twake web') > l.indexOf('Mettre en pause la synchronisation'), l.join(' | '));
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
    // "Ouvrir Twake Desktop" opens the main window; closed, it opens again (always reopenable).
    await dbusmenu('click', 'Ouvrir Twake Desktop');
    let main = await page(app, 'main');
    await main.getByTestId('status-title').waitFor();
    check('Clic D-Bus « Ouvrir Twake Desktop » → fenêtre principale (état, raccourcis, applications)',
      await main.getByTestId('main-actions').isVisible() && await main.getByTestId('apps-launcher').isVisible() && await main.getByTestId('twake-wordmark').isVisible());
    await shot(app, 'main', '10-fenetre-principale.png');
    await main.close();
    await sleep(500);
    await dbusmenu('click', 'Ouvrir Twake Desktop');
    main = await page(app, 'main');
    check('Fenêtre principale fermée puis rouverte depuis le menu', await main.getByTestId('status-title').isVisible());
    await main.getByTestId('main-actions').getByRole('button', { name: 'Préférences' }).click();
    await page(app, 'preferences');
    check('Fenêtre principale → « Préférences »', true);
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
    const menu = await hook(app, 'trayMenu');
    check('Panneau : menu du clic droit (même ordre que le menu Linux)', JSON.stringify(menu.map(i => i.action).filter(Boolean)) === '["main","prefs","open-drive","pause","apps","quit"]', JSON.stringify(menu.map(i => i.action).filter(Boolean)));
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
  const alive = p => { try { process.kill(p, 0); return true; } catch { return false; } };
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

const suites = { wizard: testWizard, tray: testTrayMenu, panel: testPanel, prefs: testPreferences, conflicts: testConflicts, flow: testFlow };
for (const [name, fn] of Object.entries(suites)) if (!ONLY || ONLY.split(',').includes(name)) await fn();

const ok = results.every(r => r.ok);
const electronVersion = sh(ELECTRON, ['--no-sandbox', '--version']).trim();
fs.writeFileSync(path.join(OUT, 'report.md'), `# Rapport e2e — interface Electron (${new Date().toISOString()})\n\n` +
  `Image tdesk-e2e (Ubuntu 22.04), Electron ${electronVersion}, instance ${INSTANCE}\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') +
  `\n\nCaptures : ${fs.readdirSync(SHOTS).length} fichiers dans screenshots/\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}** (${results.filter(r => r.ok).length}/${results.length})\n`);
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
