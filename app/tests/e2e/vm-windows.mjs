// Windows checks of Twake Desktop NG in the Windows 11 VM (bin/vm-windows), on the INSTALLED app logged into instance
// winui (bin/deploy-windows, or tests/windows/deploy-dev.sh for the working tree), started with
// --remote-debugging-port=9222 tunnelled to 127.0.0.1:$CDP_PORT. Run from app/ (playwright-core of @playwright/test),
// by bin/deploy-windows (--checks) or alone:
//   ssh -N -L 8248:127.0.0.1:9222 … & CDP_PORT=8248 TDESK_E2E_INSTANCE=winui.cozy.… node tests/e2e/vm-windows.mjs
// Real network cuts: `bin/vm offline windows on|off` (firewall rule in the VM against the platform's addresses).
// Platform side ("another client"): the stack's API with a token of winui (`bin/stack token winui`).
// Scenarios (ONLY=rpc,office,apps):
//   rpc     twake-vfs API parity with twake-sync: tree.list / item.info fields, edit lock (lease, held server change,
//           released with the connection, then applied), cache.keep_fresh (new server version hydrated at once)
//   office  docx of the Twake Drive folder opened OFFLINE in the local editor (x2t shipped), saved; network back →
//           uploaded by twake-vfs; conflict case → conflict copy (local date) made by the service, the window stays
//           on our version (the copy) with the « Modifié par … » banner (F.2)
//   apps    launcher (GET /apps), Drive window on the shared web session (no second login), Drive offline read-only
//           by interception (tree.list / item.info / content of the Twake Drive folder), automatic reload when back
// Output: $OUT (default /tmp/tdesk-vm-windows): results.json, screenshots *.png. Exit code 1 if a check failed.
import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('..');
const CDP = `http://127.0.0.1:${process.env.CDP_PORT || 8248}`;
const INSTANCE = `https://${process.env.TDESK_E2E_INSTANCE || 'winui.cozy.tdesk.dev.sonadresse.com'}`;
const OUT = process.env.OUT || '/tmp/tdesk-vm-windows';
const ONLY = (process.env.ONLY || 'rpc,office,apps').split(',');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STAMP = new Date().toISOString().replace(/[-:]/g, '').slice(4, 13).replace('T', '-');
const FOLDER = `WinCheck-${STAMP}`;

const results = [];
let cur = 'setup';
const check = (name, ok, detail = '') => {
  results.push({ scenario: cur, name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? '  ok  ' : '  FAIL'} [${cur}] ${name}${detail && !ok ? ` — ${String(detail).slice(0, 400)}` : ''}`);
  return !!ok;
};
const waitFor = async (pred, ms = 30000, every = 1000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = await pred(); if (v) return v; } catch { /* retry */ } await sleep(every); }
  return null;
};

// ---------------------------------------------------------------- VM (PowerShell over SSH)
const ps = (script, timeout = 120000) => execFileSync(path.join(ROOT, 'tests/windows/winps'), [script], { encoding: 'utf8', timeout, maxBuffer: 64 << 20 }).replace(/\r/g, '');
const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const VFS = '(Join-Path $env:LOCALAPPDATA "Programs\\twake-desktop-ng\\resources\\bin\\twake-vfs.exe")';
/** One JSON-RPC call to twake-vfs (its own pipe connection: an edit lock taken this way ends with the call). */
function rpc(method, params = {}) {
  const out = ps(`$OutputEncoding = New-Object Text.UTF8Encoding $false; [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(JSON.stringify(params))}')) | & ${VFS} rpc ${method} -`);
  const line = out.split('\n').find(l => l.startsWith('{'));
  const r = JSON.parse(line);
  if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
  return r.result;
}
const DRIVE = 'Join-Path $env:USERPROFILE "Twake Drive"';
const localPath = drivePath => `(${DRIVE}) + "${drivePath.replace(/\//g, '\\')}"`;
const localMd5 = drivePath => ps(`$p = ${localPath(drivePath)}; $b = [IO.File]::ReadAllBytes($p); [Convert]::ToBase64String([Security.Cryptography.MD5]::Create().ComputeHash($b))`).trim();
const localList = drivePath => ps(`Get-ChildItem -Name (${localPath(drivePath)})`).split('\n').map(s => s.trim()).filter(Boolean);
const appLogLines = (n = 600) => ps(`Get-Content -Tail ${n} -Encoding UTF8 "$env:APPDATA\\Twake Desktop NG\\logs\\app.jsonl"`).split('\n').filter(l => l.startsWith('{')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const vmToday = () => ps('Get-Date -Format yyyy-MM-dd').trim();
function offline(on) {
  execFileSync(path.join(ROOT, 'bin/vm'), ['offline', 'windows', on ? 'on' : 'off'], { encoding: 'utf8', timeout: 60000 });
}

// ---------------------------------------------------------------- platform (another client)
const token = JSON.parse(execFileSync(path.join(ROOT, 'bin/stack'), ['token', INSTANCE.replace('https://', '').split('.')[0]], { encoding: 'utf8' })).access_token;
async function api(method, p, body, headers = {}) {
  const r = await fetch(INSTANCE + p, { method, body, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.api+json', ...headers } });
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${await r.text()}`);
  return r.headers.get('content-type')?.includes('json') ? r.json() : Buffer.from(await r.arrayBuffer());
}
const meta = async id => (await api('GET', `/files/${id}`)).data;
const byPath = async p => (await api('GET', `/files/metadata?Path=${encodeURIComponent(p)}`)).data;
const mkdir = async (dirId, name) => (await api('POST', `/files/${dirId}?Type=directory&Name=${encodeURIComponent(name)}`)).data;
const upload = async (dirId, name, bytes, mime) => (await api('POST', `/files/${dirId}?Type=file&Name=${encodeURIComponent(name)}`, bytes, { 'Content-Type': mime })).data;
const put = async (id, bytes, mime) => (await api('PUT', `/files/${id}`, bytes, { 'Content-Type': mime })).data;
const download = id => api('GET', `/files/download/${id}`);
const md5b64 = buf => execFileSync('python3', ['-I', '-c', 'import sys,hashlib,base64; print(base64.b64encode(hashlib.md5(sys.stdin.buffer.read()).digest()).decode())'], { input: buf, encoding: 'utf8' }).trim();
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
function docxAppend(bytes, text) {
  const a = path.join(OUT, 'in.docx'), b = path.join(OUT, 'out.docx');
  fs.writeFileSync(a, bytes);
  execFileSync('python3', ['-I', path.join(ROOT, 'app/tests/e2e/office/docx-append.py'), a, b, text]);
  return fs.readFileSync(b);
}
const docxText = bytes => { const f = path.join(OUT, 't.docx'); fs.writeFileSync(f, bytes); return execFileSync('python3', ['-I', path.join(ROOT, 'app/tests/e2e/office/ooxml-text.py'), f], { encoding: 'utf8', maxBuffer: 64 << 20 }); };

// ---------------------------------------------------------------- app (CDP)
const browser = await chromium.connectOverCDP(CDP);
const pages = () => browser.contexts().flatMap(c => c.pages());
async function uiPage() {
  const p = await waitFor(async () => {
    for (const pg of pages()) { try { if (await pg.evaluate(() => !!window.twake?.action)) return pg; } catch { /* closed */ } }
    return null;
  }, 30000, 500);
  if (!p) throw new Error('no window of the app with the bridge (main window closed?)');
  return p;
}
const action = async a => (await uiPage()).evaluate(x => window.twake.action(x), a);
async function editorPage(namePart, ms = 60000) {
  return waitFor(async () => {
    for (const pg of pages()) {
      if (!pg.url().includes('editor.html')) continue;
      try { if ((await pg.evaluate(() => document.getElementById('title')?.textContent || '')).includes(namePart)) return pg; } catch { /* loading */ }
    }
    return null;
  }, ms, 500);
}
const editorState = pg => pg.evaluate(() => ({ title: document.getElementById('title')?.textContent, mode: document.getElementById('mode-text')?.textContent,
  banner: document.getElementById('banner')?.hidden ? '' : document.getElementById('banner')?.textContent?.replace(/\s+/g, ' ').trim() }));
async function waitMode(pg, re, ms) { return waitFor(async () => { const s = await editorState(pg); return re.test(s.mode || '') ? s : null; }, ms, 500); }
async function typeMarker(pg, text) {
  const frame = pg.frameLocator('iframe[name="frameEditor"]');
  await pg.bringToFront();
  await frame.locator('#editor_sdk').click({ position: { x: 400, y: 300 } });
  await pg.keyboard.press('Control+End');
  await pg.keyboard.press('Enter');
  await pg.keyboard.type(text, { delay: 15 });
}
async function ctrlS(pg, fileName) {
  for (let i = 0; i < 3; i++) {
    const before = appLogLines(300).filter(e => e.event === 'local-save').length;
    await sleep(1500);
    await pg.keyboard.press('Control+s');
    if (await waitFor(() => appLogLines(300).filter(e => e.event === 'local-save').length > before, 10000, 1000)) return true;
  }
  console.log('  (no local-save for', fileName, ')');
  return false;
}
const shot = async (pg, name) => { try { await pg.screenshot({ path: path.join(OUT, `${name}.png`) }); } catch (e) { console.log('  (no screenshot', name, e.message, ')'); } };

// ---------------------------------------------------------------- setup: test folder on the platform
const tpl = await download((await byPath('/Projets/Lancement 2027/Plan de lancement.docx')).id);
const dir = await mkdir('io.cozy.files.root-dir', FOLDER);
const F = {};
for (const [name, bytes, mime] of [['Verrou.txt', Buffer.from('version 1\n'), 'text/plain'], ['Frais.txt', Buffer.from('frais 1\n'), 'text/plain'],
  ['Pas-frais.txt', Buffer.from('pas frais 1\n'), 'text/plain'], ['Hors-ligne.docx', tpl, DOCX], ['Conflit.docx', tpl, DOCX]]) {
  F[name] = await upload(dir.id, name, bytes, mime);
}
console.log(`test folder /${FOLDER} (${dir.id})`);
check('dossier de test visible dans le Twake Drive de la VM', await waitFor(() => rpc('item.info', { path: `/${FOLDER}/Conflit.docx` }).id === F['Conflit.docx'].id, 90000, 2000));
// Contents on this device (hydrated by a read), not pinned: what "keep fresh" and offline opening need.
ps(`foreach ($n in "Verrou.txt","Frais.txt","Pas-frais.txt","Hors-ligne.docx","Conflit.docx") { [void][IO.File]::ReadAllBytes((${localPath(`/${FOLDER}`)}) + "\\" + $n) }`);

try {
  // ================================================================ rpc
  if (ONLY.includes('rpc')) {
    cur = 'rpc';
    const tl = rpc('tree.list', { path: `/${FOLDER}`, files: true });
    const e = tl.find(x => x.name === 'Conflit.docx');
    check('tree.list : dir_id, rev, md5, mime, mtime', e && e.dir_id === dir.id && e.rev === F['Conflit.docx'].meta.rev && e.md5 === F['Conflit.docx'].attributes.md5sum
      && e.mime === DOCX && typeof e.mtime === 'number', JSON.stringify(e));
    const ii = rpc('item.info', { path: `/${FOLDER}/Frais.txt` });
    check('item.info : dir_id, mime, mtime, pinned, available, edit_lock, held_rev, keep_fresh_until',
      ii.dir_id === dir.id && ii.mime === 'text/plain' && typeof ii.mtime === 'number' && ii.pinned === false && ii.available === true
      && 'edit_lock' in ii && ii.held_rev === null && 'keep_fresh_until' in ii, JSON.stringify(ii));
    const ld = rpc('item.info', { path: '/Projets/Lancement 2027/Cahier des charges.pdf' });
    check('item.info : available pour un fichier épinglé', ld.available === true && ld.pinned === true, JSON.stringify(ld));

    // Edit lock on a persistent connection (the editor's): server change held, then applied after edit.end.
    const v = F['Verrou.txt'];
    const lockScript = `$ErrorActionPreference = "Stop"
$name = (Get-Content -Raw "$env:LOCALAPPDATA\\TwakeDesktop\\twake-sync.pipe").Trim() -replace '^\\\\\\\\\\.\\\\pipe\\\\', ''
$c = New-Object IO.Pipes.NamedPipeClientStream(".", $name, [IO.Pipes.PipeDirection]::InOut)
$c.Connect(5000)
$w = New-Object IO.StreamWriter($c, (New-Object Text.UTF8Encoding $false)); $w.AutoFlush = $true
$r = New-Object IO.StreamReader($c, [Text.Encoding]::UTF8)
function call($m, $p) { $w.WriteLine('{"jsonrpc":"2.0","id":1,"method":"' + $m + '","params":' + $p + '}'); $r.ReadLine() }
call "edit.begin" '{"id":"${v.id}","lease_s":120}'
Start-Sleep 25
call "item.info" '{"id":"${v.id}"}'
call "edit.end" '{"id":"${v.id}"}'
$c.Dispose()`;
    fs.writeFileSync(path.join(OUT, 'lock.ps1'), lockScript);
    const lockOut = [];
    const lp = spawn(path.join(ROOT, 'tests/windows/winps'), [], { stdio: ['pipe', 'pipe', 'inherit'] });
    lp.stdout.on('data', d => lockOut.push(String(d)));
    lp.stdin.end(lockScript);
    await sleep(8000);
    const v2 = Buffer.from('version 2 (autre client)\n');
    const vm = await put(v.id, v2, 'text/plain');
    await new Promise(r => lp.on('exit', r));
    const lines = lockOut.join('').split(/\r?\n/).filter(l => l.startsWith('{')).map(l => JSON.parse(l));
    const [begin, info, end] = lines;
    check('edit.begin : verrou pris (bail)', begin?.result?.locked === true && begin.result.lease_s > 100, JSON.stringify(begin));
    check('verrou : changement du serveur retenu (held_rev, fichier non remplacé)', info?.result?.held_rev === vm.meta.rev && info.result.md5 === v.attributes.md5sum
      && info.result.edit_lock, JSON.stringify(info));
    check('edit.end : verrou levé, révision retenue rendue', end?.result?.released === true && end.result.held_rev === vm.meta.rev, JSON.stringify(end));
    check('après edit.end : version du serveur appliquée dans le dossier Twake Drive', await waitFor(() => {
      const i = rpc('item.info', { id: v.id }); return i.rev === vm.meta.rev && i.held_rev === null;
    }, 30000, 2000));
    // A lock taken by a connection that closes is dropped at once.
    rpc('edit.begin', { id: v.id });
    check('verrou levé à la fermeture de la connexion', rpc('item.info', { id: v.id }).edit_lock === null);

    // Keep fresh: the new server version of a marked document is downloaded at once; an unmarked one is not.
    const kf = rpc('cache.keep_fresh', { path: `/${FOLDER}/Frais.txt` });
    check('cache.keep_fresh : marque posée', kf.until > Date.now() / 1000 + 6 * 86400, JSON.stringify(kf));
    const fr = await put(F['Frais.txt'].id, Buffer.from('frais 2 (Document Server)\n'), 'text/plain');
    const pf = await put(F['Pas-frais.txt'].id, Buffer.from('pas frais 2\n'), 'text/plain');
    const fresh = await waitFor(() => { const i = rpc('item.info', { id: fr.id }); return i.rev === fr.meta.rev && i.available ? i : null; }, 60000, 2000);
    check('garder à jour : nouvelle version téléchargée aussitôt (available, état cached)', fresh && fresh.state === 'cached', JSON.stringify(fresh));
    const notFresh = await waitFor(() => { const i = rpc('item.info', { id: pf.id }); return i.rev === pf.meta.rev ? i : null; }, 60000, 2000);
    check('sans la marque : nouvelle version laissée en ligne', notFresh && notFresh.available === false, JSON.stringify(notFresh));
    check('cache.evict retire la marque', rpc('cache.evict', { id: fr.id }) && rpc('item.info', { id: fr.id }).keep_fresh_until === null);
  }

  // ================================================================ office
  if (ONLY.includes('office')) {
    cur = 'office';
    check('x2t livré avec l\'application (resources\\x2t)', ps('Test-Path (Join-Path $env:LOCALAPPDATA "Programs\\twake-desktop-ng\\resources\\x2t\\x2t.wasm")').includes('True'));
    // Editors of the platform cached (needed offline): an online open reveals the server, prefetch in the background.
    await action({ type: 'open-path', path: `/${FOLDER}/Hors-ligne.docx` });
    let ed = await editorPage('Hors-ligne', 60000);
    check('docx ouvert en ligne (collaboratif)', ed && await waitMode(ed, /Collaboratif/, 90000), ed && JSON.stringify(await editorState(ed)));
    const prefetched = await waitFor(() => appLogLines(2000).some(e => e.event === 'prefetch-done' || (e.event === 'prefetch-start' && false)), 240000, 5000);
    check('éditeurs de la plateforme en cache (préchargement terminé)', prefetched);
    await ed?.evaluate(() => window.close()).catch(() => {}); // a real window close (page.close() leaves the session)
    await sleep(3000);

    offline(true);
    const t0 = Date.now();
    check('service hors ligne (coupure réelle)', await waitFor(() => rpc('status').offline, 90000, 2000), `${Date.now() - t0} ms`);
    check('application hors ligne (sonde Office)', await waitFor(() => { const l = appLogLines(400).filter(e => e.event === 'office-network'); return l.at(-1)?.online === false; }, 60000, 2000));

    const markA = `WINOFF-${STAMP}`, markB = `WINCONF-${STAMP}`;
    await action({ type: 'open-path', path: `/${FOLDER}/Hors-ligne.docx` });
    const eA = await editorPage('Hors-ligne', 60000);
    check('docx ouvert hors ligne dans l\'éditeur local', eA && await waitMode(eA, /Local/, 90000), eA && JSON.stringify(await editorState(eA)));
    check('verrou d\'édition pris par l\'éditeur (twake-vfs edit.begin)', rpc('item.info', { path: `/${FOLDER}/Hors-ligne.docx` }).edit_lock !== null);
    await typeMarker(eA, markA);
    check('Ctrl+S hors ligne', await ctrlS(eA, 'Hors-ligne.docx'));
    const iA = await waitFor(() => { const i = rpc('item.info', { path: `/${FOLDER}/Hors-ligne.docx` }); return i.state === 'pending' ? i : null; }, 30000, 2000);
    check('enregistré dans le dossier Twake Drive, en attente d\'envoi', iA, JSON.stringify(rpc('item.info', { path: `/${FOLDER}/Hors-ligne.docx` })));
    await shot(eA, 'w01-office-hors-ligne');

    await action({ type: 'open-path', path: `/${FOLDER}/Conflit.docx` });
    const eB = await editorPage('Conflit', 60000);
    check('2e docx ouvert hors ligne', eB && await waitMode(eB, /Local/, 90000));
    await typeMarker(eB, markB);
    check('Ctrl+S hors ligne (2e docx)', await ctrlS(eB, 'Conflit.docx'));
    // Meanwhile another client changes Conflit.docx on the platform.
    const theirs = docxAppend(tpl, `AUTRE-${STAMP}`);
    const tm = await put(F['Conflit.docx'].id, theirs, DOCX);

    const today = vmToday();
    offline(false);
    const tBack = Date.now();
    check('service de retour en ligne', await waitFor(() => !rpc('status').offline, 90000, 2000));
    // No conflict: uploaded once by the service, the window goes back to collaborative.
    const upA = await waitFor(async () => { const m = await meta(F['Hors-ligne.docx'].id); return m.attributes.md5sum === localMd5(`/${FOLDER}/Hors-ligne.docx`) && m.meta.rev !== F['Hors-ligne.docx'].meta.rev ? m : null; }, 180000, 3000);
    check('sans conflit : version envoyée par le service', upA, `${Date.now() - tBack} ms`);
    check('sans conflit : contenu envoyé = notre modification', upA && docxText(await download(F['Hors-ligne.docx'].id)).includes(markA));
    check('sans conflit : retour en mode collaboratif', eA && await waitMode(eA, /Collaboratif/, 120000), eA && JSON.stringify(await editorState(eA)));

    // Conflict: our version → « Conflit (conflit <qui> <date locale>).docx », original = the other client's version.
    const copyName = await waitFor(() => localList(`/${FOLDER}`).find(n => n.startsWith('Conflit (conflit ') && n.endsWith('.docx')), 180000, 3000);
    check('conflit : copie de conflit créée par le service dans le dossier Twake Drive', copyName, localList(`/${FOLDER}`).join(' | '));
    check('conflit : date locale dans le nom de la copie', copyName && copyName.includes(today), `${copyName} / ${today}`);
    const copy = copyName && await waitFor(async () => { try { return await byPath(`/${FOLDER}/${copyName}`); } catch { return null; } }, 120000, 3000);
    check('conflit : copie envoyée sur la plateforme, avec notre version', copy && docxText(await download(copy.id)).includes(markB));
    const orig = await meta(F['Conflit.docx'].id);
    check('conflit : original = version de l\'autre client (rien d\'écrasé)', orig.meta.rev === tm.meta.rev && orig.attributes.md5sum === md5b64(theirs));
    check('conflit : original dans le dossier Twake Drive = version du serveur', await waitFor(() => rpc('item.info', { path: `/${FOLDER}/Conflit.docx` }).md5 === md5b64(theirs), 60000, 2000));
    const sB = await waitFor(async () => { const s = await editorState(eB); return /conflit/.test(s.title || '') && /Modifié par/.test(s.banner || '') ? s : null; }, 180000, 2000);
    check('conflit : la fenêtre reste sur notre version (la copie) avec le bandeau « Modifié par … »', sB, eB && JSON.stringify(await editorState(eB)));
    if (eB) await shot(eB, 'w02-office-conflit-copie');
    const sB2 = eB && await waitMode(eB, /Collaboratif/, 120000);
    check('conflit : copie rouverte en collaboratif', sB2, eB && JSON.stringify(await editorState(eB)));
    check('aucun envoi en double (service : rien en attente, aucun envoi parqué)', await waitFor(() => { const s = rpc('status'); return s.pending_ops === 0 && s.parked_ops === 0; }, 60000, 2000));
    for (const p of [eA, eB]) await p?.evaluate(() => window.close()).catch(() => {});
  }

  // ================================================================ apps
  if (ONLY.includes('apps')) {
    cur = 'apps';
    const apps = await (await uiPage()).evaluate(() => window.twake.apps());
    const list = Array.isArray(apps) ? apps : apps?.apps ?? [];
    check('lanceur : applications installées de l\'espace (GET /apps)', list.some(a => a.slug === 'drive'), JSON.stringify(apps).slice(0, 300));
    await action({ type: 'open-app', slug: 'drive' });
    const host = INSTANCE.replace('https://', '').replace(/^([^.]+)\./, '$1-drive.');
    const drive = await waitFor(() => pages().find(p => p.url().includes(host)), 30000, 500);
    check('fenêtre Drive ouverte', drive);
    const loaded = drive && await waitFor(async () => !drive.url().includes('/auth/login') && (await drive.content()).includes('Projets'), 60000, 1000);
    check('session web partagée : Drive affiché sans seconde connexion', loaded, drive?.url());
    if (drive) await shot(drive, 'w03-drive-en-ligne');
    // Visit the test folder online (shell and documents kept), then cut the network.
    if (drive) { await drive.goto(`https://${host}/#/folder/${dir.id}`); await waitFor(async () => (await drive.content()).includes('Hors-ligne'), 30000, 1000); }
    offline(true);
    check('service hors ligne', await waitFor(() => rpc('status').offline, 90000, 2000));
    if (drive) {
      await sleep(3000);
      await drive.reload().catch(() => {});
      const off = await waitFor(async () => { const c = await drive.content(); return c.includes('Hors-ligne') && c.includes('Conflit') ? c : null; }, 60000, 1000);
      check('Drive hors ligne : dossier listé depuis le service (tree.list)', off);
      await shot(drive, 'w04-drive-hors-ligne');
      await drive.goto(`https://${host}/#/folder/io.cozy.files.root-dir`).catch(() => {});
      check('Drive hors ligne : racine listée', await waitFor(async () => (await drive.content()).includes(FOLDER), 60000, 1000));
      // Requests the Drive page makes to the space are answered locally: item.info, contents of the folder.
      const r = await drive.evaluate(async ([inst, pdfPath, nf]) => {
        const j = async u => { const x = await fetch(u, { credentials: 'include' }); return { status: x.status, body: x.status === 200 ? await x.json() : null }; };
        const md = await j(`${inst}/files/metadata?Path=${encodeURIComponent(pdfPath)}`);
        const id = md.body?.data?.id;
        const c = id ? await fetch(`${inst}/files/download/${id}`, { credentials: 'include' }) : null;
        const n = await fetch(`${inst}/files/download/${nf}`, { credentials: 'include' });
        return { meta: md.status, dirId: md.body?.data?.attributes?.dir_id, content: c?.status, size: c ? (await c.arrayBuffer()).byteLength : 0, notAvail: n.status };
      }, [INSTANCE, '/Projets/Lancement 2027/Cahier des charges.pdf', F['Pas-frais.txt']?.id ?? 'none']);
      check('Drive hors ligne : métadonnées depuis item.info (dir_id)', r.meta === 200 && !!r.dirId, JSON.stringify(r));
      check('Drive hors ligne : contenu d\'un fichier disponible lu dans le dossier Twake Drive', r.content === 200 && r.size > 0, JSON.stringify(r));
      check('Drive hors ligne : fichier non disponible refusé tout de suite (503)', r.notAvail === 503, JSON.stringify(r));
      const refused = await drive.evaluate(async inst => (await fetch(`${inst}/files/io.cozy.files.root-dir?Type=directory&Name=x`, { method: 'POST', credentials: 'include' })).status, INSTANCE);
      check('Drive hors ligne : écriture refusée (503)', refused === 503);
    }
    const reloads = () => appLogLines(1000).filter(e => e.event === 'apps-reload-after-network').length;
    const before = reloads();
    offline(false);
    check('retour du réseau : fenêtre Drive rechargée', await waitFor(() => reloads() > before, 90000, 2000));
  }
} catch (e) {
  check('exécution sans exception', false, e.stack || e);
} finally {
  try { offline(false); } catch { /* best effort */ }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ folder: FOLDER, results }, null, 2));
  await browser.close().catch(() => {});
}
const failed = results.filter(r => !r.ok).length;
console.log(`== ${results.length - failed} ok, ${failed} failed (${OUT}/results.json)`);
process.exit(failed ? 1 : 0);
