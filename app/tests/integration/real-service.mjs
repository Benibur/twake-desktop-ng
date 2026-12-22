// Integration test against the REAL sync service (twake-sync from core/, lot 5), inside tdesk-e2e
// (bin/e2e app-real). Mounts the Drive of the test instance "ui", then:
//  1. drives its JSON-RPC API with the app's TypeScript client (dist/main/service-client.cjs);
//  2. starts the Electron UI on the real socket: Activity window, tray menu over D-Bus, pause from
//     the menu, preferences (cache limit), with screenshots.
import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { ServiceClient, SocketTransport } = require('../../dist/main/service-client.cjs');
const OUT = process.env.OUT || '/out';
const SHOTS = path.join(OUT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
const DATA = '/tmp/real-data', CACHE = '/tmp/real-cache', MNT = '/mnt/twake-ui';
const SOCK = `${DATA}/twake-sync.sock`;
const TOKEN = path.join(OUT, 'token.json');
const tok = JSON.parse(fs.readFileSync(TOKEN, 'utf8'));
const env = { ...process.env, TWAKE_TOKEN_FILE: TOKEN };
const D = ['--data-dir', DATA, '--cache-dir', CACHE];
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); return !!ok; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (pred, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(100); } return false; };
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

for (const d of [DATA, CACHE, MNT]) fs.mkdirSync(d, { recursive: true });
const sync = spawnSync('twake-sync', [...D, 'sync'], { env, encoding: 'utf8' });
check('twake-sync sync (synchro initiale de l\'instance ui)', sync.status === 0, sync.stdout.trim().slice(0, 120) || sync.stderr.slice(0, 200));
const mount = spawn('twake-sync', [...D, 'mount', MNT, '--poll', '30'], { env, stdio: ['ignore', fs.openSync(path.join(OUT, 'mount.log'), 'w'), 'inherit'] });
check('Socket du service créé', await waitFor(() => fs.existsSync(SOCK), 15000), SOCK);

const client = new ServiceClient(new SocketTransport(SOCK), { reconnectMs: 200 });
try {
  check('Socket en mode 600', (fs.statSync(SOCK).mode & 0o777) === 0o600, (fs.statSync(SOCK).mode & 0o777).toString(8));
  await waitFor(async () => (await client.call('status')).state === 'up_to_date', 20000);
  const st = await client.call('status');
  check('status : champs du contrat', st.state === 'up_to_date' && ['pending_ops', 'conflicts', 'offline', 'paused', 'cache_bytes', 'cache_limit_bytes'].every(k => k in st), `state=${st.state} pending=${st.pending_ops} conflicts=${st.conflicts}`);
  const events = [];
  client.on('event', e => events.push(e));
  client.start();
  check('subscribe : flux d\'événements ouvert, état initial reçu', await waitFor(() => client.connected && events.some(e => e.type === 'status')));
  await client.call('pause');
  check('pause → événement status paused + activité « pause »', await waitFor(() => events.some(e => e.type === 'status' && e.status.state === 'paused') && events.some(e => e.type === 'activity' && e.entry.kind === 'pause')));
  await client.call('resume');
  check('resume → activité « resume »', await waitFor(() => events.some(e => e.type === 'activity' && e.entry.kind === 'resume')));
  const act = await client.call('activity', { limit: 5 });
  check('activity : plus récentes d\'abord', act.length >= 2 && act[0].id > act[1].id && act[0].kind === 'resume', act.map(a => a.kind).join(', '));
  const pin = await client.call('pin', { path: '/Projets' });
  check('pin {path: "/Projets"}', pin.pinned === true && pin.path === '/Projets', JSON.stringify(pin));
  check('Préchargement terminé (activité pinned_downloaded)', await waitFor(() => events.some(e => e.type === 'activity' && e.entry.kind === 'pinned_downloaded'), 20000));
  check('unpin', (await client.call('unpin', { path: '/Projets' })).pinned === false);
  const before = (await client.call('settings.get')).cache_limit_bytes;
  const set = await client.call('settings.set', { cache_limit_bytes: 2 * 1024 ** 3 });
  check('settings.set {cache_limit_bytes}', set.cache_limit_bytes === 2 * 1024 ** 3 && 'evicted_files' in set, JSON.stringify(set));
  await client.call('settings.set', { cache_limit_bytes: before });
  check('conflicts.list / ops.list', Array.isArray(await client.call('conflicts.list')) && Array.isArray(await client.call('ops.list')));
  const e404 = await client.call('conflicts.resolve', { id: 999999, choice: 'keep_both' }).catch(e => e);
  check('conflicts.resolve inconnu → -32004', e404.code === -32004, e404.message);
  // ---- additions of the lot 6 integration ----
  const st2 = await client.call('status');
  check('status : last_sync_at, items, db_bytes, quota (scope io.cozy.settings)', st2.last_sync_at > 0 && st2.items > 0 && st2.db_bytes > 0 && st2.quota?.used_bytes > 0,
    JSON.stringify({ last_sync_at: st2.last_sync_at, items: st2.items, db_bytes: st2.db_bytes, quota: st2.quota }));
  const tree = await client.call('tree.list', { path: '/' });
  const proj = tree.find(n => n.path === '/Projets');
  check('tree.list / : dossiers avec taille, has_children, offline_state', !!proj && proj.type === 'directory' && proj.size > 0 && proj.has_children === true && proj.offline_state === 'none',
    JSON.stringify(proj));
  check('tree.list : dossiers seulement par défaut', tree.every(n => n.type === 'directory'), tree.map(n => n.name).join(', '));
  await client.call('pin', { path: '/Projets/Lancement 2027' });
  await waitFor(async () => (await client.call('tree.list', { path: '/Projets' })).find(n => n.name === 'Lancement 2027')?.offline_state === 'up_to_date', 20000);
  const sub = await client.call('tree.list', { path: '/Projets' });
  const l27 = sub.find(n => n.name === 'Lancement 2027');
  check('tree.list après pin : pinned, préchargé (up_to_date)', l27?.pinned === true && l27?.offline_state === 'up_to_date', JSON.stringify(l27));
  const top = (await client.call('tree.list', { path: '/' })).find(n => n.path === '/Projets');
  check('tree.list : parent « en partie » (partially_pinned)', top?.partially_pinned === true, JSON.stringify(top));
  const files = await client.call('tree.list', { path: '/Projets/Lancement 2027', files: true });
  check('tree.list {files: true} : fichiers avec état hors ligne', files.some(n => n.type === 'file' && n.pinned && n.offline_state === 'up_to_date'), files.map(n => `${n.name}:${n.offline_state}`).join(', '));
  const cached = await client.call('cache.list', { limit: 5 });
  check('cache.list : plus gros fichiers en cache (chemin, taille, épinglé)', cached.length > 0 && cached[0].path.startsWith('/Projets/') && typeof cached[0].pinned === 'boolean' && cached[0].size >= (cached[1]?.size ?? 0),
    cached.map(c => `${c.path} ${c.size} ${c.pinned ? 'épinglé' : ''}`).join(' | '));
  const ev = await client.call('cache.evict', { path: '/Projets/Lancement 2027' });
  const after = (await client.call('tree.list', { path: '/Projets' })).find(n => n.name === 'Lancement 2027');
  check('cache.evict {path} (« Libérer de l\'espace ») : désépinglé, contenus supprimés', ev.evicted_files > 0 && after?.pinned === false && after?.offline_state === 'none', `${JSON.stringify(ev)} ${JSON.stringify(after)}`);
  check('activité : evicted', (await client.call('activity', { limit: 3 })).some(a => a.kind === 'evicted'));
  const pz = await client.call('pause', { duration_s: 2 });
  check('pause {duration_s} : paused_until', pz.paused === true && pz.paused_until > Date.now() / 1000, JSON.stringify(pz));
  check('pause temporaire : reprise automatique', await waitFor(async () => (await client.call('status')).paused === false, 6000));
} catch (e) {
  check('API réelle : déroulé', false, String(e.message || e));
} finally { client.stop(); }

// ---- the Electron UI on the real socket ----
const app = await electron.launch({
  executablePath: path.resolve('node_modules/electron/dist/electron'), args: ['--no-sandbox', '.'],
  env: { ...process.env, TDESK_TEST: '1', TDESK_USER_DATA: '/tmp/tdesk-real', TDESK_PASSWORD_STORE: 'gnome-libsecret', TDESK_SERVICE: `socket:${SOCK}`,
    TDESK_OPEN: 'activity', TDESK_TEST_ACCOUNT: JSON.stringify({ url: tok.instance, name: 'Ui', deviceName: 'Twake Desktop NG (e2e)' }) },
});
const shot = async (view, file) => {
  const b = await app.evaluate(({ BrowserWindow }, v) => { const w = BrowserWindow.getAllWindows().find(x => x.webContents.getURL().includes(`view=${v}`)); w.show(); w.focus(); w.moveTop(); return w.getBounds(); }, view);
  await sleep(500);
  sh('import', ['-window', 'root', '-crop', `${b.width}x${b.height + 24}+${b.x}+${Math.max(0, b.y - 24)}`, '+repage', path.join(SHOTS, file)]);
};
const pageOf = async view => { let p; await waitFor(() => (p = app.windows().find(w => w.url().includes(`view=${view}`)))); await p.waitForLoadState('domcontentloaded'); return p; };
const menu = () => JSON.parse(sh('python3', ['tests/e2e/dbusmenu.py', 'layout']));

/** « Modifications refusées » (P26), wiring of the real service's RPCs (a refusal cannot be provoked on instance ui:
 *  the mount itself refuses the names the server would refuse; the revert of each kind is covered by twake-core's
 *  tests, the screen by the e2e against the mock). */
async function refusedOnRealService() {
  const call = (m, prm) => { const r = spawnSync('twake-sync', [...D, 'rpc', m, ...(prm ? [JSON.stringify(prm)] : [])], { encoding: 'utf8' }); return JSON.parse(r.stdout); };
  check('status.failed_ops (vrai service)', call('status').result.failed_ops === 0);
  check('ops.retry (vrai service) : rien à renvoyer', call('ops.retry').result?.retried === 0, JSON.stringify(call('ops.retry')));
  const r = call('ops.revert', { id: 999999 });
  check('ops.revert sur une opération inconnue : -32004 (méthode présente)', r.error?.code === -32004, JSON.stringify(r.error));
  const m = call('ops.revert', {});
  check('ops.revert sans id : -32602', m.error?.code === -32602, JSON.stringify(m.error));
}
try {
  const a = await pageOf('activity');
  await a.getByTestId('status-title').filter({ hasText: 'Votre Drive est à jour' }).waitFor({ timeout: 15000 });
  check('Interface sur le vrai service : « Votre Drive est à jour »', true);
  await a.getByText('Synchronisation reprise').first().waitFor({ timeout: 5000 }).catch(() => {});
  await shot('activity', '07-service-reel-activite.png');
  await sleep(1000);
  check('Menu D-Bus : ligne d\'état du vrai service', menu()[0].label === '✓ Votre Drive est à jour', menu()[0].label);
  sh('python3', ['tests/e2e/dbusmenu.py', 'click', 'Mettre en pause la synchronisation']);
  await a.getByTestId('status-title').filter({ hasText: 'Synchronisation en pause' }).waitFor({ timeout: 8000 });
  check('Pause depuis le menu → twake-sync en pause → fenêtre Activité à jour', true);
  await shot('activity', '07-service-reel-pause.png');
  sh('python3', ['tests/e2e/dbusmenu.py', 'click', 'Reprendre la synchronisation']);
  await a.getByTestId('status-title').filter({ hasText: 'Votre Drive est à jour' }).waitFor({ timeout: 8000 });
  await app.evaluate(() => globalThis.__tdesk.openView('preferences', { tab: 'offline' }));
  const p = await pageOf('preferences');
  await p.getByTestId('folder-tree').waitFor({ timeout: 8000 });
  check('Préférences › Hors ligne : arborescence fournie par twake-sync (tree.list)', await p.locator('[data-path="/Projets"]').isVisible());
  await shot('preferences', '07-service-reel-preferences-hors-ligne.png');
  await p.getByTestId('tab-cache').click();
  const thumb = p.locator('[role="slider"]').first();
  await thumb.focus(); await thumb.press('ArrowLeft');
  await p.getByTestId('cache-msg').waitFor({ timeout: 5000 });
  const msg = await p.getByTestId('cache-msg').textContent();
  check('Préférences › Cache : curseur → settings.set réel', msg.startsWith('Taille maximale du cache'), msg);
  await shot('preferences', '07-service-reel-preferences-cache.png');
  await refusedOnRealService();
} catch (e) {
  check('Interface sur le vrai service : déroulé', false, String(e.message || e).split('\n')[0]);
} finally {
  await app.close().catch(() => {});
  mount.kill('SIGTERM');
  await waitFor(() => !fs.existsSync(SOCK), 10000);
  spawnSync('fusermount3', ['-u', MNT]);
}
check('Démontage : socket supprimé', !fs.existsSync(SOCK));
const ok = results.every(r => r.ok);
fs.writeFileSync(path.join(OUT, 'report-real.md'), `# Rapport — interface + vrai service twake-sync (${new Date().toISOString()})\n\nInstance ${tok.instance}\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') + `\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}** (${results.filter(r => r.ok).length}/${results.length})\n`);
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
