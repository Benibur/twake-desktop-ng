// Spike e2e: runs INSIDE the tdesk-e2e container (scripts/e2e.sh). For each sample document: open it in the
// offline OnlyOffice Electron app, screenshot, type a marker text, save (Ctrl+S then direct API), check that the
// saved OOXML contains the marker. Writes $OUT/report.md, screenshots and app logs.
import { _electron as electron } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const DATA = process.env.DATA || '/data';
const only = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });

const CASES = [
  { file: 'Plan de lancement.docx', part: 'word/document.xml', tag: 'docx' },
  { file: 'Budget 2027.xlsx', part: 'xl/sharedStrings.xml', tag: 'xlsx' },
  { file: 'Présentation comité.pptx', part: 'ppt/slides/slide1.xml', tag: 'pptx' },
  { file: 'Plan de lancement.docx', part: 'word/document.xml', tag: 'coupure' }, // unsent changes + lost connection
  { file: '/repo/out/fixtures/Gros document.docx', part: 'word/document.xml', tag: 'gros' }, // scripts/make-big-docx.py (6000 paragraphs, ~250 pages)
  { file: '/repo/out/fixtures/Avec image.docx', part: 'word/document.xml', tag: 'img', media: true }, // scripts/make-image-docx.py
].filter(c => !only.length || only.includes(c.tag));

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const closeApp = async app => {
  // The editor may hold the window with a beforeunload prompt (unsaved changes): force-quit after a grace delay.
  const done = app.close().then(() => true, () => true);
  if (!(await Promise.race([done, sleep(5000).then(() => false)]))) { try { app.process().kill('SIGKILL'); } catch {} }
};
const unzipPart = (zip, part) => execFileSync('python3', ['-c', 'import sys,zipfile;sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode("utf8"))', zip, part], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });

for (const c of CASES) {
  const marker = `OTL-${c.tag}-${Date.now().toString(36)}`;
  const outDir = path.join(OUT, c.tag);
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, 'app.log');
  fs.writeFileSync(logFile, '');
  const logStream = fs.createWriteStream(path.join(outDir, 'stdout.log'));
  const t0 = Date.now();
  const app = await electron.launch({
    executablePath: 'node_modules/electron/dist/electron',
    args: ['--no-sandbox', 'app/main.cjs', path.resolve(DATA, c.file)],
    env: { ...process.env, OTL_OUT: outDir, OTL_LOG: logFile },
  });
  app.process().stdout.on('data', d => logStream.write(d));
  app.process().stderr.on('data', d => logStream.write(d));
  const win = await app.firstWindow();
  let ready = false;
  try { await win.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 90000 }); ready = true; } catch {}
  const openMs = Date.now() - t0;
  await sleep(3000); // let fonts/rendering settle
  await win.screenshot({ path: path.join(outDir, '1-ouvert.png') });
  check(`${c.tag} : document ouvert hors ligne (onDocumentReady)`, ready, `${openMs} ms depuis le lancement`);
  if (!ready) { await closeApp(app); logStream.end(); continue; }

  const frame = win.frameLocator('iframe[name="frameEditor"]');
  // Type a marker in the document.
  try {
    if (['docx', 'img', 'coupure', 'gros'].includes(c.tag)) {
      await frame.locator('#editor_sdk').click({ position: { x: 400, y: 300 } });
      await win.keyboard.press('Control+End');
      await win.keyboard.press('Enter');
      await win.keyboard.type(`Ajout hors ligne ${marker}`, { delay: 20 });
    } else if (c.tag === 'xlsx') {
      await frame.locator('#editor_sdk').click({ position: { x: 300, y: 200 } });
      await win.keyboard.press('Control+Home');
      for (let i = 0; i < 8; i++) await win.keyboard.press('ArrowDown'); // A9
      await win.keyboard.type(marker, { delay: 20 });
      await win.keyboard.press('Enter');
    } else {
      // Presentation: click into the title text of slide 1 (window coordinates, 1400x900 window), go to line end.
      await win.mouse.click(1000, 421);
      await sleep(500);
      await win.keyboard.press('End');
      await win.keyboard.type(` ${marker}`, { delay: 20 });
    }
    if (c.tag === 'coupure') {
      // Simulates the ONLINE editor losing its network: from now on nothing reaches the "server" (no ack), the user
      // types, then the socket drops. The text exists only in the editor's memory: can we still extract it?
      const ef = win.frame({ name: 'frameEditor' });
      await ef.evaluate(() => window.__otlServer.setBlackhole(true));
      await win.keyboard.press('Enter');
      await win.keyboard.type(`Tapé pendant la coupure ${marker}`, { delay: 20 });
      await sleep(2500); // let sdkjs try to send its changes (they are dropped)
      await ef.evaluate(() => window.__otlServer.dropConnection());
      await sleep(3000);
      const st = await ef.evaluate(() => ({ dropped: window.__otlServer.dropped, acked: window.__otlServer.changes.length }));
      const ackedHasMarker = await ef.evaluate(m => JSON.stringify(window.__otlServer.changes).includes(m.slice(-6)), marker);
      check(`${c.tag} : modifications jamais acquittées par le serveur (simulé)`, st.dropped.length > 0 && !ackedHasMarker, `messages perdus: ${st.dropped.join(',')} ; changements acquittés: ${st.acked}`);
      await win.screenshot({ path: path.join(outDir, '2b-coupure.png') });
    }
    if (c.tag === 'img') {
      // Insert a new image from a local file (editor's own file dialog -> POST /upload handled by the protocol).
      const chooser = win.waitForEvent('filechooser', { timeout: 10000 });
      await win.evaluate(() => { window.otlHost.editorApi().asc_addImage(); });
      await (await chooser).setFiles(path.join(DATA, 'Maquettes/Écran accueil.png'));
      await sleep(2000);
    }
  } catch (e) { check(`${c.tag} : saisie`, false, String(e.message).slice(0, 200)); }
  await sleep(1500);
  await win.screenshot({ path: path.join(outDir, '2-modifie.png') });

  // Save 1: Ctrl+S (forcesave -> fake server -> host reads memory -> x2t -> file). Not for "coupure": the
  // connection is gone, the extraction below is what the switch to local mode would do.
  if (c.tag !== 'coupure') {
    await win.keyboard.press('Control+s');
    let saved = false;
    try { await win.waitForFunction(() => Number(document.body.dataset.saved || 0) >= 1, null, { timeout: 20000 }); saved = true; } catch {}
    check(`${c.tag} : Ctrl+S déclenche l'enregistrement local`, saved);
  }
  // Save 2: direct API call (what the online -> local switch would do on the online editor).
  let direct;
  try { direct = await win.evaluate(() => window.otlHost.save('direct')); } catch (e) { direct = { error: String(e.message) }; }
  check(`${c.tag} : lecture du document en mémoire (asc_nativeGetFile) + x2t`, !!(direct && direct.bytes), JSON.stringify(direct));
  // Same extraction, but from the Electron MAIN process into the editor frame (webFrameMain.executeJavaScript):
  // this path works whatever the frame's origin, i.e. also for the ONLINE editor served by the Document Server.
  const viaMain = await app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    const f = wc.mainFrame.framesInSubtree.find(fr => fr.name === 'frameEditor');
    const r = await f.executeJavaScript('(() => { const a = (window.Asc && Asc.editor) || window.editor; const t = performance.now(); const b = a.asc_nativeGetFile(); return { head: b.slice(0, 20), len: b.length, ms: Math.round(performance.now() - t), origin: location.origin }; })()');
    return r;
  });
  check(`${c.tag} : extraction depuis le processus principal (webFrameMain)`, !!(viaMain && viaMain.len > 0), JSON.stringify(viaMain));
  await sleep(500);
  await win.screenshot({ path: path.join(outDir, '3-enregistre.png') });

  // Verify the saved OOXML.
  if (direct && direct.path) {
    const savedPath = path.join(outDir, path.basename(direct.path));
    try {
      const xml = unzipPart(savedPath, c.part);
      check(`${c.tag} : le fichier enregistré contient la modification`, xml.includes(marker), `${path.basename(savedPath)}:${c.part} ${xml.includes(marker) ? 'contient' : 'ne contient pas'} « ${marker} »`);
      fs.writeFileSync(path.join(outDir, 'saved-part.xml'), xml);
      if (c.media) {
        const names = execFileSync('python3', ['-c', 'import sys,zipfile;print(" ".join(n for n in zipfile.ZipFile(sys.argv[1]).namelist() if "/media/" in n))', savedPath], { encoding: 'utf8' }).trim();
        check(`${c.tag} : image d'origine conservée + image insérée enregistrée`, names.split(' ').filter(Boolean).length >= 2, names || 'aucun media');
      }
    } catch (e) { check(`${c.tag} : relecture du fichier enregistré`, false, String(e.message).slice(0, 200)); }
  }
  await closeApp(app);
  logStream.end();
  const blocked = fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l.includes('"blocked-network"'));
  check(`${c.tag} : aucune requête réseau sortante`, blocked.length === 0, blocked.slice(0, 3).join(' | ').slice(0, 300));
}

const ok = results.every(r => r.ok);
fs.writeFileSync(`${OUT}/report.md`, `# Spike OnlyOffice local — ${new Date().toISOString()}\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') + `\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}**\n`);
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
