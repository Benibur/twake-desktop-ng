// Online <-> local switch e2e: runs INSIDE the tdesk-e2e container (scripts/online-e2e.sh), against the REAL online
// OnlyOffice of the Twake test stack (instance claire). The container's network is really cut (ip link set eth0 down).
// The platform-side actions that must keep working while the container is offline (upload, revision monitor, "other
// client", checks) go through the host-side helper (scripts/online-helper.mjs) via files in /out/rpc.
// Scenarios (args): nodiv div observe xlsx pptx     Env: OFFLINE_S (offline duration, default 75), GRACE_MS (3000)
import { _electron as electron } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || '/out';
const DATA = process.env.DATA || '/data';
const OFFLINE_S = Number(process.env.OFFLINE_S || 75);
const GRACE_MS = Number(process.env.GRACE_MS || 3000);
const only = process.argv.slice(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(4, 13).replace('T', '-');

const SCENARIOS = [
  { tag: 'nodiv', file: 'Plan de lancement.docx', collab: true, offlineS: OFFLINE_S },
  { tag: 'div', file: 'Plan de lancement.docx', div: true, offlineS: OFFLINE_S },
  { tag: 'court', file: 'Plan de lancement.docx', offlineS: 15 }, // short outage: the DS session is still open on return
  { tag: 'xlsx', file: 'Budget 2027.xlsx', offlineS: 20 },
  { tag: 'pptx', file: 'Présentation comité.pptx', offlineS: 20 },
  { tag: 'observe', file: 'Plan de lancement.docx', observe: true, offlineS: 140 },
].filter(s => only.length ? only.includes(s.tag) : !['observe'].includes(s.tag));

const results = [];
let cur = null;
const check = (name, ok, detail = '') => {
  results.push({ scenario: cur, name, ok: !!ok, detail });
  console.log(`${ok ? '  ok  ' : '  FAIL'} [${cur}] ${name}${detail ? ' — ' + detail : ''}`);
};
const metrics = {};

// ---------------------------------------------------------------- host helper RPC
let rpcN = 0;
async function rpc(op, args, timeout = 60000) {
  const id = `${Date.now()}-${++rpcN}`;
  const dir = path.join(OUT, 'rpc');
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
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
let defaultRoute = null;
function cutNetwork() {
  defaultRoute = sh('ip', ['route', 'show', 'default']); // e.g. "default via 172.17.0.1 dev eth0"
  sh('ip', ['link', 'set', 'eth0', 'down']);
  return Date.now();
}
function restoreNetwork() {
  sh('ip', ['link', 'set', 'eth0', 'up']);
  const m = defaultRoute.match(/via (\S+) dev (\S+)/);
  sh('ip', ['route', 'replace', 'default', 'via', m[1], 'dev', m[2]]);
  return Date.now();
}

// ---------------------------------------------------------------- app helpers
const readLog = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const firstEvent = (f, event, pred = () => true, after = 0) => readLog(f).find(e => e.event === event && e.t >= after && pred(e));
async function state(app) {
  return app.evaluate(() => { const S = globalThis.otlSwitch.S;
    return { mode: S.mode, timings: S.timings, ooKeys: S.ooKeys, conflict: S.conflict, lastError: S.lastError, localPath: S.localPath,
      cut: S.cut, R0: S.R0, participants: S.participants }; });
}
async function waitMode(app, modes, timeout) {
  const t = Date.now();
  for (;;) {
    const s = await state(app);
    if ([].concat(modes).includes(s.mode)) return s;
    if (s.mode === 'error') throw new Error('app error: ' + s.lastError);
    if (Date.now() - t > timeout) throw new Error(`timeout waiting for mode ${modes} (mode=${s.mode}, err=${s.lastError})`);
    await sleep(250);
  }
}
const textOf = f => execFileSync('python3', ['-I', '/repo/scripts/ooxml-text.py', f], { encoding: 'utf8', maxBuffer: 256 << 20 });

// Type a marker in the editor of `win` (docx: new paragraph at the end; xlsx: next cell of column A; pptx: title).
async function typeMarker(win, ext, text, { first = false, row = 10 } = {}) {
  const frame = win.frameLocator('iframe[name="frameEditor"]');
  if (ext === 'docx') {
    if (first) { await frame.locator('#editor_sdk').click({ position: { x: 400, y: 300 } }); await win.keyboard.press('Control+End'); }
    await win.keyboard.press('Enter');
    await win.keyboard.type(text, { delay: 15 });
  } else if (ext === 'xlsx') {
    if (first) {
      await frame.locator('#editor_sdk').click({ position: { x: 300, y: 200 } });
      await win.keyboard.press('Control+Home');
      for (let i = 0; i < row; i++) await win.keyboard.press('ArrowDown'); // A11 by default
    }
    await win.keyboard.type(text, { delay: 15 });
    await win.keyboard.press('Enter');
  } else {
    if (first) {
      // Click into the title placeholder of slide 1, then go to the end of its text.
      const box = await frame.locator('#editor_sdk').boundingBox();
      await win.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.42);
      await sleep(400);
      await win.keyboard.press('Control+End');
    }
    await win.keyboard.type(' ' + text, { delay: 15 });
  }
}

// ---------------------------------------------------------------- scenario
async function runScenario(sc) {
  cur = sc.tag;
  const ext = path.extname(sc.file).slice(1);
  const dir = path.join(OUT, sc.tag);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = path.join(dir, 'app.log');
  const M = k => `OTL${k}-${sc.tag}-${Date.now().toString(36)}`;
  const mk = { m1: M(1), m2: M(2), m3: M(3), m4: M(4), m5: M(5), other: M('X') };
  const tl = []; const mark = (name, data = {}) => { const e = { t: Date.now(), name, ...data }; tl.push(e); return e.t; };
  const met = metrics[sc.tag] = {};
  const shot = async (win, name) => { try { await win.screenshot({ path: path.join(dir, name + '.png') }); } catch (e) { console.log('screenshot failed', name, e.message); } };

  // 1. Platform side: fresh copy on claire + revision monitor (from the host).
  const name = `Bascule ${sc.tag} ${stamp}.${ext}`;
  const up = await rpc('upload', { src: path.join(path.resolve(process.env.HOST_DATA || ''), sc.file), name });
  await rpc('monitor', { id: up.id, file: path.join(process.env.HOST_OUT, sc.tag, 'monitor.jsonl') });
  check('copie de test envoyée sur claire', !!up.id, `${name} (${up.id}, rév. ${up.rev})`);

  const t0 = mark('launch');
  const app = await electron.launch({
    executablePath: 'node_modules/electron/dist/electron',
    args: ['--no-sandbox', 'app/switch.cjs'],
    env: { ...process.env, OTL_TOKEN_FILE: '/secrets/token.json', OTL_FILE_ID: up.id, OTL_WORK: path.join(dir, 'work'), OTL_LOG: logFile,
      OTL_GRACE_MS: String(GRACE_MS), OTL_NO_SWITCH: sc.observe ? '1' : '' },
  });
  const out = fs.createWriteStream(path.join(dir, 'stdout.log'));
  app.process().stdout.on('data', d => out.write(d)); app.process().stderr.on('data', d => out.write(d));
  const win = await app.firstWindow();
  try {
    await waitMode(app, 'online', 120000);
    met.openOnlineMs = Date.now() - t0;
    const ready = firstEvent(logFile, 'renderer:editor:documentReady');
    const api = firstEvent(logFile, 'renderer:api-loaded');
    await sleep(2500);
    await shot(win, '1-en-ligne');
    const s1 = await state(app);
    check('ouverture dans l’éditeur en ligne réel (GET /office/:id/open → DS)', !!ready, `${met.openOnlineMs} ms depuis le lancement ; clé ${s1.ooKeys[0]} ; DocsAPI ${api && api.version}`);

    // 2. Collaborative editing: second window on the same document, text typed in one appears in the other; forcesave.
    await typeMarker(win, ext, `Saisie en ligne ${mk.m1}`, { first: true });
    if (sc.collab) {
      const w2p = app.waitForEvent('window');
      const w2 = await app.evaluate(() => globalThis.otlSwitch.openSecondWindow());
      const win2 = await w2p;
      check('2e fenêtre sur la même session (même clé de document)', w2.sameKey, `clé ${w2.key}`);
      await sleep(2000);
      // Live propagation: type in window 1 now that window 2 is open, poll window 2's memory.
      mk.m1c = M('1c');
      await win.bringToFront();
      await typeMarker(win, ext, `Coédition ${mk.m1c}`, { first: true, row: 8 });
      const tp = Date.now(); let seen = null;
      while (Date.now() - tp < 20000) {
        const r = await app.evaluate((_e, a) => globalThis.otlSwitch.extractContains(a.id, a.t), { id: w2.id, t: [mk.m1c] });
        if (r.found[mk.m1c]) { seen = Date.now() - tp; break; }
        await sleep(200);
      }
      met.coeditPropagationMs = seen;
      await sleep(1000);
      await shot(win2, '2-collab-2e-fenetre');
      await shot(win, '2-collab-1re-fenetre');
      check('coédition : le texte tapé dans la fenêtre 1 apparaît dans la fenêtre 2 (session partagée par le DS)', seen !== null, seen !== null ? `visible dans la 2e fenêtre ${seen} ms après la fin de la frappe` : 'non vu en 20 s');
      // Forcesave (Ctrl+S, customization.forcesave of the platform) -> DS callback status 6 -> new version on the platform.
      const revBefore = (await rpc('check', { id: up.id, markers: [] })).rev;
      await win.bringToFront();
      const ts = Date.now();
      await win.keyboard.press('Control+s');
      let saved = null;
      while (Date.now() - ts < 30000) {
        const c = await rpc('check', { id: up.id, markers: [mk.m1] });
        if (c.rev !== revBefore && c.found[mk.m1]) { saved = { ms: Date.now() - ts, ...c }; break; }
        await sleep(1000);
      }
      met.forceSaveMs = saved && saved.ms;
      check('Ctrl+S en ligne : la plateforme enregistre une nouvelle version contenant la saisie', !!saved,
        saved ? `${saved.ms} ms, rév. ${saved.rev}, uploadedBy ${JSON.stringify(saved.uploadedBy)}` : 'pas de nouvelle version en 30 s');
      await win2.close();
      await sleep(4000); // the DS sees the second connection leave
    }

    // 3. Text sent and acknowledged before the cut (M2), text typed JUST before the cut (M3, cut right after the last
    //    key: not yet sent/acknowledged), then an attempt to type after the cut (M3b).
    await typeMarker(win, ext, `Avant coupure ${mk.m2}`);
    await sleep(4000);
    const sBefore = await state(app);
    await typeMarker(win, ext, `Juste avant la coupure ${mk.m3}`);
    const cutAt = cutNetwork(); mark('cut');
    const dsc = readLog(logFile).filter(e => e.event === 'renderer:editor:documentStateChange' && e.t <= cutAt).at(-1);
    check('au moment de la coupure, l’éditeur a des modifications non enregistrées (onDocumentStateChange)', dsc && dsc.data === true,
      `dernier onDocumentStateChange avant la coupure : ${dsc && dsc.data} (+${dsc && cutAt - dsc.t} ms avant)`);
    await sleep(300);
    mk.m3b = M('3b');
    await typeMarker(win, ext, `Après coupure ${mk.m3b}`);
    await sleep(500);
    await shot(win, '3-coupure-1s');
    check('participants dans la session au moment de la coupure', true, `${sBefore.participants}`);

    if (sc.observe) {
      // No switch: watch what the real online editor does without network, then extract from it at the end.
      for (const at of [10, 30, 60, 100, 130]) {
        while (Date.now() - cutAt < at * 1000) await sleep(200);
        await shot(win, `obs-${String(at).padStart(3, '0')}s`);
      }
      const evs = readLog(logFile).filter(e => e.t >= cutAt && /editor-event|renderer:editor:|cut-|probe/.test(e.event));
      fs.writeFileSync(path.join(dir, 'observe-events.json'), JSON.stringify(evs, null, 1));
      check('événements de l’éditeur en ligne après la coupure (voir observe-events.json)', evs.length > 0,
        evs.map(e => `+${((e.t - cutAt) / 1000).toFixed(1)}s ${e.event}${e.name ? ':' + e.name : ''}${e.data && e.data.data !== undefined ? '=' + JSON.stringify(e.data.data) : ''}${e.src ? ':' + e.src : ''}${e.ok !== undefined ? ':' + e.ok : ''}`).join(' ; ').slice(0, 1500));
      const r = await app.evaluate((_e, a) => globalThis.otlSwitch.extractContains(globalThis.otlSwitch.mainWinId(), a), [mk.m2, mk.m3]);
      check(`extraction après ${Math.round((Date.now() - cutAt) / 1000)} s de coupure (éditeur passé en lecture seule)`, r.found[mk.m2] && r.found[mk.m3], JSON.stringify(r));
      const back = restoreNetwork();
      await sleep(20000);
      await shot(win, 'obs-retour-reseau-20s');
      const evs2 = readLog(logFile).filter(e => e.t >= back && /editor-event|renderer:editor:|probe/.test(e.event));
      check('comportement de l’éditeur en ligne au retour du réseau', true, evs2.map(e => `+${((e.t - back) / 1000).toFixed(1)}s ${e.event}${e.name ? ':' + e.name : ''}${e.data && e.data.data !== undefined ? '=' + JSON.stringify(e.data.data) : ''}`).join(' ; ').slice(0, 800) || 'aucun événement');
      return;
    }

    // 4. Switch to the local editor.
    const sLocal = await waitMode(app, 'local', 60000);
    const det = firstEvent(logFile, 'cut-detected', () => true, cutAt);
    const sigs = readLog(logFile).filter(e => e.event === 'cut-signal' && e.t >= cutAt).map(e => `${e.src} +${e.t - cutAt} ms`);
    const ex = firstEvent(logFile, 'extract', () => true, cutAt);
    met.detectMs = det && det.t - cutAt; met.extractMs = sLocal.timings.extractMs; met.x2tMs = sLocal.timings.x2tToOoxmlMs;
    met.localOpenMs = sLocal.timings.localOpenMs; met.switchMs = sLocal.timings.switchMs; met.cutToLocalMs = Date.now() - cutAt;
    met.cutToLocalAppMs = sLocal.timings.cutToLocalMs + (det ? det.t - cutAt : 0);
    check('perte de réseau détectée', !!det, `${met.detectMs} ms après la coupure ; signaux : ${sigs.join(', ')}`);
    check('document extrait de la mémoire de l’éditeur EN LIGNE (cross-origin, processus principal)', ex && ex.origin && ex.origin.startsWith('https://onlyoffice'),
      ex ? `origine ${ex.origin}, ${ex.head}…, ${ex.chars} car., asc_nativeGetFile ${ex.inFrameMs} ms, aller-retour ${ex.totalMs} ms` : 'pas d’extraction');
    await sleep(2000);
    await shot(win, '4-mode-local');
    const localText = textOf(sLocal.localPath);
    check('copie locale (x2t-wasm) : contient la saisie acquittée ET celle tapée juste avant la coupure', localText.includes(mk.m1) && localText.includes(mk.m2) && localText.includes(mk.m3),
      `M1 ${localText.includes(mk.m1)}, M2 ${localText.includes(mk.m2)}, M3 (juste avant la coupure) ${localText.includes(mk.m3)}`);
    check('information : saisie APRÈS la coupure acceptée par l’éditeur en ligne ?', true, localText.includes(mk.m3b) ? 'oui (présente dans la copie locale)' : 'non : l’éditeur bloque la saisie dès qu’il voit la coupure');
    check('rouvert dans l’éditeur local', true, `coupure → éditeur local prêt : ${met.cutToLocalMs} ms (détection ${met.detectMs} + délai de grâce ${GRACE_MS} + bascule ${met.switchMs} ms dont extraction ${met.extractMs}, x2t ${met.x2tMs}, ouverture locale ${met.localOpenMs})`);

    // 5. Offline editing.
    await typeMarker(win, ext, `Hors ligne ${mk.m4}`, { first: true, row: 15 });
    await win.keyboard.press('Control+s');
    await sleep(1500);
    await shot(win, '5-modifie-hors-ligne');
    if (sc.div) {
      // Another client (API as claire) changes the file while we are offline (from the host, which has network).
      await sleep(Math.max(0, cutAt + Math.min(OFFLINE_S, sc.offlineS) * 1000 * 0.8 - Date.now()));
      const o = await rpc('other', { id: up.id, marker: mk.other });
      check('un autre client modifie le fichier pendant la coupure (PUT via l’API)', o.status === 200, JSON.stringify(o));
    }
    while (Date.now() - cutAt < sc.offlineS * 1000) await sleep(250);

    // 6. Network back.
    const backAt = restoreNetwork(); mark('restore');
    if (sc.div) {
      const s = await waitMode(app, 'divergence', 90000);
      const put = firstEvent(logFile, 'put', () => true, backAt);
      const dec = firstEvent(logFile, 'upload-decision', () => true, backAt);
      met.returnDetectMs = (firstEvent(logFile, 'mode', e => e.mode === 'uploading', backAt) || {}).t - backAt;
      met.uploadMs = s.timings.uploadMs;
      check('retour du réseau : PUT If-Match → 412 (fichier modifié ailleurs)', put && put.status === 412, `${JSON.stringify(dec && { R0: dec.R0, current: dec.current, why: dec.why })} ; PUT ${put && put.status} en ${put && put.ms} ms`);
      const re = new RegExp(`^${name.replace(/\.[^.]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(conflit [^ ]+ \\d{4}-\\d{2}-\\d{2}\\)\\.${ext}$`);
      check('copie de conflit envoyée à côté, nom « Nom (conflit Prénom AAAA-MM-JJ).ext »', s.conflict && re.test(s.conflict.name), s.conflict && s.conflict.name);
      await sleep(1000);
      await shot(win, '6-divergence');
      const cc = await rpc('check', { id: s.conflict.id, markers: [mk.m1, mk.m2, mk.m3, mk.m4] });
      const orig = await rpc('check', { id: up.id, markers: [mk.other, mk.m4] });
      check('rien de perdu : la copie de conflit contient toutes nos saisies', Object.values(cc.found).every(Boolean), JSON.stringify(cc.found));
      check('rien de perdu : l’original garde la modification de l’autre client', orig.found[mk.other], JSON.stringify(orig.found));
      // The user chooses to open the collaborative version.
      const to = Date.now();
      await win.click('#action-open-online');
      await waitMode(app, 'online', 90000);
      met.openCollabAfterDivMs = Date.now() - to;
      await sleep(2500);
      await shot(win, '7-version-collaborative');
      check('bouton « Ouvrir la version collaborative » → éditeur en ligne', true, `${met.openCollabAfterDivMs} ms`);
    } else {
      const s = await waitMode(app, 'online', 120000);
      met.returnDetectMs = (firstEvent(logFile, 'mode', e => e.mode === 'uploading', backAt) || {}).t - backAt;
      const dec = firstEvent(logFile, 'upload-decision', () => true, backAt);
      const put = firstEvent(logFile, 'put', () => true, backAt);
      const fsr = firstEvent(logFile, 'force-save-read', () => true, backAt);
      met.uploadMs = s.timings.uploadMs; met.putMs = s.timings.putMs; met.returnOnlineMs = s.timings.returnOnlineMs;
      met.backToOnlineMs = Date.now() - backAt;
      check('retour du réseau détecté', met.returnDetectMs > 0, `${met.returnDetectMs} ms après le rétablissement`);
      check('envoi de la version locale : PUT If-Match → 200 (pas de divergence)', put && put.status === 200,
        `décision ${dec && dec.why} (R0 ${dec && dec.R0}, actuelle ${dec && dec.current}, uploadedBy ${JSON.stringify(dec && dec.uploadedBy)}) ; lecture forçant l’enregistrement ${fsr && fsr.ms} ms ; PUT ${put && put.ms} ms ; envoi total ${met.uploadMs} ms`);
      check('réouverture automatique en collaboratif, nouvelle clé de session', s.ooKeys.length >= 2 && s.ooKeys.at(-1) !== s.ooKeys.at(-2),
        `clés ${s.ooKeys.join(' → ')} ; réouverture ${met.returnOnlineMs} ms ; réseau rétabli → en ligne : ${met.backToOnlineMs} ms`);
      await sleep(2500);
      await shot(win, '6-retour-en-ligne');
      const c = await rpc('check', { id: up.id, markers: [mk.m1, mk.m2, mk.m3, mk.m4] });
      check('la version sur la plateforme contient toutes les saisies (en ligne, coupure, hors ligne)', Object.values(c.found).every(Boolean), `${JSON.stringify(c.found)} rév. ${c.rev}`);
      const r = await app.evaluate((_e, a) => globalThis.otlSwitch.extractContains(globalThis.otlSwitch.mainWinId(), a), [mk.m4]);
      check('l’éditeur en ligne rouvert affiche la version locale', r.found[mk.m4], JSON.stringify(r.found));
      // Still collaborative after the return: edit + forcesave -> new version.
      await typeMarker(win, ext, `Après retour ${mk.m5}`, { first: true, row: 17 });
      await sleep(1500);
      const ts = Date.now();
      await win.keyboard.press('Control+s');
      let saved = null;
      while (Date.now() - ts < 30000) {
        const c2 = await rpc('check', { id: up.id, markers: [mk.m5] });
        if (c2.found[mk.m5]) { saved = { ms: Date.now() - ts, rev: c2.rev }; break; }
        await sleep(1000);
      }
      check('après le retour : édition en ligne + Ctrl+S → nouvelle version', !!saved, saved ? `${saved.ms} ms, rév. ${saved.rev}` : 'pas vue en 30 s');
    }
  } catch (e) {
    check('scénario terminé sans erreur', false, String(e.stack || e).slice(0, 500));
    await shot(win, 'erreur');
    try { if (defaultRoute && !sh('ip', ['route', 'show', 'default'])) restoreNetwork(); } catch {}
  } finally {
    try { if (defaultRoute && !sh('ip', ['route', 'show', 'default'])) restoreNetwork(); } catch {}
    const done = app.close().then(() => true, () => true);
    if (!(await Promise.race([done, sleep(5000).then(() => false)]))) { try { app.process().kill('SIGKILL'); } catch {} }
    out.end();
    await sleep(sc.collab || sc.div ? 15000 : 3000); // let the DS close the last session (final save), visible in the monitor
    await rpc('unmonitor', { id: up.id });
    const files = await rpc('list', { dirId: up.dirId, prefix: name.replace(/\.[^.]+$/, '') });
    check('fichiers dans le dossier après le scénario', true, files.map(f => f.name).join(' | '));
    fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify({ tl, metrics: met, markers: mk }, null, 1));
  }
}

for (const sc of SCENARIOS) await runScenario(sc);

const ok = results.every(r => r.ok);
const md = [`# Bascule en ligne → local → en ligne (OnlyOffice réel de la stack) — ${new Date().toISOString()}`, '',
  `Délai de grâce ${GRACE_MS} ms ; coupure réseau réelle du conteneur (ip link set eth0 down).`, ''];
for (const sc of SCENARIOS) {
  md.push(`## ${sc.tag} (${sc.file}, coupure ${sc.offlineS} s)`, '');
  for (const r of results.filter(r => r.scenario === sc.tag)) md.push(`- ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  md.push('', '```json', JSON.stringify(metrics[sc.tag] || {}), '```', '');
}
md.push(`Résultat : **${ok ? 'tout est vert' : 'échecs'}**`, '');
fs.writeFileSync(path.join(OUT, 'report.md'), md.join('\n'));
console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
