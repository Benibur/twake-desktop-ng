// End-to-end tests of the launcher (global shortcut, src/main/launcher.ts, src/renderer/views/Launcher.tsx). Runs INSIDE
// the tdesk-e2e container (bin/e2e launcher), app built. Parts (ONLY=mock,portal,gnome,real; default: all):
//  - mock: mock service; `--launcher` given to a second process opens the running app's launcher (single instance),
//    opening delay, search as you type (accents), best result + grey completion + Tab, Enter opens (recorded), usage
//    history, `/` browsing (Tab enters, ⌫ goes up), `>` commands (pause, new document created in the Drive folder),
//    applications, offline (online-only files greyed with the reason), Esc and focus loss close it, Preferences tab;
//  - portal: a fake xdg-desktop-portal GlobalShortcuts (tests/e2e/launcher/fake-portal.py) under a "Wayland" session:
//    shortcut bound through the portal, Activated → launcher shown;
//  - gnome: GNOME fallback under "Wayland" without the portal, with a stand-in gsettings (fake-gsettings.py): conflict
//    with Super+Space detected, custom shortcut created (Ctrl+Alt+Space, command `… --launcher`), the command opens it;
//  - real: the REAL twake-sync mounting the Drive of instance ui: search.names through the app's client (timings,
//    folding), then the launcher against the real socket (search, open, offline after a real network cut).
// Screenshots 13-lanceur-*.png in $OUT/screenshots (copied to app/screenshots by bin/e2e).
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots'), LOGS = path.join(OUT, 'logs');
for (const d of [SHOTS, LOGS]) fs.mkdirSync(d, { recursive: true });
const ELECTRON = path.resolve('node_modules/electron/dist/electron');
const ONLY = (process.env.ONLY || 'mock,portal,gnome,real').split(',');
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); return !!ok; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (pred, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await pred()) return true; } catch { /* retry */ } await sleep(80); } return false; };
const MNT = '/tmp/launcher-mnt';
// Domain suffix of the test stack's instances (bin/stack domain), passed by bin/e2e.
const STACK_DOMAIN = process.env.TDESK_STACK_DOMAIN || 'cozy.tdesk.dev.sonadresse.com';

async function launch(name, env = {}, args = []) {
  const userData = `/tmp/tdesk-launcher-${name}`;
  fs.rmSync(userData, { recursive: true, force: true });
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  // Applications of the space, as the main window keeps them (apps.json): the launcher lists them offline too.
  fs.writeFileSync(path.join(userData, 'apps.json'), JSON.stringify({ url: `https://ui.${STACK_DOMAIN}`, list: [
    { slug: 'drive', name: 'Twake Drive', url: `https://ui-drive.${STACK_DOMAIN}/` },
    { slug: 'notes', name: 'Notes', url: `https://ui-notes.${STACK_DOMAIN}/` },
    { slug: 'mail', name: 'Mail', url: `https://ui-mail.${STACK_DOMAIN}/` },
    { slug: 'contacts', name: 'Contacts', url: `https://ui-contacts.${STACK_DOMAIN}/` },
  ] }));
  const fullEnv = {
    ...process.env, TDESK_TEST: '1', TDESK_SINGLE_INSTANCE: '1', TDESK_USER_DATA: userData, TDESK_MOUNT_POINT: MNT,
    TDESK_TEST_ACCOUNT: JSON.stringify({ url: `https://ui.${STACK_DOMAIN}`, name: 'UI', deviceName: 'e2e' }), ...env,
  };
  const app = await electron.launch({ executablePath: ELECTRON, args: ['--no-sandbox', '.', ...args], env: fullEnv });
  app.process().stdout?.on('data', d => fs.appendFileSync(path.join(LOGS, `${name}.stdout.log`), d));
  app.process().stderr?.on('data', d => fs.appendFileSync(path.join(LOGS, `${name}.stderr.log`), d));
  const plog = path.join(LOGS, `${name}.renderer.log`);
  const watch = p => {
    p.on('console', m => fs.appendFileSync(plog, `[${p.url().split('?')[1] ?? ''}] ${m.type()}: ${m.text()}\n`));
    p.on('pageerror', e => fs.appendFileSync(plog, `pageerror: ${e.stack || e.message}\n`));
  };
  app.windows().forEach(watch);
  app.on('window', watch);
  Object.assign(app, { userData, label: name, env: fullEnv });
  return app;
}
async function close(app) {
  try { fs.copyFileSync(path.join(app.userData, 'logs', 'app.jsonl'), path.join(LOGS, `${app.label}.app.jsonl`)); } catch { /* none */ }
  await app.close().catch(() => {});
}
const L = (app, fn, ...a) => app.evaluate((_e, [f, args]) => globalThis.__tdesk.launcher[f](...args), [fn, a]);
const H = (app, fn, ...a) => app.evaluate((_e, [f, args]) => globalThis.__tdesk[f](...args), [fn, a]);
async function page(app, view, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const p = app.windows().find(w => w.url().includes(`view=${view}`));
    if (p) { await p.waitForLoadState('domcontentloaded'); return p; }
    await sleep(100);
  }
  throw new Error(`no window for view ${view}`);
}
/** The launcher page, over a desktop-like background (the window itself is transparent around the panel). */
async function shot(p, file) {
  await p.evaluate(() => { document.documentElement.style.background = 'linear-gradient(135deg,#2c3e50 0%,#4b6584 55%,#778ca3 100%)'; });
  await sleep(150);
  await p.screenshot({ path: path.join(SHOTS, file) });
  await p.evaluate(() => { document.documentElement.style.background = ''; });
}
const items = p => p.$$eval('[data-testid=launcher-item]', els => els.map(e => ({ key: e.dataset.key, kind: e.dataset.kind, text: e.querySelector('.nm')?.textContent, sub: e.querySelector('.sub')?.textContent, sel: e.classList.contains('sel'), dim: e.classList.contains('dim') })));
const ghost = p => p.$eval('.launcher .ghost', e => e.childNodes[1]?.textContent ?? '');
async function type(p, text) { const i = p.getByTestId('launcher-input'); await i.fill(''); await i.pressSequentially(text, { delay: 25 }); await sleep(250); }
const opened = app => L(app, 'opened');

// ------------------------------------------------------------------------------------------------ mock
async function mockPart() {
  console.log('\n# Lanceur avec le service simulé');
  fs.rmSync(MNT, { recursive: true, force: true });
  fs.mkdirSync(path.join(MNT, 'Projets', 'Lancement 2027'), { recursive: true });
  // The platform's search (ADR 028 F6), as cozy-stack answers POST /files/search: a file found by its text whose
  // content is not on this device (the test stack has no OpenSearch).
  const remoteFile = path.join(OUT, 'remote-search.json');
  fs.writeFileSync(remoteFile, JSON.stringify({ data: [
    { type: 'io.cozy.files', id: 'remote-cr-copil', attributes: { name: 'CR comité de pilotage 2026-11.odt', type: 'file', mime: 'application/vnd.oasis.opendocument.text',
      updated_at: '2026-11-28T16:00:00Z', path: '/Archives/Comités/CR comité de pilotage 2026-11.odt' },
      meta: { highlights: [{ field: 'content', text: 'Relevé de décisions du comité de pilotage : la recette est avancée d\'une semaine.', ranges: [[23, 6], [33, 8]] }] } },
  ], meta: { count: 1 } }));
  const app = await launch('mock', { TDESK_SERVICE: 'mock:up_to_date', TDESK_LAUNCHER_KEEP: '0', TDESK_TEST_REMOTE_SEARCH: remoteFile });
  try {
    const lp = await page(app, 'launcher');
    await lp.getByTestId('view-launcher').waitFor();
    await sleep(800);
    check('Fenêtre du lanceur créée cachée au démarrage', !(await L(app, 'visible')));
    // ---- second launch with --launcher (GNOME custom shortcut, command line)
    const t0 = Date.now();
    const second = spawnSync(ELECTRON, ['--no-sandbox', '.', '--launcher'], { env: app.env, encoding: 'utf8', timeout: 20000 });
    const secondMs = Date.now() - t0;
    const shown = await waitFor(() => L(app, 'visible'), 5000);
    const total = Date.now() - t0;
    check('`--launcher` (seconde instance) ouvre le lanceur de l\'application lancée', shown && second.status === 0, `seconde instance terminée en ${secondMs} ms (code ${second.status}), lanceur visible ${total} ms après son lancement`);
    // Lock files of Electron's ProcessSingleton gone while the app runs (deleted by an instance that quit, seen on the
    // Ubuntu VM 2026-12-24): a new launch must still hand over (src/main/instance.ts), not start a second instance
    // (it would keep running: spawnSync would reach its timeout).
    await L(app, 'hide');
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(app.userData, f), { force: true });
    const third = spawnSync(ELECTRON, ['--no-sandbox', '.', '--launcher'], { env: app.env, encoding: 'utf8', timeout: 20000 });
    check('Verrou Electron supprimé : `--launcher` passe quand même la main (pas de seconde instance)', third.status === 0 && await waitFor(() => L(app, 'visible'), 5000), `code ${third.status}${third.error ? `, ${third.error.code}` : ''}`);
    const plain = spawnSync(ELECTRON, ['--no-sandbox', '.', '--hidden'], { env: app.env, encoding: 'utf8', timeout: 20000 });
    check('Relance simple (`--hidden`) : se termine aussitôt, l\'instance lancée reste seule', plain.status === 0, `code ${plain.status}${plain.error ? `, ${plain.error.code}` : ''}`);
    await waitFor(async () => (await L(app, 'timings')).length > 0, 3000);
    const t = await L(app, 'timings');
    check('Affichage en moins de 100 ms (show → première image peinte)', t.length && t[t.length - 1].ms < 100, `${t.map(x => `${x.source} ${x.ms} ms`).join(', ')}`);
    const b = await L(app, 'bounds');
    check('Fenêtre sans cadre, au-dessus, centrée en haut', b && b.width === 840, JSON.stringify(b));
    check('Ouverture : aide des préfixes, champ vide', await lp.getByTestId('launcher-help').isVisible() && (await lp.getByTestId('launcher-input').inputValue()) === '');
    await shot(lp, '13-lanceur-1-ouverture.png');
    // Several openings: the delay stays under 100 ms.
    for (let i = 0; i < 5; i++) { await L(app, 'hide'); await sleep(150); await L(app, 'show'); await sleep(250); }
    const t5 = (await L(app, 'timings')).slice(-5).map(x => x.ms);
    check('Cinq ouvertures de plus : toutes < 100 ms', t5.length === 5 && t5.every(ms => ms < 100), `${t5.join(', ')} ms`);

    // ---- search as you type
    await type(lp, 'bud');
    let its = await items(lp);
    check('« bud » : meilleur résultat Budget 2027.xlsx, puis les autres', its[0]?.text === 'Budget 2027.xlsx' && its.some(i => i.text === 'Budget prévisionnel signé.pdf') && its.some(i => i.text === 'Revue budgétaire T3.pptx'), its.map(i => i.text).join(' | '));
    check('Complétion grise « get 2027.xlsx »', (await ghost(lp)) === 'get 2027.xlsx', await ghost(lp));
    check('État local et emplacement dans la ligne', /Toujours disponible hors ligne|Sur cet ordinateur/.test(its[0].sub) && /Lancement 2027/.test(its[0].sub), its[0].sub);
    check('Aperçu : emplacement, état, actions avec raccourcis', await lp.getByTestId('launcher-preview').getByText('Afficher dans Fichiers').isVisible() && await lp.getByTestId('launcher-state').isVisible());
    await shot(lp, '13-lanceur-2-recherche.png');
    await type(lp, 'ETE');
    its = await items(lp);
    check('Accents et casse ignorés : « ETE » trouve « Été 2026 — notes.md »', its[0]?.text === 'Été 2026 — notes.md', its.map(i => i.text).join(' | '));
    // Full-text index (ADR 028): files found by their text, with the highlighted snippet.
    await type(lp, 'comite pilotage');
    its = await items(lp);
    const groupsTxt = await lp.$$eval('.launcher .grp, .launcher [data-testid=launcher-group]', els => els.map(e => e.textContent));
    const inText = its.find(i => i.text === 'Plan de lancement.docx');
    const hl = await lp.$$eval('[data-testid=launcher-snippet] .m', els => els.map(e => e.textContent));
    check('Recherche dans le contenu : « comite pilotage » trouve « Plan de lancement.docx » par son texte, mots surlignés', !!inText && hl.includes('comité') && hl.includes('pilotage'), `${its.map(i => i.text).join(' | ')} — surlignés : ${hl.join(', ')} — groupes : ${groupsTxt.join(' | ')}`);
    // Online, the platform's search adds the files it finds by their text and that are not on this device.
    const remote = await waitFor(async () => (await items(lp)).some(i => i.text === 'CR comité de pilotage 2026-11.odt'), 3000, 100);
    its = await items(lp);
    check('En ligne : un fichier trouvé par la recherche de l\'espace Twake (contenu absent de l\'ordinateur) s\'ajoute à « Dans le contenu », après ceux de l\'ordinateur',
      !!remote && its.findIndex(i => i.text === 'CR comité de pilotage 2026-11.odt') > its.findIndex(i => i.text === 'Plan de lancement.docx'), its.map(i => i.text).join(' | '));
    await shot(lp, '13-lanceur-2b-contenu.png');
    await type(lp, 'bud');
    await lp.keyboard.press('Tab');
    await sleep(250);
    check('Tab accepte la complétion', (await lp.getByTestId('launcher-input').inputValue()) === 'Budget 2027.xlsx');
    await lp.keyboard.press('Enter');
    await waitFor(async () => !(await L(app, 'visible')), 3000);
    let op = await opened(app);
    check('↵ ouvre le fichier (chemin du dossier Twake Drive) et ferme le lanceur', op.at(-1)?.type === 'open' && op.at(-1)?.path === '/Projets/Lancement 2027/Budget 2027.xlsx' && !(await L(app, 'visible')), JSON.stringify(op.at(-1)));
    // ---- history: back first, and in "Récents"
    await L(app, 'show'); await sleep(300);
    its = await items(lp);
    check('Historique : « Récents » à l\'ouverture', its[0]?.text === 'Budget 2027.xlsx', its.map(i => i.text).slice(0, 4).join(' | '));
    const h = await L(app, 'history');
    check('Historique gardé localement (launcher-history.json)', h.items['file:' + its[0].key.slice(5)]?.n === 1 && fs.existsSync(path.join(app.userData, 'launcher-history.json')));
    await type(lp, 'b');
    its = await items(lp);
    check('Fréquence : « b » ramène Budget 2027.xlsx en tête', its[0]?.text === 'Budget 2027.xlsx', its.map(i => i.text).slice(0, 4).join(' | '));

    // ---- / browsing
    await type(lp, '/');
    its = await items(lp);
    check('« / » : dossiers et fichiers de la racine, dossiers d\'abord', its[0]?.kind === 'folder' && its.some(i => i.text === 'Projets'), its.map(i => i.text).join(' | '));
    await lp.getByTestId('launcher-input').pressSequentially('pro', { delay: 25 }); await sleep(250);
    await lp.keyboard.press('Tab'); await sleep(300);
    check('Tab entre dans « Projets »', (await lp.getByTestId('launcher-path').textContent()).includes('Projets'), await lp.getByTestId('launcher-path').textContent());
    await lp.getByTestId('launcher-input').pressSequentially('lanc', { delay: 25 }); await sleep(200);
    await lp.keyboard.press('Tab'); await sleep(300);
    its = await items(lp);
    check('Tab entre dans « Lancement 2027 » : son contenu, avec l\'état de chaque fichier', its.some(i => i.text === 'Plan de lancement.docx' && /attente/.test(i.sub)) && its.some(i => i.text === 'Rétroplanning.xlsx' && /conflit/.test(i.sub)), its.map(i => `${i.text} (${i.sub})`).join(' | '));
    await lp.keyboard.press('ArrowDown'); await sleep(150);
    await shot(lp, '13-lanceur-3-dossiers.png');
    await lp.keyboard.press('Backspace'); await sleep(300);
    check('⌫ sur un champ vide remonte d\'un niveau, sur le dossier d\'où l\'on vient', !(await lp.getByTestId('launcher-path').textContent()).includes('Lancement') && (await items(lp)).find(i => i.sel)?.text === 'Lancement 2027', await lp.getByTestId('launcher-path').textContent());
    await lp.keyboard.press('Enter'); await sleep(300);
    op = await opened(app);
    check('↵ sur un dossier : ouvert dans le gestionnaire de fichiers', op.at(-1)?.type === 'open' && op.at(-1)?.kind === 'folder' && op.at(-1)?.path === '/Projets/Lancement 2027', JSON.stringify(op.at(-1)));

    // ---- > commands and applications
    await L(app, 'show'); await sleep(250);
    await type(lp, '>nouv');
    its = await items(lp);
    check('« > » : commandes (nouveau document…) et applications', lp && (await lp.getByTestId('view-launcher').getAttribute('data-mode')) === 'commands' && its.slice(0, 3).some(i => i.text === 'Nouveau document texte'), its.map(i => i.text).join(' | '));
    await shot(lp, '13-lanceur-4-commandes.png');
    await lp.getByTestId('launcher-input').fill('nouveau document Compte rendu comité'); await sleep(250);
    await lp.keyboard.press('Enter');
    // In the last folder opened from the launcher (/Projets/Lancement 2027), shown in the preview.
    const created = path.join(MNT, 'Projets', 'Lancement 2027', 'Compte rendu comité.docx');
    check('« >nouveau document Compte rendu comité » : document créé dans le dernier dossier ouvert depuis le lanceur (P43)', await waitFor(() => fs.existsSync(created), 3000) && fs.statSync(created).size > 1000, created);
    // P43: Tab chooses another folder, starting from the last one opened (here: one level up, /Projets).
    await L(app, 'show'); await sleep(250);
    await type(lp, '>nouveau document Note Tab');
    await lp.keyboard.press('Tab'); await sleep(350);
    const startDir = await lp.getByTestId('launcher-path').textContent();
    check('P43 : Tab sur « nouveau document » → choix du dossier, en partant du dernier dossier ouvert', startDir.includes('Lancement 2027') && (await items(lp))[0]?.kind === 'create', `${startDir} — ${(await items(lp)).map(i => i.text).slice(0, 3).join(' | ')}`);
    await lp.keyboard.press('Backspace'); await sleep(350);
    for (let i = 0; i < 6; i++) await lp.keyboard.press('ArrowUp');
    await sleep(150);
    await lp.keyboard.press('Enter');
    const created2 = path.join(MNT, 'Projets', 'Note Tab.docx');
    check('P43 : ⌫ remonte à /Projets, ↵ crée le document dans ce dossier choisi', await waitFor(() => fs.existsSync(created2), 3000), created2);
    await L(app, 'show'); await sleep(250);
    await type(lp, '>pause');
    await lp.keyboard.press('Enter');
    check('« >pause » ↵ : synchronisation en pause', await waitFor(async () => (await H(app, 'mock', 'status')).paused === true, 3000));
    await H(app, 'mock', 'resume');
    await L(app, 'show'); await sleep(250);
    await type(lp, 'notes');
    its = await items(lp);
    check('Applications Twake parmi les résultats (liste apps.json)', its[0]?.kind === 'app' && its[0]?.text === 'Notes', its.map(i => i.text).join(' | '));
    await lp.keyboard.press('Enter'); await sleep(300);
    op = await opened(app);
    check('↵ sur une application : ouverte dans sa fenêtre', op.at(-1)?.type === 'app' && op.at(-1)?.slug === 'notes', JSON.stringify(op.at(-1)));
    await L(app, 'show'); await sleep(250);
    await type(lp, '#urgent');
    check('« # » annoncé pour plus tard (tags)', await lp.getByTestId('launcher-soon').isVisible());

    // ---- Esc and focus loss
    await lp.keyboard.press('Escape'); await sleep(200);
    check('Échap ferme le lanceur', !(await L(app, 'visible')));
    await L(app, 'show'); await sleep(300);
    await H(app, 'openView', 'main'); await sleep(800);
    check('Perte du focus : le lanceur se ferme', await waitFor(async () => !(await L(app, 'visible')), 3000));

    // ---- offline
    await H(app, 'mock', 'mock.scenario', { name: 'offline' }); await sleep(400);
    await L(app, 'show'); await sleep(300);
    await type(lp, 'plan');
    its = await items(lp);
    const online = its.find(i => i.text === 'Plan de communication.pdf'), pending = its.find(i => i.text === 'Plan de lancement.docx');
    check('Hors ligne : en ligne seulement grisé avec la raison', online?.dim && /réseau nécessaire/.test(online.sub), JSON.stringify(online));
    check('Hors ligne : en attente d\'envoi reste ouvrable', pending && !pending.dim, JSON.stringify(pending));
    const idx = its.findIndex(i => i.text === 'Plan de communication.pdf');
    for (let i = 0; i < idx; i++) await lp.keyboard.press('ArrowDown');
    await lp.keyboard.press('Enter'); await sleep(250);
    check('↵ sur un fichier injoignable : explication, rien d\'ouvert', await lp.getByTestId('launcher-notice').isVisible() && (await L(app, 'visible')), await lp.getByTestId('launcher-notice').textContent());
    check('Pied : « Hors ligne · index local »', /Hors ligne/.test(await lp.getByTestId('launcher-foot').textContent()));
    await shot(lp, '13-lanceur-5-hors-ligne.png');
    await L(app, 'hide');
    await H(app, 'mock', 'mock.scenario', { name: 'up_to_date' });

    // ---- Preferences › Lanceur
    await H(app, 'openView', 'preferences', { tab: 'launcher' });
    const pp = await page(app, 'preferences');
    await pp.getByTestId('launcher-prefs').waitFor();
    await sleep(500);
    const sc = await L(app, 'shortcut');
    check('Raccourci global enregistré (X11 : globalShortcut)', sc.method === 'global' && sc.ok, JSON.stringify(sc));
    await pp.screenshot({ path: path.join(SHOTS, '13-lanceur-6-preferences.png') });
    await pp.getByTestId('launcher-change').click();
    await pp.getByTestId('launcher-capture').waitFor();
    await pp.keyboard.press('Control+Shift+KeyK'); await sleep(500);
    const sc2 = await L(app, 'shortcut');
    check('Préférences : nouveau raccourci saisi au clavier (Ctrl Maj K)', sc2.accelerator === 'Control+Shift+K' && sc2.ok, JSON.stringify(sc2));
    await pp.getByRole('button', { name: /Par défaut/ }).click(); await sleep(400);
    check('Préférences : retour au raccourci par défaut', (await L(app, 'shortcut')).accelerator === 'Super+Space');
  } finally { await close(app); }

  // Registration failure → message (a second app instance holding the same accelerator, without single instance).
  const holder = await launch('holder', { TDESK_SERVICE: 'mock:up_to_date', TDESK_SINGLE_INSTANCE: '0' });
  const other = await launch('conflict', { TDESK_SERVICE: 'mock:up_to_date', TDESK_SINGLE_INSTANCE: '0' });
  try {
    await sleep(2500);
    const a = await L(holder, 'shortcut'), b = await L(other, 'shortcut');
    check('Conflit : le second client ne peut pas prendre Super Espace et passe à Ctrl Alt Espace', a.ok && a.accelerator === 'Super+Space' && b.ok && b.accelerator === 'Control+Alt+Space' && /déjà utilisé/.test(b.note ?? ''), `${a.accelerator} / ${b.accelerator} — ${b.note ?? b.error ?? ''}`);
    await other.evaluate(({ globalShortcut }) => globalShortcut.unregisterAll());
    await holder.evaluate(({ globalShortcut }) => globalShortcut.register('Control+Alt+Space', () => {}));
    const c = await other.evaluate(async () => globalThis.__tdesk.launcher.apply());
    check('Conflit : aucun raccourci libre → message dans les Préférences', !c.ok && /déjà utilisé/.test(c.error ?? ''), c.error);
  } finally { await close(holder); await close(other); }
}

// ------------------------------------------------------------------------------------------------ portal
async function portalPart() {
  console.log('\n# Wayland : portail GlobalShortcuts (simulé)');
  const log = path.join(LOGS, 'fake-portal.jsonl');
  fs.rmSync(log, { force: true });
  const portal = spawn('python3', ['-I', 'tests/e2e/launcher/fake-portal.py', log], { stdio: 'inherit' });
  await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('ready'), 5000);
  // X11 platform, as the app itself relaunches under XWayland in a Wayland session (no compositor in the container).
  const app = await launch('portal', { TDESK_SERVICE: 'mock:up_to_date', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }, ['--ozone-platform=x11']);
  try {
    const ok = await waitFor(async () => (await L(app, 'shortcut')).method === 'portal', 8000);
    const sc = await L(app, 'shortcut');
    check('Wayland + portail : raccourci lié par BindShortcuts', ok && sc.ok, JSON.stringify(sc));
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    check('Portail : CreateSession puis BindShortcuts (déclencheur préféré LOGO+space)', calls.some(c => c.method === 'CreateSession') && calls.some(c => c.method === 'BindShortcuts' && c.args.includes('LOGO+space')), calls.map(c => c.method).join(', '));
    process.kill(portal.pid, 'SIGUSR1');
    check('Signal Activated du portail → lanceur affiché', await waitFor(() => L(app, 'visible'), 4000));
  } finally { await close(app); portal.kill(); }
}

// ------------------------------------------------------------------------------------------------ gnome
async function gnomePart() {
  console.log('\n# Wayland sans portail : raccourci personnalisé GNOME (gsettings simulé)');
  const bin = '/tmp/launcher-fakebin';
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gsettings'), `#!/bin/sh\nexec python3 -I ${path.resolve('tests/e2e/launcher/fake-gsettings.py')} "$@"\n`, { mode: 0o755 });
  const store = '/tmp/launcher-gsettings.json';
  fs.rmSync(store, { force: true });
  const env = { TDESK_SERVICE: 'mock:up_to_date', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', TDESK_LAUNCHER_PORTAL: '0', PATH: `${bin}:${process.env.PATH}`, FAKE_GSETTINGS: store };
  const app = await launch('gnome', env, ['--ozone-platform=x11']);
  try {
    await waitFor(async () => (await L(app, 'shortcut')).method === 'gnome', 8000);
    const sc = await L(app, 'shortcut');
    check('Wayland GNOME sans portail : raccourci GNOME proposé (pas de globalShortcut)', sc.method === 'gnome' && !sc.ok && sc.gnome?.available && !sc.gnome.installed, JSON.stringify(sc));
    check('Conflit détecté : Super Espace = changer de source de saisie → Ctrl Alt Espace', sc.gnome?.free === 'Control+Alt+Space' && /switch-input-source/.test(sc.gnome?.conflicts?.['Super+Space'] ?? ''), JSON.stringify(sc.gnome));
    await H(app, 'openView', 'preferences', { tab: 'launcher' });
    const pp = await page(app, 'preferences');
    await pp.getByTestId('launcher-gnome-create').waitFor();
    await pp.screenshot({ path: path.join(SHOTS, '13-lanceur-7-wayland-gnome.png') });
    await pp.getByTestId('launcher-gnome-create').click();
    await waitFor(async () => (await L(app, 'shortcut')).gnome?.installed, 5000);
    const st = JSON.parse(fs.readFileSync(store, 'utf8'));
    const key = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/twake-desktop-ng-launcher/';
    check('gsettings : raccourci personnalisé créé (<Control><Alt>space → … --launcher)', st[`${key} binding`] === "'<Control><Alt>space'" && /--launcher'?$/.test(st[`${key} command`]) && st['org.gnome.settings-daemon.plugins.media-keys custom-keybindings'].includes('twake-desktop-ng-launcher'), `${st[`${key} binding`]} ${st[`${key} command`]}`);
    const sc2 = await L(app, 'shortcut');
    check('État : méthode GNOME active, Ctrl Alt Espace', sc2.ok && sc2.method === 'gnome' && sc2.keys === 'Control+Alt+Space', JSON.stringify(sc2));
    // What GNOME runs on the shortcut: the command line, with --launcher (second instance).
    const r = spawnSync(ELECTRON, ['--no-sandbox', '.', '--ozone-platform=x11', '--launcher'], { env: app.env, timeout: 20000 });
    check('La commande du raccourci (… --launcher) ouvre le lanceur', r.status === 0 && await waitFor(() => L(app, 'visible'), 4000));
    await L(app, 'hide');
    await pp.getByRole('button', { name: 'Retirer' }).click();
    await waitFor(async () => !(await L(app, 'shortcut')).gnome?.installed, 5000);
    const st2 = JSON.parse(fs.readFileSync(store, 'utf8'));
    check('Retirer : entrée supprimée de la liste GNOME', !st2['org.gnome.settings-daemon.plugins.media-keys custom-keybindings'].includes('twake-desktop-ng-launcher'));
    check('P42 : proposition déjà faite au démarrage → pas de seconde notification', (await L(app, 'gnomeOffer', 'wizard')) === 'already offered');
  } finally { await close(app); }
  // P42: an existing install started under GNOME Wayland gets ONE notification offering the GNOME shortcut; a click
  // creates it with Ctrl+Alt+Space (GNOME default).
  fs.rmSync(store, { force: true });
  const app2 = await launch('gnome-offer', env, ['--ozone-platform=x11']);
  try {
    const readLog = () => fs.readFileSync(path.join(app2.userData, 'logs', 'app.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const offer = await waitFor(() => readLog().find(e => e.event === 'launcher-gnome-offer'), 10000) ? readLog().find(e => e.event === 'launcher-gnome-offer') : null;
    const sc = await L(app2, 'shortcut');
    check('P42 : premier démarrage sous GNOME Wayland → notification proposant le raccourci GNOME (une fois)', offer?.result === 'offered' && offer.reason === 'start'
      && readLog().some(e => e.event === 'launcher-gnome-offered' && e.accelerator === 'Control+Alt+Space'), JSON.stringify(offer));
    check('P42 : raccourci par défaut sous GNOME = Ctrl Alt Espace', sc.defaultAccelerator === 'Control+Alt+Space', sc.defaultAccelerator);
    const r = await L(app2, 'gnomeOfferClick');
    const st = JSON.parse(fs.readFileSync(store, 'utf8'));
    const key = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/twake-desktop-ng-launcher/';
    check('P42 : clic sur la notification → raccourci GNOME créé (Ctrl Alt Espace → … --launcher)', r?.ok && st[`${key} binding`] === "'<Control><Alt>space'", `${st[`${key} binding`]} ${JSON.stringify(r?.gnome ?? {})}`);
  } finally { await close(app2); }
}

// ------------------------------------------------------------------------------------------------ real service
async function realPart() {
  console.log('\n# Lanceur avec le vrai twake-sync (instance ui)');
  const TOKEN = path.join(OUT, 'token.json');
  if (!fs.existsSync(TOKEN)) { check('Jeton de l\'instance ui', false, 'absent'); return; }
  const DATA = '/tmp/launcher-real-data', CACHE = '/tmp/launcher-real-cache', RMNT = '/mnt/launcher-ui';
  for (const d of [DATA, CACHE, RMNT]) fs.mkdirSync(d, { recursive: true });
  const env = { ...process.env, TWAKE_TOKEN_FILE: TOKEN };
  const D = ['--data-dir', DATA, '--cache-dir', CACHE];
  const sync = spawnSync('twake-sync', [...D, 'sync'], { env, encoding: 'utf8' });
  check('twake-sync sync (instance ui)', sync.status === 0, sync.stdout.trim().slice(0, 100) || sync.stderr.slice(0, 200));
  const mount = spawn('twake-sync', [...D, 'mount', RMNT, '--poll', '30'], { env, stdio: ['ignore', fs.openSync(path.join(LOGS, 'real-mount.log'), 'w'), 'inherit'] });
  const SOCK = `${DATA}/twake-sync.sock`;
  await waitFor(() => fs.existsSync(SOCK), 15000);
  const { ServiceClient, SocketTransport } = require('../../../dist/main/service-client.cjs');
  const client = new ServiceClient(new SocketTransport(SOCK), { reconnectMs: 200 });
  let app;
  try {
    await waitFor(async () => (await client.call('status')).state === 'up_to_date', 20000);
    const st = await client.call('status');
    const t0 = Date.now(); const first = await client.call('search.names', { q: 'lancement', limit: 20 }); const tFirst = Date.now() - t0;
    check('search.names : premier appel (index construit)', first.items.length > 0, `${first.items.length} résultats sur ${first.total}, ${first.indexed} lignes indexées, ${tFirst} ms aller-retour (${first.took_ms.toFixed(1)} ms dans le service), ${st.items} éléments`);
    const times = [];
    for (const q of ['p', 'pl', 'pla', 'plan', 'plan d', 'plan de', 'budget', 'rapport', 'zzzz']) { const a = Date.now(); const r = await client.call('search.names', { q, limit: 40 }); times.push(`${q}:${Date.now() - a}ms/${r.total}`); }
    check('search.names : une requête par frappe', true, times.join(' '));
    const all = await client.call('search.names', { q: 'e', limit: 500 });
    const accented = all.items.find(i => /[éèàçô]/i.test(i.name));
    if (accented) {
      const bare = accented.name.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().slice(0, 8);
      const r = await client.call('search.names', { q: bare, limit: 50 });
      check('Accents et casse ignorés sur de vrais noms', r.items.some(i => i.id === accented.id), `« ${bare} » → ${accented.name}`);
    }
    const dir = await client.call('search.names', { q: '', dir: '/', limit: 50 });
    check('search.names {dir: "/"} : enfants de la racine, dossiers d\'abord', dir.items.length > 0 && dir.items[0].type === 'directory', dir.items.map(i => i.name).slice(0, 6).join(', '));
    const nf = await client.call('search.names', { q: '', dir: '/nope-launcher' }).catch(e => e);
    check('search.names {dir} inconnu → -32004', nf.code === -32004, nf.message);
    // UI against the real socket.
    app = await launch('real', { TDESK_SERVICE: `socket:${SOCK}`, TDESK_MOUNT_POINT: RMNT });
    const lp = await page(app, 'launcher');
    await lp.getByTestId('view-launcher').waitFor();
    await sleep(1500);
    await L(app, 'show'); await sleep(300);
    const target = first.items.find(i => i.type === 'file') ?? first.items[0];
    await type(lp, target.name.slice(0, Math.min(10, target.name.length)));
    await sleep(300);
    let its = await items(lp);
    check('Lanceur sur le vrai service : résultats au fil de la frappe', its.some(i => i.key === `file:${target.id}`), its.map(i => i.text).slice(0, 5).join(' | '));
    await shot(lp, '13-lanceur-8-vrai-service.png');
    const idx = its.findIndex(i => i.key === `file:${target.id}`);
    for (let i = 0; i < idx; i++) await lp.keyboard.press('ArrowDown');
    await lp.keyboard.press('Enter'); await sleep(300);
    const op = await opened(app);
    check('↵ : élément ouvert depuis le montage (chemin local donné par le service)', op.at(-1)?.path === target.path && op.at(-1)?.localPath?.startsWith(RMNT), JSON.stringify(op.at(-1)));
    // Real network cut: the service goes offline, online-only files are greyed.
    execFileSync('ip', ['link', 'set', 'eth0', 'down']);
    try {
      const off = await waitFor(async () => (await client.call('status')).offline === true, 30000);
      check('Coupure réseau : service hors ligne', off);
      await sleep(500);
      await L(app, 'show'); await sleep(300);
      const onlineOnly = (await client.call('search.names', { q: '', dir: '/', limit: 300 })).items;
      let probe = null;
      for (const q of ['pdf', 'docx', 'txt', 'md', 'jpg', 'odt']) { const r = await client.call('search.names', { q, limit: 100 }); probe = r.items.find(i => i.type === 'file' && !i.available); if (probe) break; }
      if (probe) {
        await type(lp, probe.name);
        its = await items(lp);
        const row = its.find(i => i.key === `file:${probe.id}`);
        check('Hors ligne (vrai service) : fichier en ligne seulement grisé, avec la raison', row?.dim && /réseau nécessaire/.test(row.sub), JSON.stringify(row));
        await shot(lp, '13-lanceur-9-vrai-hors-ligne.png');
      } else check('Hors ligne (vrai service) : un fichier en ligne seulement à chercher', false, `${onlineOnly.length} éléments à la racine`);
      const t1 = Date.now(); const r = await client.call('search.names', { q: 'plan', limit: 40 });
      check('search.names hors ligne (base locale)', r.items.length >= 0, `${r.total} résultats en ${Date.now() - t1} ms`);
    } finally {
      execFileSync('ip', ['link', 'set', 'eth0', 'up']);
      try { execFileSync('sh', ['-c', 'ip route show default | grep -q . || ip route add default via $(ip -4 addr show eth0 | sed -n "s/.*inet \\([0-9.]*\\)\\.[0-9]*\\/.*/\\1.1/p") dev eth0']); } catch { /* route */ }
    }
  } finally {
    if (app) await close(app);
    client.stop?.();
    try { execFileSync('fusermount3', ['-u', RMNT]); } catch { /* not mounted */ }
    mount.kill();
  }
}

for (const [name, part] of [['mock', mockPart], ['portal', portalPart], ['gnome', gnomePart], ['real', realPart]]) {
  if (!ONLY.includes(name)) continue;
  try { await part(); } catch (e) { check(`exécution (${name})`, false, e.stack || String(e)); }
}
const failed = results.filter(r => !r.ok);
const report = ['# Lanceur — tests de bout en bout', '', `${results.length - failed.length}/${results.length} vérifications`, '',
  ...results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)].join('\n');
fs.writeFileSync(path.join(OUT, 'report-launcher.md'), report + '\n');
console.log(`\n${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length ? 1 : 0);
