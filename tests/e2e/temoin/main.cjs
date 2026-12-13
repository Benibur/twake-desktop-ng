// "Témoin" Electron app: proves the e2e harness works (window, tray, network state, logs).
// Not product code. Polls the test platform's /version and shows En ligne / Hors ligne.
const { app, BrowserWindow, Tray, Menu, nativeImage } = require('electron');
const fs = require('fs'); const path = require('path');
const LOG = process.env.TDESK_LOG || '/tmp/temoin.jsonl';
const URL = process.env.TDESK_PROBE_URL || 'https://alice.cozy.tdesk.dev.sonadresse.com/version';
const log = (event, data = {}) => fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), component: 'temoin', event, ...data }) + '\n');
let win, tray, online = null;

function icon(color) {
  // 16x16 solid PNG generated in memory (no asset files needed).
  const size = 16, buf = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) buf.set(color, i * 4);
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

async function probe() {
  let ok = false;
  try { const r = await fetch(URL, { signal: AbortSignal.timeout(3000) }); ok = r.ok; } catch (e) { ok = false; }
  if (ok !== online) {
    online = ok; log('network', { online });
    win.webContents.executeJavaScript(`document.getElementById('state').textContent = ${JSON.stringify(ok ? 'En ligne' : 'Hors ligne')}; document.body.dataset.online = '${ok}'`);
    tray.setImage(icon(ok ? [41, 126, 242, 255] : [123, 132, 148, 255]));
    tray.setToolTip(ok ? 'Twake Desktop NG (témoin) — en ligne' : 'Twake Desktop NG (témoin) — hors ligne');
  }
}

app.whenReady().then(() => {
  log('start', { electron: process.versions.electron, probe: URL });
  win = new BrowserWindow({ width: 520, height: 300, title: 'Twake Desktop NG — témoin' });
  win.loadFile(path.join(__dirname, 'index.html'));
  tray = new Tray(icon([123, 132, 148, 255]));
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Témoin Twake Desktop NG', enabled: false }, { label: 'Quitter', click: () => app.quit() }]));
  log('tray-created');
  win.webContents.once('did-finish-load', () => { probe(); setInterval(probe, 1000); });
});
app.on('window-all-closed', () => app.quit());
