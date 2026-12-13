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
].filter(c => !only.length || only.includes(c.tag));

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const unzipPart = (zip, part) => execFileSync('python3', ['-c', 'import sys,zipfile;sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode("utf8"))', zip, part], { encoding: 'utf8' });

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
    args: ['--no-sandbox', 'app/main.cjs', path.join(DATA, c.file)],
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
  if (!ready) { await app.close(); logStream.end(); continue; }

  const frame = win.frameLocator('iframe[name="frameEditor"]');
  // Type a marker in the document.
  try {
    if (c.tag === 'docx') {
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
      // Presentation: select the first text shape of slide 1 with the API, then type at the end of it.
      await frame.locator('#editor_sdk').click({ position: { x: 600, y: 300 } });
      await sleep(500);
      await win.evaluate(() => {
        const api = window.otlHost.editorApi();
        const slide = api.WordControl.m_oLogicDocument.Slides[0];
        const sp = slide.cSld.spTree.find(s => s.txBody || (s.getDocContent && s.getDocContent()));
        api.WordControl.m_oLogicDocument.SetThumbnailsFocusElement && 0;
        sp.select(slide.graphicObjects, 0);
        slide.graphicObjects.selection.textSelection = sp;
        sp.getDocContent().MoveCursorToEndPos();
        api.WordControl.m_oLogicDocument.Document_UpdateSelectionState();
      });
      await win.keyboard.type(` ${marker}`, { delay: 20 });
    }
  } catch (e) { check(`${c.tag} : saisie`, false, String(e.message).slice(0, 200)); }
  await sleep(1500);
  await win.screenshot({ path: path.join(outDir, '2-modifie.png') });

  // Save 1: Ctrl+S (forcesave -> fake server -> host reads memory -> x2t -> file).
  await win.keyboard.press('Control+s');
  let saved = false;
  try { await win.waitForFunction(() => Number(document.body.dataset.saved || 0) >= 1, null, { timeout: 20000 }); saved = true; } catch {}
  check(`${c.tag} : Ctrl+S déclenche l'enregistrement local`, saved);
  // Save 2: direct API call (what the online -> local switch would do on the online editor).
  let direct;
  try { direct = await win.evaluate(() => window.otlHost.save('direct')); } catch (e) { direct = { error: String(e.message) }; }
  check(`${c.tag} : lecture du document en mémoire (asc_nativeGetFile) + x2t`, !!(direct && direct.bytes), JSON.stringify(direct));
  await sleep(500);
  await win.screenshot({ path: path.join(outDir, '3-enregistre.png') });

  // Verify the saved OOXML.
  if (direct && direct.path) {
    const savedPath = path.join(outDir, path.basename(direct.path));
    try {
      const xml = unzipPart(savedPath, c.part);
      check(`${c.tag} : le fichier enregistré contient la modification`, xml.includes(marker), `${path.basename(savedPath)}:${c.part} ${xml.includes(marker) ? 'contient' : 'ne contient pas'} « ${marker} »`);
      fs.writeFileSync(path.join(outDir, 'saved-part.xml'), xml);
    } catch (e) { check(`${c.tag} : relecture du fichier enregistré`, false, String(e.message).slice(0, 200)); }
  }
  await app.close();
  logStream.end();
  const blocked = fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l.includes('"blocked-network"'));
  check(`${c.tag} : aucune requête réseau sortante`, blocked.length === 0, blocked.slice(0, 3).join(' | ').slice(0, 300));
}

const ok = results.every(r => r.ok);
fs.writeFileSync(`${OUT}/report.md`, `# Spike OnlyOffice local — ${new Date().toISOString()}\n\n` +
  results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`).join('\n') + `\n\nRésultat : **${ok ? 'tout est vert' : 'échecs'}**\n`);
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
