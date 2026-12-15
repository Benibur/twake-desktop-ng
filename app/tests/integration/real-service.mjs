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
  const e601 = await client.call('tree.list', { path: '/' }).catch(e => e);
  check('Méthode proposée absente (tree.list) → -32601, gérée par l\'interface', e601.code === -32601, e601.message);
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
  await p.getByTestId('tree-unavailable').waitFor({ timeout: 8000 });
  check('Préférences › Hors ligne : arborescence non fournie par twake-sync → message explicite', true);
  await shot('preferences', '07-service-reel-preferences-hors-ligne.png');
  await p.getByTestId('tab-cache').click();
  const thumb = p.locator('[role="slider"]').first();
  await thumb.focus(); await thumb.press('ArrowLeft');
  await p.getByTestId('cache-msg').waitFor({ timeout: 5000 });
  const msg = await p.getByTestId('cache-msg').textContent();
  check('Préférences › Cache : curseur → settings.set réel', msg.startsWith('Taille maximale du cache'), msg);
  await shot('preferences', '07-service-reel-preferences-cache.png');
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
