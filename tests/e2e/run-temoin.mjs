// E2E harness self-test with the "témoin" Electron app. Runs INSIDE the tdesk-e2e container (bin/e2e temoin).
// Checks: window + screenshot, tray registered (StatusNotifierItem), FUSE mount, network cut and recovery,
// structured logs. Writes /out/report.md + screenshots + logs.
import { _electron as electron } from 'playwright-core';
import { execSync } from 'child_process';
import fs from 'fs';
const OUT = process.env.OUT || '/out';
fs.mkdirSync(OUT, { recursive: true });
const LOG = `${OUT}/temoin.jsonl`; fs.writeFileSync(LOG, '');
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const sh = cmd => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const shot = name => { try { sh(`import -window root ${OUT}/${name}`); } catch {} };

// FUSE: mount a squashfs image with squashfuse and read a file through it.
try {
  sh('rm -rf /tmp/fsrc /tmp/fmnt && mkdir -p /tmp/fsrc /tmp/fmnt && echo "contenu via FUSE" > /tmp/fsrc/test.txt && mksquashfs /tmp/fsrc /tmp/f.sqfs -noappend -quiet');
  sh('squashfuse /tmp/f.sqfs /tmp/fmnt');
  const txt = sh('cat /tmp/fmnt/test.txt'); const mounts = sh('grep -c fuse /proc/mounts || true');
  check('FUSE : montage et lecture', txt === 'contenu via FUSE', `fuse mounts: ${mounts}`);
  sh('fusermount3 -u /tmp/fmnt');
} catch (e) { check('FUSE : montage et lecture', false, String(e.stderr || e.message).slice(0, 200)); }

const app = await electron.launch({
  executablePath: 'node_modules/electron/dist/electron',
  args: ['--no-sandbox', 'temoin'],
  env: { ...process.env, TDESK_LOG: LOG },
});
const win = await app.firstWindow();
await win.waitForLoadState('domcontentloaded');

const waitState = async (want, ms) => {
  try { await win.waitForFunction(w => document.body.dataset.online === w, want, { timeout: ms }); return true; } catch { return false; }
};
check('Fenêtre ouverte', (await win.title()).includes('témoin'), await win.title());
check('En ligne (stack de test joignable)', await waitState('true', 15000));
await win.screenshot({ path: `${OUT}/1-fenetre-en-ligne.png` }); shot('1-ecran.png');

// Tray: Electron registers a StatusNotifierItem with our watcher.
let items = '';
try { items = sh("dbus-send --session --print-reply --dest=org.kde.StatusNotifierWatcher /StatusNotifierWatcher org.freedesktop.DBus.Properties.Get string:org.kde.StatusNotifierWatcher string:RegisteredStatusNotifierItems"); } catch (e) { items = String(e.message); }
check('Icône de barre système enregistrée (SNI)', /string "/.test(items), (items.match(/string "[^"]+"/g) || []).join(' '));

// Network cut: link down -> app must switch to offline; link up -> back online.
const defaultRoute = sh('ip -4 route show default');   // removed by "link down": restore it afterwards
sh('ip link set eth0 down');
check('Coupure réseau détectée (Hors ligne)', await waitState('false', 15000));
await win.screenshot({ path: `${OUT}/2-fenetre-hors-ligne.png` });
sh('ip link set eth0 up'); sh(`ip route replace ${defaultRoute}`);
const back = await waitState('true', 30000);
check('Retour du réseau détecté (En ligne)', back, back ? '' : sh('ip -4 route; ip -4 addr show eth0 | head -3'));
await win.screenshot({ path: `${OUT}/3-fenetre-retour.png` });
await app.close();

const events = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
check('Journaux structurés (JSON)', events.some(e => e.event === 'start') && events.filter(e => e.event === 'network').length >= 3, `${events.length} événements`);

const ok = results.every(r => r.ok);
fs.writeFileSync(`${OUT}/report.md`, `# Rapport e2e — témoin (${new Date().toISOString()})\n\n` +
  `Image tdesk-e2e (Ubuntu 22.04), Electron ${events.find(e => e.event === 'start')?.electron}\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') +
  `\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}**\n`);
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
