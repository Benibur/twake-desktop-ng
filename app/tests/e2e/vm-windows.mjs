// Windows checks of Twake Desktop NG in the Windows 11 VM (bin/vm-windows), on the INSTALLED app logged into instance
// winui (bin/deploy-windows, or tests/windows/deploy-dev.sh for the working tree), started with
// --remote-debugging-port=9222 tunnelled to 127.0.0.1:$CDP_PORT. Run from app/ (playwright-core of @playwright/test),
// by bin/deploy-windows (--checks) or alone:
//   ssh -N -L 8248:127.0.0.1:9222 … & CDP_PORT=8248 TDESK_E2E_INSTANCE=winui.cozy.… node tests/e2e/vm-windows.mjs
// Real network cuts: `bin/vm offline windows on|off` (firewall rule in the VM against the platform's addresses).
// Platform side ("another client"): the stack's API with a token of winui (`bin/stack token winui`).
// Scenarios (ONLY=rpc,office,switch,formats,lock,crash,apps,writes,revert,search; default: all, in this order):
//   rpc     twake-vfs API parity with twake-sync: tree.list / item.info fields, edit lock (lease, held server change,
//           released with the connection, then applied), cache.keep_fresh (new server version hydrated at once)
//   office  docx of the Twake Drive folder opened OFFLINE in the local editor (x2t shipped), saved; network back →
//           uploaded by twake-vfs; conflict case → conflict copy (local date) made by the service, the window stays
//           on our version (the copy) with the « Modifié par … » banner (F.2)
//   switch  docx opened online (collaborative), typed, network cut IN THE MIDDLE of the edit → switch to the local
//           editor (document extracted from the online editor's memory), typed, Ctrl+S (private journal, not the
//           Twake Drive folder); network back → our version uploaded once, back to collaborative, no conflict copy
//   formats xlsx and pptx opened offline, typed, Ctrl+S → Twake Drive folder (pending); network back → uploaded by
//           the service (content = ours), back to collaborative
//   lock    preference « Édition collaborative » off (officeCollaborative=false): opened in local mode while online,
//           edit lock; Ctrl+S → uploaded by the service; another client changes the document → held (not replaced
//           under the editor); next Ctrl+S → conflict copy of OUR version by the service, original = theirs, the
//           window goes on with the copy (« Modifié par … pendant que vous l'éditiez »), next save into the copy
//   crash   offline edit, the app is killed (Stop-Process) before any Ctrl+S; restart → « Récupérer » (clicked through
//           UI Automation in the interactive session) → document recovered from the journal; network back → sent
//   apps    launcher (GET /apps), Drive window on the shared web session (no second login), Drive offline read-only
//           by interception (tree.list / item.info / content of the Twake Drive folder), automatic reload when back
//   writes  Drive window offline writes from Drive's OWN interface (real clicks through CDP): new folder, upload,
//           rename, move, trash a file and a non-empty folder → done in the Cloud Files folder (twake-vfs queue);
//           cold reload offline shows the new state; network back → server == expected, same ids, no duplicates
//   revert  « Annuler la modification » (ops.revert, P46): changes the server refuses for good (a name of 400 bytes in
//           UTF-8, allowed by NTFS: 422) — a local rename → name back on disk, server untouched; a new local file →
//           moved into « Récupérés » on disk with its content; `revertible` in ops.list
//   search  local full-text index of twake-vfs (ADR 028, 032): search.status (extraction in AppContainer + job), a
//           hydrated txt and docx found by a word of their text (extracted in the AppContainer), a placeholder never
//           hydrated not read (no recall), the launcher's « Dans le contenu » with the highlighted word, the Drive
//           window offline answering POST /files/search from the index
// Output: $OUT (default /tmp/tdesk-vm-windows): results.json, screenshots *.png. Exit code 1 if a check failed.
import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('..');
const CDP = `http://127.0.0.1:${process.env.CDP_PORT || 8248}`;
const INSTANCE = `https://${process.env.TDESK_E2E_INSTANCE || 'winui.cozy.tdesk.dev.sonadresse.com'}`;
const OUT = process.env.OUT || '/tmp/tdesk-vm-windows';
const ALL = ['rpc', 'office', 'switch', 'formats', 'lock', 'crash', 'apps', 'writes', 'revert', 'search'];
const ONLY = (process.env.ONLY || ALL.join(',')).split(',').filter(Boolean);
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STAMP = new Date().toISOString().replace(/[-:]/g, '').slice(4, 13).replace('T', '-');
const FOLDER = `WinCheck-${STAMP}`;
/** Document of the crash scenario: a name of its own (the recovery dialog names the document). */
const CRASH = `Plantage-${STAMP}.docx`;

const results = [];
const metrics = {};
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
/** PowerShell script run in tdesk's interactive session (UI Automation, desktop): tests/windows/insession.sh. */
function inSession(script, timeoutS = 90) {
  const f = path.join(OUT, `insession-${Date.now()}.ps1`);
  fs.writeFileSync(f, '﻿' + script); // BOM: Windows PowerShell 5.1 reads a script without one as ANSI
  try { return execFileSync(path.join(ROOT, 'tests/windows/insession.sh'), [f, String(timeoutS)], { encoding: 'utf8', timeout: (timeoutS + 60) * 1000 }).replace(/\r/g, ''); }
  finally { fs.rmSync(f, { force: true }); }
}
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
const localBytes = drivePath => Buffer.from(ps(`$p = ${localPath(drivePath)}; [Convert]::ToBase64String([IO.File]::ReadAllBytes($p))`).trim(), 'base64');
const localList = drivePath => ps(`Get-ChildItem -Force -Name (${localPath(drivePath)})`).split('\n').map(s => s.trim()).filter(Boolean);
const localExists = drivePath => ps(`Test-Path -LiteralPath (${localPath(drivePath)})`).includes('True');
const appLogLines = (n = 600) => ps(`Get-Content -Tail ${n} -Encoding UTF8 "$env:APPDATA\\Twake Desktop NG\\logs\\app.jsonl"`).split('\n').filter(l => l.startsWith('{')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const vmToday = () => ps('Get-Date -Format yyyy-MM-dd').trim();
/** Now in the VM, as the app log writes it (UTC ISO): filters the log lines of the current step. */
const vmNowIso = () => ps('(Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")').trim();
function offline(on) {
  execFileSync(path.join(ROOT, 'bin/vm'), ['offline', 'windows', on ? 'on' : 'off'], { encoding: 'utf8', timeout: 60000 });
}
async function goOffline() {
  offline(true);
  const t0 = Date.now();
  const svc = await waitFor(() => rpc('status').offline, 90000, 2000);
  const app = await waitFor(() => appLogLines(400).filter(e => e.event === 'office-network').at(-1)?.online === false, 60000, 2000);
  return { svc, app, ms: Date.now() - t0 };
}
async function goOnline() {
  offline(false);
  return waitFor(() => !rpc('status').offline, 90000, 2000);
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
/** Children of a folder on the platform (all pages). */
async function children(dirId) {
  const out = [];
  let next = `/files/${dirId}?page[limit]=100`;
  while (next) {
    const r = await api('GET', next);
    for (const c of r.included ?? []) out.push({ id: c.id, name: c.attributes.name, type: c.attributes.type, md5: c.attributes.md5sum, trashed: c.attributes.trashed });
    next = r.links?.next ? r.links.next.replace(INSTANCE, '') : null;
  }
  return out;
}
const md5b64 = buf => crypto.createHash('md5').update(buf).digest('base64');
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
function docxAppend(bytes, text) {
  const a = path.join(OUT, 'in.docx'), b = path.join(OUT, 'out.docx');
  fs.writeFileSync(a, bytes);
  execFileSync('python3', ['-I', path.join(ROOT, 'app/tests/e2e/office/docx-append.py'), a, b, text]);
  return fs.readFileSync(b);
}
/** Visible text of an OOXML document (docx, xlsx, pptx). */
const ooxmlText = bytes => { const f = path.join(OUT, 't.ooxml'); fs.writeFileSync(f, bytes); return execFileSync('python3', ['-I', path.join(ROOT, 'app/tests/e2e/office/ooxml-text.py'), f], { encoding: 'utf8', maxBuffer: 64 << 20 }); };
const serverHas = async (id, marks) => { const t = ooxmlText(await download(id)); return Object.fromEntries(marks.map(m => [m, t.includes(m)])); };

// ---------------------------------------------------------------- app (CDP)
let browser = await chromium.connectOverCDP(CDP);
/** After an app restart: new DevTools endpoint (`url`: another tunnelled port, see scCrash). */
async function reconnect(url = CDP, ms = 90000) {
  await browser?.close().catch(() => {});
  browser = await waitFor(async () => chromium.connectOverCDP(url, { timeout: 10000 }), ms, 2000);
  if (!browser) throw new Error(`no DevTools endpoint at ${url} after the restart of the app`);
}
/** Starts the installed app in tdesk's interactive session (scheduled task whose action IS the app, as
 *  bin/deploy-windows does: an SSH session has no desktop). */
function startApp(task, args) {
  ps(`$exe = Join-Path $env:LOCALAPPDATA "Programs\\twake-desktop-ng\\twake-desktop-ng.exe"
$action = New-ScheduledTaskAction -Execute $exe -Argument '${args}'
$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -MultipleInstances Parallel
Register-ScheduledTask -TaskName ${task} -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask ${task}`);
}
/** SSH tunnel 127.0.0.1:<local> -> VM 127.0.0.1:<remote> (another DevTools port). */
function tunnel(local, remote) {
  const key = path.join(process.env.HOME, '.config/tdesk/vm_ed25519');
  return spawn('ssh', ['-q', '-i', key, '-p', '8236', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ExitOnForwardFailure=yes',
    '-N', '-L', `127.0.0.1:${local}:127.0.0.1:${remote}`, 'tdesk@127.0.0.1'], { stdio: 'ignore' });
}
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
const setConfig = async patch => (await uiPage()).evaluate(x => window.twake.setConfig(x), patch);
async function editorPage(namePart, ms = 60000, notIn = []) {
  return waitFor(async () => {
    // Windows opened by this step first (a window left open by an earlier run may have the same name).
    for (const pg of [...pages().filter(p => !notIn.includes(p)), ...pages().filter(p => notIn.includes(p))]) {
      if (!pg.url().includes('editor.html')) continue;
      try { if ((await pg.evaluate(() => document.getElementById('title')?.textContent || '')).includes(namePart)) return pg; } catch { /* loading */ }
    }
    return null;
  }, ms, 500);
}
const editorState = pg => pg.evaluate(() => ({ title: document.getElementById('title')?.textContent, mode: document.getElementById('mode-text')?.textContent,
  banner: document.getElementById('banner')?.hidden ? '' : document.getElementById('banner')?.textContent?.replace(/\s+/g, ' ').trim() }));
async function waitMode(pg, re, ms) { return waitFor(async () => { const s = await editorState(pg); return re.test(s.mode || '') ? s : null; }, ms, 500); }
const stateOf = async pg => (pg ? JSON.stringify(await editorState(pg).catch(e => String(e))) : 'pas de fenêtre');
/** Types a marker: docx = new paragraph at the end; xlsx = a cell of column A (row `row`); pptx = end of the title. */
async function typeMarker(pg, text, { ext = 'docx', first = true, row = 12 } = {}) {
  const frame = pg.frameLocator('iframe[name="frameEditor"]');
  await pg.bringToFront();
  if (ext === 'docx') {
    if (first) { await frame.locator('#editor_sdk').click({ position: { x: 400, y: 300 } }); await pg.keyboard.press('Control+End'); }
    await pg.keyboard.press('Enter');
    await pg.keyboard.type(text, { delay: 15 });
  } else if (ext === 'xlsx') {
    if (first) {
      await frame.locator('#editor_sdk').click({ position: { x: 300, y: 200 } });
      await pg.keyboard.press('Control+Home');
      for (let i = 0; i < row; i++) await pg.keyboard.press('ArrowDown');
    }
    await pg.keyboard.type(text, { delay: 15 });
    await pg.keyboard.press('Enter');
  } else {
    if (first) {
      // Into the title of slide 1 (centred, ~42 % of the slide view's height); End, not Ctrl+End (which goes to the
      // last slide when no text box is being edited).
      const box = await frame.locator('#id_main_view').boundingBox();
      await pg.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.42);
      await sleep(400);
      await pg.keyboard.press('End');
    }
    await pg.keyboard.type(' ' + text, { delay: 15 });
  }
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
/** Closes an editor window as the user does (title bar ✕: WM_CLOSE through UI Automation in the interactive session),
 *  so that the app's close flow runs (last save, edit.end). window.close() from the page is ignored by Chromium (window
 *  not opened by a script) and page.close() skips that flow. */
async function closeWindow(pg) {
  if (!pg) return;
  const name = (await editorState(pg).catch(() => null))?.title;
  if (!name) return;
  const out = inSession(`Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [Windows.Automation.AutomationElement]
$n = 0
foreach ($w in $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)) {
  $t = $w.Current.Name
  if ($t.StartsWith(${JSON.stringify(name + ' — ').replace(/\$/g, '`$')}) -and $t.EndsWith('Twake Desktop NG')) {
    $p = $null
    if ($w.TryGetCurrentPattern([Windows.Automation.WindowPattern]::Pattern, [ref]$p)) { $p.Close(); $n++ }
  }
}
"closed $n"`, 60);
  if (!/closed [1-9]/.test(out)) console.log(`  (window « ${name} » not closed: ${out.trim().slice(0, 200)})`);
  await waitFor(() => !pages().includes(pg) || pg.isClosed(), 20000, 500);
}
const shot = async (pg, name) => { try { await pg.screenshot({ path: path.join(OUT, `${name}.png`) }); } catch (e) { console.log('  (no screenshot', name, e.message, ')'); } };
/** Opens a document of the test folder (action open-path, as the activity list does) and waits for its mode. */
async function openDoc(name, re, ms = 90000) {
  const before = pages();
  await action({ type: 'open-path', path: `/${FOLDER}/${name}` });
  await sleep(1500);
  const pg = await editorPage(name.replace(/\.\w+$/, ''), 60000, before);
  const st = pg && await waitMode(pg, re, ms);
  return { pg, st };
}
const noConflictCopy = async (dirId, base) => !(await children(dirId)).some(c => c.name.startsWith(`${base} (conflit `) || c.name.startsWith(`${base} (2)`));

// ---------------------------------------------------------------- setup: test folder on the platform
const tpl = await download((await byPath('/Projets/Lancement 2027/Plan de lancement.docx')).id);
const tplX = await download((await byPath('/Projets/Lancement 2027/Budget 2027.xlsx')).id);
const tplP = await download((await byPath('/Projets/Lancement 2027/Présentation comité.pptx')).id);
const dir = await mkdir('io.cozy.files.root-dir', FOLDER);
const F = {};
for (const [name, bytes, mime] of [['Verrou.txt', Buffer.from('version 1\n'), 'text/plain'], ['Frais.txt', Buffer.from('frais 1\n'), 'text/plain'],
  ['Pas-frais.txt', Buffer.from('pas frais 1\n'), 'text/plain'], ['Hors-ligne.docx', tpl, DOCX], ['Conflit.docx', tpl, DOCX],
  ['Bascule.docx', tpl, DOCX], ['Budget.xlsx', tplX, XLSX], ['Comite.pptx', tplP, PPTX], ['Toujours-local.docx', tpl, DOCX], [CRASH, tpl, DOCX]]) {
  F[name] = await upload(dir.id, name, bytes, mime);
}
console.log(`test folder /${FOLDER} (${dir.id})`);
check('dossier de test visible dans le Twake Drive de la VM', await waitFor(() => rpc('item.info', { path: `/${FOLDER}/${CRASH}` }).id === F[CRASH].id, 90000, 2000));
// Contents on this device (hydrated by a read), not pinned: what "keep fresh" and offline opening need.
ps(`foreach ($n in ${Object.keys(F).map(n => `"${n}"`).join(',')}) { [void][IO.File]::ReadAllBytes((${localPath(`/${FOLDER}`)}) + "\\" + $n) }`);

// ================================================================ rpc
async function scRpc() {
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
async function scOffice() {
  check('x2t livré avec l\'application (resources\\x2t)', ps('Test-Path (Join-Path $env:LOCALAPPDATA "Programs\\twake-desktop-ng\\resources\\x2t\\x2t.wasm")').includes('True'));
  // Editors of the platform cached (needed offline): an online open reveals the server, prefetch in the background.
  let { pg: ed, st } = await openDoc('Hors-ligne.docx', /Collaboratif/);
  check('docx ouvert en ligne (collaboratif)', st, await stateOf(ed));
  // Done now (prefetch-done) or by an earlier run: the cache of a build already complete is not fetched again (build.json).
  const prefetched = await waitFor(() => appLogLines(2000).some(e => e.event === 'prefetch-done')
    || ps('Get-ChildItem -Recurse -Filter build.json "$env:APPDATA\\Twake Desktop NG\\office\\editors" -ErrorAction SilentlyContinue | Select-String -Pattern \'"complete": *true\' -Quiet').includes('True'), 240000, 5000);
  check('éditeurs de la plateforme en cache (préchargement terminé)', prefetched);
  await closeWindow(ed);

  const off = await goOffline();
  check('service hors ligne (coupure réelle)', off.svc, `${off.ms} ms`);
  check('application hors ligne (sonde Office)', off.app);

  const markA = `WINOFF-${STAMP}`, markB = `WINCONF-${STAMP}`;
  const { pg: eA, st: sA } = await openDoc('Hors-ligne.docx', /Local/);
  check('docx ouvert hors ligne dans l\'éditeur local', sA, await stateOf(eA));
  check('verrou d\'édition pris par l\'éditeur (twake-vfs edit.begin)', rpc('item.info', { path: `/${FOLDER}/Hors-ligne.docx` }).edit_lock !== null);
  await typeMarker(eA, markA);
  check('Ctrl+S hors ligne', await ctrlS(eA, 'Hors-ligne.docx'));
  const iA = await waitFor(() => { const i = rpc('item.info', { path: `/${FOLDER}/Hors-ligne.docx` }); return i.state === 'pending' ? i : null; }, 30000, 2000);
  check('enregistré dans le dossier Twake Drive, en attente d\'envoi', iA, JSON.stringify(rpc('item.info', { path: `/${FOLDER}/Hors-ligne.docx` })));
  await shot(eA, 'w01-office-hors-ligne');

  const { pg: eB, st: sB0 } = await openDoc('Conflit.docx', /Local/);
  check('2e docx ouvert hors ligne', sB0);
  await typeMarker(eB, markB);
  check('Ctrl+S hors ligne (2e docx)', await ctrlS(eB, 'Conflit.docx'));
  // Meanwhile another client changes Conflit.docx on the platform.
  const theirs = docxAppend(tpl, `AUTRE-${STAMP}`);
  const tm = await put(F['Conflit.docx'].id, theirs, DOCX);

  const today = vmToday();
  const tBack = Date.now();
  check('service de retour en ligne', await goOnline());
  // No conflict: uploaded once by the service, the window goes back to collaborative.
  const upA = await waitFor(async () => { const m = await meta(F['Hors-ligne.docx'].id); return m.attributes.md5sum === localMd5(`/${FOLDER}/Hors-ligne.docx`) && m.meta.rev !== F['Hors-ligne.docx'].meta.rev ? m : null; }, 180000, 3000);
  check('sans conflit : version envoyée par le service', upA, `${Date.now() - tBack} ms`);
  check('sans conflit : contenu envoyé = notre modification', upA && ooxmlText(await download(F['Hors-ligne.docx'].id)).includes(markA));
  check('sans conflit : retour en mode collaboratif', eA && await waitMode(eA, /Collaboratif/, 120000), await stateOf(eA));

  // Conflict: our version → « Conflit (conflit <qui> <date locale>).docx », original = the other client's version.
  const copyName = await waitFor(() => localList(`/${FOLDER}`).find(n => n.startsWith('Conflit (conflit ') && n.endsWith('.docx')), 180000, 3000);
  check('conflit : copie de conflit créée par le service dans le dossier Twake Drive', copyName, localList(`/${FOLDER}`).join(' | '));
  check('conflit : date locale dans le nom de la copie', copyName && copyName.includes(today), `${copyName} / ${today}`);
  const copy = copyName && await waitFor(async () => { try { return await byPath(`/${FOLDER}/${copyName}`); } catch { return null; } }, 120000, 3000);
  check('conflit : copie envoyée sur la plateforme, avec notre version', copy && ooxmlText(await download(copy.id)).includes(markB));
  const orig = await meta(F['Conflit.docx'].id);
  check('conflit : original = version de l\'autre client (rien d\'écrasé)', orig.meta.rev === tm.meta.rev && orig.attributes.md5sum === md5b64(theirs));
  check('conflit : original dans le dossier Twake Drive = version du serveur', await waitFor(() => rpc('item.info', { path: `/${FOLDER}/Conflit.docx` }).md5 === md5b64(theirs), 60000, 2000));
  const sB = await waitFor(async () => { const s = await editorState(eB); return /conflit/.test(s.title || '') && /Modifié par/.test(s.banner || '') ? s : null; }, 180000, 2000);
  check('conflit : la fenêtre reste sur notre version (la copie) avec le bandeau « Modifié par … »', sB, await stateOf(eB));
  if (eB) await shot(eB, 'w02-office-conflit-copie');
  const sB2 = eB && await waitMode(eB, /Collaboratif/, 120000);
  check('conflit : copie rouverte en collaboratif', sB2, await stateOf(eB));
  check('aucun envoi en double (service : rien en attente, aucun envoi parqué)', await waitFor(() => { const s = rpc('status'); return s.pending_ops === 0 && s.parked_ops === 0; }, 60000, 2000));
  for (const p of [eA, eB]) await closeWindow(p);
}

// ================================================================ switch (online → local in the middle of an edit)
async function scSwitch() {
  const name = 'Bascule.docx', id = F[name].id;
  const mk = { a: `WINBA-${STAMP}`, b: `WINBB-${STAMP}`, c: `WINBC-${STAMP}` };
  const { pg, st } = await openDoc(name, /Collaboratif/);
  check('docx ouvert en ligne (collaboratif)', st, await stateOf(pg));
  if (!pg) return;
  await sleep(2500);
  await typeMarker(pg, `Acquitté ${mk.a}`);
  await sleep(4000);
  await typeMarker(pg, `Juste avant la coupure ${mk.b}`, { first: false });
  const cutAt = Date.now();
  offline(true);
  const sl = await waitMode(pg, /Local/, 90000);
  metrics.switch_cutToLocalMs = Date.now() - cutAt;
  const ev = appLogLines(400).filter(e => e.file === id && e.event === 'extract').at(-1);
  check('coupure en cours d\'édition → bascule en local (document extrait de la mémoire de l\'éditeur en ligne)', sl && ev?.origin,
    `${metrics.switch_cutToLocalMs} ms après la coupure ; extraction ${JSON.stringify(ev ?? null)} ; ${await stateOf(pg)}`);
  await shot(pg, 'w03-bascule-locale');
  await sleep(1500);
  await typeMarker(pg, `Hors ligne après la bascule ${mk.c}`);
  check('Ctrl+S après la bascule', await ctrlS(pg, name));
  const save = appLogLines(300).filter(e => e.file === id && e.event === 'local-save').at(-1);
  check('Ctrl+S après la bascule → journal local, pas le dossier Twake Drive (D2 bis)', save && save.where !== 'mount' && !ooxmlText(localBytes(`/${FOLDER}/${name}`)).includes(mk.c),
    JSON.stringify(save ?? null));
  // The Document Server's final save of the session comes 20-45 s after the cut: the return waits for it anyway.
  while (Date.now() - cutAt < 30000) await sleep(500);
  const tBack = Date.now();
  check('service de retour en ligne', await goOnline());
  const so = await waitFor(async () => { const s = await editorState(pg); return /Collaboratif/.test(s.mode || '') && !/Envoi/.test(s.mode || '') ? s : null; }, 240000, 1000);
  metrics.switch_backToOnlineMs = Date.now() - tBack;
  const has = await serverHas(id, Object.values(mk));
  const dec = appLogLines(600).filter(e => e.file === id && e.event === 'return-decision').at(-1);
  check('retour : notre version envoyée (les trois saisies sur la plateforme)', Object.values(has).every(Boolean), `${JSON.stringify(has)} ; décision ${JSON.stringify(dec ?? null)}`);
  check('retour : réouverture automatique en collaboratif', so, `${metrics.switch_backToOnlineMs} ms ; ${await stateOf(pg)}`);
  check('retour : aucune copie de conflit, aucun doublon', await noConflictCopy(dir.id, 'Bascule'), (await children(dir.id)).map(c => c.name).join(' | '));
  check('retour : le dossier Twake Drive a la version envoyée', await waitFor(async () => localMd5(`/${FOLDER}/${name}`) === (await meta(id)).attributes.md5sum, 90000, 3000));
  await shot(pg, 'w04-bascule-retour-collaboratif');
  check('service : rien en attente, rien de mis de côté', await waitFor(() => { const s = rpc('status'); return s.pending_ops === 0 && s.parked_ops === 0; }, 60000, 2000));
  await closeWindow(pg);
}

// ================================================================ formats (xlsx, pptx offline)
async function scFormats() {
  const docs = [['Budget.xlsx', 'xlsx'], ['Comite.pptx', 'pptx']];
  const off = await goOffline();
  check('hors ligne (coupure réelle)', off.svc && off.app, `${off.ms} ms`);
  const open = {};
  for (const [name, ext] of docs) {
    const mark = `WIN${ext.toUpperCase()}-${STAMP}`;
    const t0 = Date.now();
    const { pg, st } = await openDoc(name, /Local/);
    check(`${ext} ouvert hors ligne dans l'éditeur local`, st, `${Date.now() - t0} ms ; ${await stateOf(pg)}`);
    if (!pg) continue;
    await sleep(2000);
    await typeMarker(pg, `Hors ligne ${mark}`, { ext });
    await sleep(800);
    check(`${ext} : Ctrl+S hors ligne`, await ctrlS(pg, name));
    const inFolder = await waitFor(() => ooxmlText(localBytes(`/${FOLDER}/${name}`)).includes(mark), 30000, 2000);
    const i = rpc('item.info', { path: `/${FOLDER}/${name}` });
    check(`${ext} : enregistré dans le dossier Twake Drive (notre saisie), en attente d'envoi`, inFolder && i.state === 'pending', JSON.stringify({ state: i.state }));
    const blocked = appLogLines(400).filter(e => e.file === F[name].id && e.event === 'office-blocked-network').length;
    check(`${ext} : aucun accès réseau bloqué pendant l'édition hors ligne`, blocked === 0, `${blocked}`);
    await shot(pg, `w05-hors-ligne-${ext}`);
    open[name] = { pg, mark, ext };
  }
  const tBack = Date.now();
  check('service de retour en ligne', await goOnline());
  for (const [name, { pg, mark, ext }] of Object.entries(open)) {
    const id = F[name].id;
    const up = await waitFor(async () => { const m = await meta(id); return m.meta.rev !== F[name].meta.rev && m.attributes.md5sum === localMd5(`/${FOLDER}/${name}`) ? m : null; }, 180000, 3000);
    check(`${ext} : envoyé par le service au retour`, up, `${Date.now() - tBack} ms`);
    check(`${ext} : contenu envoyé = notre saisie`, up && ooxmlText(await download(id)).includes(mark));
    check(`${ext} : retour en collaboratif`, await waitMode(pg, /Collaboratif/, 180000), await stateOf(pg));
    check(`${ext} : aucune copie de conflit`, await noConflictCopy(dir.id, name.replace(/\.\w+$/, '')));
    await closeWindow(pg);
  }
  check('service : rien en attente, rien de mis de côté', await waitFor(() => { const s = rpc('status'); return s.pending_ops === 0 && s.parked_ops === 0; }, 60000, 2000));
}

// ================================================================ lock (preference « always local », server change during the edit)
async function scLock() {
  const name = 'Toujours-local.docx', id = F[name].id, base = 'Toujours-local';
  const mk = { a: `WINLA-${STAMP}`, o: `WINLO-${STAMP}`, b: `WINLB-${STAMP}`, c: `WINLC-${STAMP}` };
  await setConfig({ officeCollaborative: false });
  try {
    const { pg, st } = await openDoc(name, /Local/);
    const i0 = rpc('item.info', { id });
    check('« toujours en local » : ouvert en local alors que le réseau est là, fichier verrouillé (edit.begin)', st && !rpc('status').offline && i0.edit_lock, `${await stateOf(pg)} ; ${JSON.stringify(i0.edit_lock)}`);
    if (!pg) return;
    await sleep(2000);
    await typeMarker(pg, `Local 1 ${mk.a}`);
    await sleep(800);
    check('Ctrl+S', await ctrlS(pg, name));
    const up = await waitFor(async () => (await serverHas(id, [mk.a]))[mk.a], 90000, 2000);
    check('Ctrl+S → écrit dans le dossier Twake Drive, envoyé aussitôt par le service', up);
    await sleep(4000); // our own upload settled (revision seen by the editor)
    const cur0 = await download(id);
    const o = await put(id, docxAppend(cur0, mk.o), DOCX);
    const held = await waitFor(() => { const i = rpc('item.info', { id }); return i.held_rev ? i : null; }, 60000, 2000);
    check('autre client : version du serveur retenue par le service (held_rev), le fichier n\'est pas remplacé sous l\'éditeur',
      held && held.held_rev === o.meta.rev && !ooxmlText(localBytes(`/${FOLDER}/${name}`)).includes(mk.o), JSON.stringify(held ?? rpc('item.info', { id })));
    await typeMarker(pg, `Local 2 ${mk.b}`);
    await sleep(800);
    check('Ctrl+S après le changement distant', await ctrlS(pg, name));
    const sc = await waitFor(async () => { const s = await editorState(pg); return /conflit/.test(s.title || '') ? s : null; }, 150000, 1500);
    const copy = (await children(dir.id)).find(c => c.name.startsWith(`${base} (conflit `));
    const cc = copy && await serverHas(copy.id, [mk.a, mk.b]);
    const orig = await serverHas(id, [mk.o, mk.b]);
    check('copie de conflit = notre version (envoyée par le service), l\'original garde la version de l\'autre (rien d\'écrasé)',
      cc && cc[mk.a] && cc[mk.b] && orig[mk.o] && !orig[mk.b], `${copy?.name} ${JSON.stringify(cc)} ; original ${JSON.stringify(orig)}`);
    check('la fenêtre continue en local sur la copie, bandeau « Modifié par … pendant que vous l\'éditiez »',
      sc && /Local/.test(sc.mode) && /Modifié par .+ pendant que vous l'éditiez/.test(sc.banner || ''), await stateOf(pg));
    await shot(pg, 'w06-toujours-local-conflit');
    await typeMarker(pg, `Local 3 ${mk.c}`);
    await sleep(800);
    await ctrlS(pg, name);
    const inCopy = copy && await waitFor(async () => (await serverHas(copy.id, [mk.c]))[mk.c], 90000, 2000);
    check('l\'enregistrement suivant va dans la copie, l\'original n\'est pas touché', inCopy && !(await serverHas(id, [mk.c]))[mk.c]);
    check('dossier Twake Drive : original = version du serveur', await waitFor(async () => localMd5(`/${FOLDER}/${name}`) === (await meta(id)).attributes.md5sum, 90000, 3000));
    await closeWindow(pg);
    check('fenêtre fermée → plus de verrou', await waitFor(() => !rpc('item.info', { id }).edit_lock && (!copy || !rpc('item.info', { id: copy.id }).edit_lock), 30000, 2000),
      JSON.stringify(copy && rpc('item.info', { id: copy.id }).edit_lock));
    check('service : rien en attente, rien de mis de côté', await waitFor(() => { const s = rpc('status'); return s.pending_ops === 0 && s.parked_ops === 0; }, 60000, 2000));
  } finally {
    await setConfig({ officeCollaborative: true }).catch(e => check('préférence rétablie', false, String(e)));
  }
}

// ================================================================ crash recovery
const APP_RUNNING = '@(Get-Process twake-desktop-ng -ErrorAction SilentlyContinue).Count';
const CRASH_CDP_PORT = Number(process.env.CRASH_CDP_PORT || 8249);
async function scCrash() {
  const name = CRASH, id = F[name].id;
  const mark = `WINCRASH-${STAMP}`;
  const off = await goOffline();
  check('hors ligne (coupure réelle)', off.svc && off.app, `${off.ms} ms`);
  const { pg, st } = await openDoc(name, /Local/);
  check('docx ouvert hors ligne', st, await stateOf(pg));
  if (!pg) return;
  await sleep(2000);
  const n0 = appLogLines(400).filter(e => e.file === id && e.event === 'journal-snapshot').length;
  await typeMarker(pg, `Avant le plantage ${mark}`);
  const snap = await waitFor(() => appLogLines(400).filter(e => e.file === id && e.event === 'journal-snapshot').length > n0, 20000, 1000);
  check('journal anti-plantage : instantané écrit après la saisie (sans Ctrl+S)', snap);
  check('le dossier Twake Drive n\'a pas la saisie (pas enregistrée)', !ooxmlText(localBytes(`/${FOLDER}/${name}`)).includes(mark));
  // Crash: every process of the app killed at once (the service, a separate process, keeps running).
  ps('Get-Process twake-desktop-ng -ErrorAction SilentlyContinue | Stop-Process -Force');
  check('application tuée (Stop-Process -Force)', await waitFor(() => ps(APP_RUNNING).trim() === '0', 20000, 1000));
  check('verrou levé avec la connexion de l\'application', await waitFor(() => rpc('item.info', { id }).edit_lock === null, 20000, 1000));
  await sleep(2000);
  const tStart = Date.now();
  // The service (still running) was started by the killed app and inherited its handles, the DevTools listening socket
  // (9222) included: the restarted app gets another DevTools port, reached through its own tunnel.
  startApp('TwakeDesktopNG-UI-crash', '--remote-debugging-port=9223');
  const tun = tunnel(CRASH_CDP_PORT, 9223);
  // « Récupérer » in the start-up dialog (native message box), through UI Automation in the interactive session.
  // Its buttons are command links (CCCommandLink: no Invoke pattern): focused, then Enter. A dialog about another
// document (left by an earlier run) is answered « Plus tard ».
  const clicked = inSession(`Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$A = [Windows.Automation.AutomationElement]
$deadline = (Get-Date).AddSeconds(75)
function press($all, $label) {
  foreach ($b in $all) { if ($b.Current.Name -eq $label) { $b.SetFocus(); Start-Sleep -Milliseconds 300; [Windows.Forms.SendKeys]::SendWait('{ENTER}'); return $true } }
  return $false
}
while ((Get-Date) -lt $deadline) {
  foreach ($w in $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)) {
    if ($w.Current.ClassName -ne '#32770') { continue }
    $all = $w.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
    $txt = ($all | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) -join ' / '
    if ($txt -notlike '*Récupérer*') { continue }
    if ($txt -like '*${CRASH}*') { if (press $all 'Récupérer') { "CLICKED: $txt"; return } }
    elseif (press $all 'Plus tard') { "(other document, later: $txt)"; Start-Sleep 1 }
  }
  Start-Sleep -Milliseconds 500
}
'NO DIALOG'`, 100);
  check('au redémarrage : boîte « … n\'a pas été fermé correctement » → « Récupérer »', /^CLICKED/m.test(clicked), clicked.trim().slice(0, 300));
  try { await scCrashAfterRestart({ id, name, mark, tStart }); } finally {
    // Back to the usual state: app on DevTools port 9222 (service restarted by it, 9222 free again).
    tun.kill();
    await browser?.close().catch(() => {});
    ps('Get-Process twake-desktop-ng, twake-vfs -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 3; Unregister-ScheduledTask TwakeDesktopNG-UI-crash -Confirm:$false -ErrorAction SilentlyContinue');
    ps('Start-ScheduledTask TwakeDesktopNG-UI');
    await reconnect(CDP);
    await waitFor(() => rpc('status').state, 60000, 2000);
  }
}
async function scCrashAfterRestart({ id, name, mark, tStart }) {
  // Playwright only sees the pages of the browser contexts (Electron partitions) that existed when it connected: the
  // editors' partition may appear after; connect again if the recovered window is not seen.
  await reconnect(`http://127.0.0.1:${CRASH_CDP_PORT}`);
  let pr = await editorPage(name.replace(/\.docx$/, ''), 15000);
  for (let i = 0; !pr && i < 3; i++) {
    await reconnect(`http://127.0.0.1:${CRASH_CDP_PORT}`);
    pr = await editorPage(name.replace(/\.docx$/, ''), 15000);
  }
  if (!pr) console.log('  pages after the restart:', JSON.stringify(await Promise.all(pages().map(async p => [p.url().slice(0, 80), await p.evaluate(() => document.getElementById('title')?.textContent ?? document.title).catch(e => String(e).slice(0, 80))]))));
  const sr = pr && await waitFor(async () => { const s = await editorState(pr); return /Local/.test(s.mode || '') && /récupéré/i.test(s.banner || '') ? s : null; }, 60000, 1000);
  metrics.crash_recoverMs = Date.now() - tStart;
  check('document rouvert en local depuis le journal, bandeau « Document récupéré »', sr, `${metrics.crash_recoverMs} ms ; ${await stateOf(pr)}`);
  const rec = appLogLines(400).filter(e => e.event === 'office-recover').at(-1);
  check('journal de l\'application : récupération choisie', rec?.choice === 'recover' && rec.file === id, JSON.stringify(rec ?? null));
  if (pr) await shot(pr, 'w07-recuperation');
  const tBack = Date.now();
  check('service de retour en ligne', await goOnline());
  const sent = await waitFor(async () => (await serverHas(id, [mark]))[mark], 240000, 3000);
  check('retour du réseau : la saisie récupérée est envoyée', sent, `${Date.now() - tBack} ms`);
  check('retour en collaboratif', pr && await waitMode(pr, /Collaboratif/, 180000), await stateOf(pr));
  check('aucune copie de conflit', await noConflictCopy(dir.id, name.replace(/\.docx$/, '')));
  check('journal vidé (aucun document en attente au prochain démarrage)', await waitFor(() => ps(`Test-Path "$env:APPDATA\\Twake Desktop NG\\office\\journal\\${id}"`).includes('False'), 60000, 2000));
  await closeWindow(pr);
}

// ================================================================ apps
const driveHost = INSTANCE.replace('https://', '').replace(/^([^.]+)\./, '$1-drive.');
/** Password of the instance (stack secrets in ~/.config/tdesk, never in the repository). */
function instancePassword() {
  const slug = INSTANCE.replace('https://', '').split('.')[0];
  const env = fs.readFileSync(path.join(process.env.HOME, '.config/tdesk/stack.env'), 'utf8');
  return new RegExp(`^PASSWORD_${slug}=(.*)$`, 'm').exec(env)?.[1]?.trim();
}
/** Drive window (opened from the launcher). Its web session is the wizard's: a session cookie unless « Se souvenir de
 *  moi » was ticked (question S1), so after a restart of the app the platform may ask for the password again: then
 *  logged in here, « Se souvenir de moi » ticked. Returns { page, login: 'none' | 'password' }. */
async function drivePage() {
  await action({ type: 'open-app', slug: 'drive' });
  const page = await waitFor(() => pages().find(p => p.url().includes(driveHost) || (p.url().includes('/auth/login') && p.url().includes(encodeURIComponent(driveHost)))), 30000, 500);
  if (!page) return { page: null, login: 'none' };
  await waitFor(async () => page.url().includes('/auth/login') || (await page.content()).includes('Mon Drive'), 30000, 500);
  if (!page.url().includes('/auth/login')) return { page, login: 'none' };
  await page.locator('#password').fill(instancePassword());
  await page.locator('#long-run-session').check().catch(() => {});
  await page.locator('#login-submit').click();
  await waitFor(() => page.url().includes(driveHost) && !page.url().includes('/auth/login'), 60000, 500);
  return { page, login: 'password' };
}
async function scApps() {
  const apps = await (await uiPage()).evaluate(() => window.twake.apps());
  const list = Array.isArray(apps) ? apps : apps?.apps ?? [];
  check('lanceur : applications installées de l\'espace (GET /apps)', list.some(a => a.slug === 'drive'), JSON.stringify(apps).slice(0, 300));
  const { page: drive, login } = await drivePage();
  check('fenêtre Drive ouverte', drive);
  const loaded = drive && await waitFor(async () => !drive.url().includes('/auth/login') && (await drive.content()).includes('Projets'), 60000, 1000);
  check(`Drive affiché (session web ${login === 'none' ? 'partagée, sans seconde connexion' : 'expirée au redémarrage : reconnecté avec « Se souvenir de moi »'})`, loaded, drive?.url());
  if (drive) await shot(drive, 'w08-drive-en-ligne');
  // Visit the test folder online (shell and documents kept), then cut the network.
  if (drive) { await drive.goto(`https://${driveHost}/#/folder/${dir.id}`); await waitFor(async () => (await drive.content()).includes('Hors-ligne'), 30000, 1000); }
  offline(true);
  check('service hors ligne', await waitFor(() => rpc('status').offline, 90000, 2000));
  if (drive) {
    await sleep(3000);
    await drive.reload().catch(() => {});
    const off = await waitFor(async () => { const c = await drive.content(); return c.includes('Hors-ligne') && c.includes('Conflit') ? c : null; }, 60000, 1000);
    check('Drive hors ligne : dossier listé depuis le service (tree.list)', off);
    await shot(drive, 'w09-drive-hors-ligne');
    await drive.goto(`https://${driveHost}/#/folder/io.cozy.files.root-dir`).catch(() => {});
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
    // A write that is NOT done offline (sharing) is refused (503) with the « disponible au retour du réseau » notice.
    const refused = await drive.evaluate(async ([inst, id]) => (await fetch(`${inst}/sharings/`, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/vnd.api+json' }, body: JSON.stringify({ data: { type: 'io.cozy.sharings', attributes: { rules: [{ values: [id] }] } } }) })).status, [INSTANCE, dir.id]);
    check('Drive hors ligne : écriture non prise en charge hors ligne (partage) refusée (503)', refused === 503, `${refused}`);
  }
  const reloads = () => appLogLines(1000).filter(e => e.event === 'apps-reload-after-network').length;
  const before = reloads();
  offline(false);
  check('retour du réseau : fenêtre Drive rechargée', await waitFor(() => reloads() > before, 90000, 2000));
}

// ================================================================ writes (Drive window, offline, from Drive's own interface)
const WN = { rename: 'A renommer.txt', renamed: 'Renommé hors ligne.txt', move: 'A deplacer.txt', target: 'Cible', trashFile: 'A supprimer.txt',
  trashDir: 'Dossier a supprimer', newDir: 'Nouveau hors ligne', upload: 'Envoi hors ligne.txt' };
const UPLOAD = `Contenu envoyé hors ligne depuis la fenêtre Drive sous Windows (${new Date().toISOString()})\n`.repeat(20);
/** Center of the smallest visible element whose whole text is `t` (Drive splits a name and its extension). */
const rectOf = (pg, t) => pg.evaluate(t => {
  let best = null;
  for (const el of document.querySelectorAll('body *')) {
    if (el.textContent.trim() !== t) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height && (!best || r.width * r.height < best.a)) best = { a: r.width * r.height, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }
  return best && { x: best.x, y: best.y };
}, t);
async function clickText(pg, t, count = 1) {
  const r = await waitFor(() => rectOf(pg, t), 15000, 500);
  if (!r) throw new Error(`no element "${t}" in Drive`);
  await pg.mouse.click(r.x, r.y, { clickCount: count });
  return r;
}
const pageText = pg => pg.evaluate(() => document.body?.innerText ?? '').catch(() => '');
const showsAll = (pg, names, ms = 15000) => waitFor(async () => { const t = await pageText(pg); return names.every(n => t.includes(n)) ? t : null; }, ms, 500);
async function createFolderViaUi(pg, name) {
  for (const label of ['Créer', 'Nouveau', 'Ajouter']) {
    if (!(await rectOf(pg, label))) continue;
    await clickText(pg, label);
    await sleep(800);
    for (const item of ['Dossier', 'Nouveau dossier']) {
      if (!(await rectOf(pg, item))) continue;
      await clickText(pg, item);
      await sleep(800);
      await pg.keyboard.type(name, { delay: 10 });
      await pg.keyboard.press('Enter');
      return `« ${label} » → « ${item} »`;
    }
    return `menu « ${label} » sans entrée « Dossier »`;
  }
  return 'pas de bouton de création';
}
/** Real click on the « Plus » button (actions menu) of the row that shows `name`. */
async function rowMore(pg, name) {
  const r = await waitFor(() => pg.evaluate(name => {
    let best = null;
    for (const el of document.querySelectorAll('body *')) {
      if (el.textContent.trim() !== name) continue;
      const q = el.getBoundingClientRect();
      if (q.width && q.height && (!best || q.width * q.height < best.a)) best = { el, a: q.width * q.height };
    }
    if (!best) return null;
    const plus = e => [...e.querySelectorAll('button[aria-label="Plus"]')].filter(b => b.dataset.testid !== 'more-button');
    let e = best.el;
    while (e && plus(e).length !== 1) e = e.parentElement;
    if (!e) return null;
    const q = plus(e)[0].getBoundingClientRect();
    return { x: Math.round(q.x + q.width / 2), y: Math.round(q.y + q.height / 2) };
  }, name), 10000, 500);
  if (!r) return false;
  await pg.mouse.click(r.x, r.y);
  await sleep(700);
  return true;
}
async function clickMenu(pg, labels) {
  const label = await waitFor(async () => { for (const l of labels) if (await rectOf(pg, l)) return l; return false; }, 8000, 500);
  if (!label) return `aucune entrée ${labels.join(' / ')}`;
  await clickText(pg, label);
  await sleep(700);
  return `« ${label} »`;
}
async function dialogClick(pg, re) {
  const r = await waitFor(() => pg.evaluate(([src, flags]) => {
    const d = [...document.querySelectorAll('[role=dialog]')].pop();
    if (!d) return null;
    const re = new RegExp(src, flags);
    const cands = [...d.querySelectorAll('button'), ...d.querySelectorAll('*')].filter(e => re.test(e.textContent.trim()) && e.getBoundingClientRect().width && !e.disabled);
    let best = null;
    for (const e of cands) { const q = e.getBoundingClientRect(); if (!best || (e.tagName === 'BUTTON') > (best.e.tagName === 'BUTTON') || ((e.tagName === 'BUTTON') === (best.e.tagName === 'BUTTON') && q.width * q.height < best.a)) best = { e, a: q.width * q.height }; }
    if (!best) return null;
    const q = best.e.getBoundingClientRect();
    return { x: Math.round(q.x + q.width / 2), y: Math.round(q.y + q.height / 2), t: best.e.textContent.trim().slice(0, 40) };
  }, [re.source, re.flags]), 10000, 500);
  if (!r) return null;
  await pg.mouse.click(r.x, r.y);
  await sleep(800);
  return r.t;
}
async function scWrites() {
  // Scenario folder, made online (server ids noted).
  const W = { id: (await mkdir(dir.id, 'Ecritures')).id, ids: {} };
  for (const k of ['rename', 'move', 'trashFile']) W.ids[k] = (await upload(W.id, WN[k], Buffer.from(`${k}\n`), 'text/plain')).id;
  W.ids.target = (await mkdir(W.id, WN.target)).id;
  W.ids.trashDir = (await mkdir(W.id, WN.trashDir)).id;
  await upload(W.ids.trashDir, 'dedans.txt', Buffer.from('dedans\n'), 'text/plain');
  const wpath = `/${FOLDER}/Ecritures`;
  check('dossier du scénario dans le Twake Drive de la VM', await waitFor(() => localList(`${wpath}/${WN.trashDir}`).includes('dedans.txt'), 90000, 2000));
  const { page: drive } = await drivePage();
  if (!drive) { check('fenêtre Drive ouverte', false); return; }
  await drive.goto(`https://${driveHost}/#/folder/${W.id}`).catch(() => {});
  check('dossier du scénario affiché en ligne', await showsAll(drive, [WN.rename, WN.trashDir], 60000));
  offline(true);
  check('service hors ligne (coupure réelle)', await waitFor(() => rpc('status').offline, 90000, 2000));
  await sleep(3000);
  await drive.reload().catch(() => {});
  check('Drive hors ligne : dossier du scénario affiché (service)', await showsAll(drive, [WN.target, WN.trashDir, WN.rename, WN.move, WN.trashFile], 60000));
  const kids = (id = W.id) => rpc('tree.list', { id, files: true });
  const since = vmNowIso();
  const writes = () => appLogLines(400).filter(e => e.ts >= since && /^drive-offline-write/.test(e.event));
  const nW = () => writes().length;
  const lastWrite = () => JSON.stringify(writes().at(-1) ?? {});
  const t0 = Date.now();

  // 1. New folder (« Créer » → « Dossier »).
  let n0 = nW();
  let how = await createFolderViaUi(drive, WN.newDir);
  await waitFor(() => nW() > n0, 20000, 1000);
  let k = await waitFor(() => kids().find(c => c.name === WN.newDir), 15000, 1000);
  check('hors ligne : « Créer » → « Dossier » → dossier créé dans le dossier Cloud Files (identifiant temporaire du service)',
    k && k.id.startsWith('tmp-') && localExists(`${wpath}/${WN.newDir}`), `${how} ; ${k?.id} ; ${lastWrite()}`);
  check('… et affiché aussitôt par Drive', await showsAll(drive, [WN.newDir], 10000));
  W.tmpDir = k?.id;
  await drive.keyboard.press('Escape').catch(() => {});

  // 2. Upload (Drive's « Importer » file input).
  n0 = nW();
  const up = await drive.evaluate(([content, name]) => {
    const i = document.querySelector('input[type=file][data-testid=upload-btn]') || document.querySelector('input[type=file]');
    if (!i) return 'pas de champ fichier';
    const dt = new DataTransfer();
    dt.items.add(new File([content], name, { type: 'text/plain' }));
    i.files = dt.files;
    i.dispatchEvent(new Event('change', { bubbles: true }));
    return 'fichier donné au champ « Importer » de Drive';
  }, [UPLOAD, WN.upload]);
  await waitFor(() => nW() > n0, 20000, 1000);
  k = await waitFor(() => kids().find(c => c.name === WN.upload), 15000, 1000);
  const lmd5 = await waitFor(() => { try { return localMd5(`${wpath}/${WN.upload}`); } catch { return null; } }, 15000, 1000);
  check('hors ligne : envoi d\'un fichier → écrit dans le dossier Cloud Files (même contenu), identifiant temporaire',
    k && k.id.startsWith('tmp-') && lmd5 === md5b64(Buffer.from(UPLOAD)), `${up} ; ${k?.id} ; md5 ${lmd5} ; ${lastWrite()}`);
  // Drive lists an upload once its own upload queue is done; its name may stay in the queue panel only: reload if needed.
  let shownUp = await showsAll(drive, [WN.upload], 15000), upHow = 'aussitôt';
  if (!shownUp) { upHow = 'après rechargement de la page seulement'; await drive.reload().catch(() => {}); shownUp = await showsAll(drive, [WN.upload], 30000); }
  check('… et affiché par Drive', shownUp, upHow);
  metrics.writes_uploadShown = upHow;
  await sleep(1500);
  await drive.keyboard.press('Escape').catch(() => {});

  // 3. Rename (row menu « Renommer », inline field).
  n0 = nW();
  how = (await rowMore(drive, WN.rename)) ? await clickMenu(drive, ['Renommer']) : 'menu « Plus » introuvable';
  const field = await waitFor(() => drive.evaluate(() => { const a = document.activeElement; if (!a || a.tagName !== 'INPUT') return false; a.select(); return a.value; }), 8000, 500);
  if (field) { await drive.keyboard.type(WN.renamed, { delay: 10 }); await sleep(300); await drive.keyboard.press('Enter'); }
  await waitFor(() => nW() > n0, 20000, 1000);
  k = await waitFor(() => { const l = kids(); return l.find(c => c.name === WN.renamed) && !l.some(c => c.name === WN.rename) ? l.find(c => c.name === WN.renamed) : null; }, 15000, 1000);
  check('hors ligne : « Renommer » → renommé dans le dossier Cloud Files, même identifiant (serveur)', k?.id === W.ids.rename && localExists(`${wpath}/${WN.renamed}`),
    `${how}, champ « ${field} » ; ${k?.id} ; ${lastWrite()}`);
  check('… et affiché par Drive', await showsAll(drive, [WN.renamed], 10000));

  // 4. Move (row menu « Déplacer vers… », folder picker).
  n0 = nW();
  how = (await rowMore(drive, WN.move)) ? await clickMenu(drive, ['Déplacer vers…', 'Déplacer']) : 'menu « Plus » introuvable';
  await sleep(1200);
  const into = await dialogClick(drive, new RegExp(`^${WN.target}$`));
  await sleep(1200);
  const btn = await dialogClick(drive, /^Déplacer/);
  await waitFor(() => nW() > n0, 20000, 1000);
  k = await waitFor(() => kids(W.ids.target).find(c => c.name === WN.move), 15000, 1000);
  check('hors ligne : « Déplacer vers… » → déplacé dans « Cible », même identifiant', k?.id === W.ids.move && !kids().some(c => c.name === WN.move) && localExists(`${wpath}/${WN.target}/${WN.move}`),
    `${how} → « ${into} » → « ${btn} » ; ${lastWrite()}`);
  await drive.keyboard.press('Escape').catch(() => {});
  await sleep(500);

  // 5. Trash: a file, then a folder with its contents.
  for (const key of ['trashFile', 'trashDir']) {
    n0 = nW();
    how = (await rowMore(drive, WN[key])) ? await clickMenu(drive, ['Supprimer', 'Mettre à la corbeille']) : 'menu « Plus » introuvable';
    const ok = await dialogClick(drive, /^(Supprimer|Mettre à la corbeille)$/i);
    await waitFor(() => nW() > n0, 20000, 1000);
    const gone = await waitFor(() => !kids().some(c => c.name === WN[key]) && !localExists(`${wpath}/${WN[key]}`), 15000, 1000);
    check(`hors ligne : « Supprimer » ${key === 'trashDir' ? 'un dossier et son contenu' : 'un fichier'} → retiré du dossier Cloud Files`, gone, `${how} → « ${ok} » ; ${lastWrite()}`);
  }
  metrics.writes_offlineMs = Date.now() - t0;
  const failed = writes().filter(e => e.event !== 'drive-offline-write');
  check('aucune écriture refusée ni en échec', failed.length === 0, JSON.stringify(failed.slice(-3)));
  const ops = rpc('ops.list');
  const kinds = (Array.isArray(ops) ? ops : ops.ops ?? []).map(o => o.kind);
  check('file du service : les opérations attendent le réseau', kinds.length >= 5, kinds.join(', '));

  // 6. Cold reload, still offline: the new state, entirely from the service.
  await drive.goto(`https://${driveHost}/#/folder/${W.id}`).catch(() => {});
  await drive.reload().catch(() => {});
  const after = [WN.target, WN.newDir, WN.upload, WN.renamed];
  const shown = await showsAll(drive, after, 30000);
  check('hors ligne, après rechargement : nouvel état (service), sans les éléments déplacés ou supprimés',
    shown && ![WN.rename, WN.move, WN.trashFile, WN.trashDir].some(n => shown.includes(n)), shown ? '' : await pageText(drive));
  await shot(drive, 'w10-drive-ecritures-hors-ligne');

  // 7. Network back: the service sends the queue, then Drive reloads.
  const reloads = () => appLogLines(1000).filter(e => e.event === 'apps-reload-after-network').length;
  const r0 = reloads();
  const tBack = Date.now();
  check('service de retour en ligne', await goOnline());
  check('retour : fenêtre Drive rechargée', await waitFor(() => reloads() > r0, 120000, 2000), `${Date.now() - tBack} ms`);
  const sent = await waitFor(() => appLogLines(1000).filter(e => e.ts >= since && e.event === 'apps-offline-changes-sent').at(-1), 30000, 1000);
  check('retour : modifications envoyées par le service AVANT le rechargement (file vide)', sent?.sent === true, JSON.stringify(sent ?? null));
  check('service : rien en attente, rien de mis de côté', await waitFor(() => { const s = rpc('status'); return s.pending_ops === 0 && s.parked_ops === 0; }, 90000, 2000));
  metrics.writes_backMs = Date.now() - tBack;
  const wk = await children(W.id);
  const names = wk.map(c => c.name).sort();
  const expected = [...after].sort();
  check('serveur : exactement le nouvel état (sans doublon ni copie de conflit)', JSON.stringify(names) === JSON.stringify(expected), names.join(', '));
  check('serveur : renommage sur le même élément (même identifiant)', wk.find(c => c.name === WN.renamed)?.id === W.ids.rename);
  const tk = await children(W.ids.target);
  check('serveur : déplacement du même élément dans « Cible »', tk.length === 1 && tk[0].id === W.ids.move && tk[0].name === WN.move, JSON.stringify(tk));
  const tf = (await meta(W.ids.trashFile)).attributes, td = (await meta(W.ids.trashDir)).attributes;
  check('serveur : fichier et dossier à la corbeille Twake (mêmes identifiants)', tf.trashed === true && td.dir_id === 'io.cozy.files.trash-dir', `${tf.path} ; ${td.path}`);
  const upl = wk.find(c => c.name === WN.upload);
  check('serveur : fichier envoyé avec le contenu écrit hors ligne (md5)', upl?.md5 === md5b64(Buffer.from(UPLOAD)), upl?.md5);
  const svc = kids();
  const nd = wk.find(c => c.name === WN.newDir);
  check('identifiants temporaires adoptés : le service a les identifiants du serveur', !svc.some(c => c.id.startsWith('tmp-')) && svc.find(c => c.name === WN.newDir)?.id === nd?.id
    && svc.find(c => c.name === WN.upload)?.id === upl?.id, `${W.tmpDir} → ${nd?.id}`);
  check('dossier Cloud Files : même état que le serveur', JSON.stringify(localList(wpath).sort()) === JSON.stringify(expected), localList(wpath).join(', '));
  await drive.goto(`https://${driveHost}/#/folder/${W.id}`).catch(() => {});
  const shown2 = await showsAll(drive, expected, 30000);
  if (shown2) await clickText(drive, WN.newDir, 2).catch(() => {});
  const url = await waitFor(() => (drive.url().includes(nd?.id) ? drive.url() : null), 15000, 500);
  check('Drive en ligne : le nouveau dossier s\'ouvre sous son identifiant serveur (aucun tmp-)', shown2 && url && !url.includes('tmp-'), drive.url().split('#')[1]);
  await shot(drive, 'w11-drive-ecritures-envoyees');
}

// ================================================================ revert
// A name the server refuses for good (more than 255 bytes in UTF-8; NTFS counts 255 UTF-16 units): 422 → op `failed`.
async function scRevert() {
  const long = 'é'.repeat(200);
  const folder = `/${FOLDER}`;
  const f = await upload(dir.id, 'Annuler.txt', Buffer.from('annuler 1\n'), 'text/plain');
  check('fichier visible dans le dossier Twake Drive', await waitFor(() => { try { return rpc('item.info', { path: `${folder}/Annuler.txt` }).id === f.id; } catch { return false; } }, 60000, 1000));
  // Long paths (more than 260 characters): \\?\ prefix (PowerShell 5.1).
  const lpd = d => `"\\\\?\\" + (${localPath(d)})`;
  const lp = n => lpd(`${folder}/${n}`);
  const exists = d => ps(`[IO.File]::Exists(${lpd(d)})`).includes('True');
  const bytesOf = d => Buffer.from(ps(`[Convert]::ToBase64String([IO.File]::ReadAllBytes(${lpd(d)}))`).trim(), 'base64');
  const failedOp = (kind, name) => rpc('ops.list', { all: true }).find(o => o.kind === kind && o.state === 'failed' && (o.item_path || '').endsWith(name));

  // 1. Local rename refused → reverted: the placeholder takes its server name again.
  ps(`[IO.File]::Move(${lp('Annuler.txt')}, ${lp(`${long}.txt`)})`);
  const mv = await waitFor(() => failedOp('move', `${long}.txt`), 60000, 1000);
  check('renommage refusé par le serveur : opération « failed », revertible', mv && mv.revertible === true, JSON.stringify(mv)?.slice(0, 300));
  if (mv) {
    const r = rpc('ops.revert', { id: mv.id });
    check('ops.revert (renommage)', r.reverted === mv.id && r.kind === 'move', JSON.stringify(r));
    const back = await waitFor(() => exists(`${folder}/Annuler.txt`) && !exists(`${folder}/${long}.txt`), 30000, 500);
    check('annulé : le fichier reprend son nom du serveur sur le disque', back, localList(folder).filter(n => n.length < 60).join(', '));
    const m = await meta(f.id);
    check('serveur inchangé (nom, contenu)', m.attributes.name === 'Annuler.txt' && m.attributes.md5sum === f.attributes.md5sum, m.attributes.name);
    check('contenu local intact', localBytes(`${folder}/Annuler.txt`).toString() === 'annuler 1\n');
    check('plus d\'opération en échec pour ce fichier', await waitFor(() => !rpc('ops.list', { all: true }).some(o => o.id === mv.id), 15000, 1000));
    const ii = await waitFor(() => { const x = rpc('item.info', { path: `${folder}/Annuler.txt` }); return ['cached', 'online', 'pinned'].includes(x.state) ? x : null; }, 30000, 1000);
    check('item.info : à jour (ni en attente ni en conflit)', !!ii, JSON.stringify(rpc('item.info', { path: `${folder}/Annuler.txt` })).slice(0, 200));
  }

  // 2. New local file refused → reverted: moved into « Récupérés » with its content (its creation queued again there).
  const content = `contenu récupéré ${STAMP}\n`;
  ps(`[IO.File]::WriteAllText(${lp(`${long}.md`)}, "${content.trim()}" + [char]10)`);
  const up = await waitFor(() => failedOp('upload', `${long}.md`), 60000, 1000);
  check('création refusée par le serveur : opération « failed », revertible', up && up.revertible === true, JSON.stringify(up)?.slice(0, 300));
  if (up) {
    const r = rpc('ops.revert', { id: up.id });
    check('ops.revert (création) : chemin dans « Récupérés »', r.reverted === up.id && /^\/Récupérés\//.test(r.recovered_path || ''), JSON.stringify(r).slice(0, 300));
    const rec = r.recovered_path || '/Récupérés/x';
    const placed = await waitFor(() => exists(rec) && !exists(`${folder}/${long}.md`), 30000, 500);
    check('annulé : le fichier est dans « Récupérés » sur le disque, plus à sa place', placed);
    check('« Récupérés » : même contenu', placed && bytesOf(rec).toString() === content, placed ? bytesOf(rec).toString() : '');
    // Its name is still refused (its new creation fails again): the test removes it (a local deletion of a local-only
    // file: nothing goes to the server).
    ps(`[IO.File]::Delete(${lpd(rec)})`);
    check('nettoyage : fichier récupéré supprimé, rien en attente', await waitFor(() => !rpc('ops.list', { all: true }).some(o => (o.item_path || '').includes(long)), 30000, 1000));
  }
  check('aucune opération en échec à la fin', rpc('status').failed_ops === 0, JSON.stringify(rpc('status')).slice(0, 300));
}

// ================================================================ search (local full-text index of twake-vfs)
async function scSearch() {
  const st = rpc('search.status');
  check('search.status : index disponible', st.available === true, JSON.stringify(st).slice(0, 300));
  const sb = st.sandbox || {};
  check('search.status : extraction confinée (AppContainer + job, sans réseau ni fichiers)',
    sb.network && sb.filesystem && ['appcontainer', 'job'].every(m => (sb.mechanisms || []).includes(m)), JSON.stringify(sb));
  // Words of their own (letters only: one token each), unknown to the rest of the space.
  const w = s => `${s}${crypto.randomBytes(4).toString('hex').replace(/[0-9]/g, c => 'ghijklmnop'[c])}`;
  const W = { txt: w('ornithorynque'), docx: w('quetzalcoatl'), cold: w('salamandre') };
  const sd = await mkdir(dir.id, 'Recherche');
  const txt = await upload(sd.id, 'Notes de réunion.txt', Buffer.from(`Compte rendu de la réunion.\n${'Une ligne sans intérêt particulier. '.repeat(40)}\nLe mot à trouver : ${W.txt}, loin dans le texte.\n`), 'text/plain');
  const doc = await upload(sd.id, 'Rapport.docx', docxAppend(tpl, `Paragraphe ajouté : ${W.docx} dans un document Word.`), DOCX);
  const cold = await upload(sd.id, 'Jamais ouvert.txt', Buffer.from(`Ce fichier reste un fantôme : ${W.cold}.\n`), 'text/plain');
  check('dossier « Recherche » visible dans le Twake Drive de la VM', await waitFor(() => rpc('item.info', { path: `/${FOLDER}/Recherche/Jamais ouvert.txt` }).id === cold.id, 90000, 2000));
  // Two of them hydrated by a read (as an application opening them); the third stays a placeholder.
  ps(`foreach ($n in "Notes de réunion.txt","Rapport.docx") { [void][IO.File]::ReadAllBytes((${localPath(`/${FOLDER}/Recherche`)}) + "\\" + $n) }`);
  const t0 = Date.now();
  const hit = (q, id) => rpc('search.query', { q, limit: 20, snippet_chars: 150 }).items.find(i => i.id === id);
  const h1 = await waitFor(() => hit(W.txt, txt.id), 120000, 3000);
  const h2 = await waitFor(() => hit(W.docx, doc.id), 60000, 3000);
  metrics.search_index_ms = Date.now() - t0;
  check(`search.query : txt hydraté trouvé par un mot de son texte (${Math.round(metrics.search_index_ms / 1000)} s)`, h1 && h1.match === 'content'
    && (h1.snippet || []).some(p => p.hl && p.text.toLowerCase() === W.txt), JSON.stringify(h1 ?? rpc('search.status')).slice(0, 400));
  check('search.query : docx hydraté trouvé par son texte (extraction dans l\'AppContainer)', h2 && h2.match === 'content', JSON.stringify(h2 ?? rpc('search.status')).slice(0, 400));
  // Still a placeholder: FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS (0x400000) set, so its data never came down.
  const attrs = Number(ps(`[int](Get-Item -LiteralPath ((${localPath(`/${FOLDER}/Recherche`)}) + "\\Jamais ouvert.txt")).Attributes`).trim());
  check('fantôme jamais hydraté : ni lu ni rapatrié pour l\'index', !hit(W.cold, cold.id) && (attrs & 0x400000) !== 0, `attributs 0x${attrs.toString(16)}`);
  const st2 = rpc('search.status');
  check('search.status : aucun échec d\'extraction pour ces fichiers', !(st2.failures || []).some(f => [txt.id, doc.id].includes(f.id)), JSON.stringify(st2.failures).slice(0, 300));

  // Launcher: « Dans le contenu », the word highlighted in the list's snippet (focusSnippet: the word is far in the text).
  await action({ type: 'open-launcher', source: 'main' });
  const lp = await waitFor(() => pages().find(p => p.url().includes('view=launcher')), 15000, 300);
  check('lanceur ouvert', lp);
  if (lp) {
    const input = lp.getByTestId('launcher-input');
    await input.fill('');
    await input.pressSequentially(W.txt, { delay: 25 });
    const found = await waitFor(async () => (await lp.$$eval('[data-testid=launcher-item]', els => els.map(e => e.querySelector('.nm')?.textContent))).includes('Notes de réunion.txt'), 15000, 300);
    const hl = await lp.$$eval('[data-testid=launcher-snippet] .m', els => els.map(e => e.textContent.toLowerCase())).catch(() => []);
    const line = await lp.$$eval('.snipline', els => els.map(e => e.textContent)).catch(() => []);
    check('lanceur : « Dans le contenu » trouve le txt, mot surligné', found && hl.includes(W.txt), `surlignés : ${hl.join(', ')}`);
    check('lanceur : l\'extrait de la liste montre le mot (loin dans le paragraphe)', line.some(t => t.toLowerCase().includes(W.txt)), line.join(' | ').slice(0, 300));
    await shot(lp, 'w20-lanceur-contenu');
    await lp.keyboard.press('Escape').catch(() => {});
  }

  // Drive window offline: POST /files/search answered by the service's index (meta.highlights).
  const { page: drive } = await drivePage();
  if (drive) {
    await waitFor(async () => !drive.url().includes('/auth/login') && (await drive.content()).includes(FOLDER), 60000, 1000);
    offline(true);
    check('service hors ligne', await waitFor(() => rpc('status').offline, 90000, 2000));
    const r = await waitFor(async () => {
      const x = await drive.evaluate(async ([inst, q]) => {
        const res = await fetch(`${inst}/files/search?page[limit]=10`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q }) });
        return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
      }, [INSTANCE, W.docx]);
      return x.status === 200 ? x : null;
    }, 60000, 3000);
    const d0 = r?.body?.data?.find(d => d.id === doc.id);
    check('Drive hors ligne : POST /files/search répondu par l\'index local, avec meta.highlights', d0 && Array.isArray(d0.meta?.highlights), JSON.stringify(r).slice(0, 400));
    offline(false);
    await goOnline();
  }
}

const SC = { rpc: scRpc, office: scOffice, switch: scSwitch, formats: scFormats, lock: scLock, crash: scCrash, apps: scApps, writes: scWrites, revert: scRevert, search: scSearch };
try {
  for (const name of ALL.filter(n => ONLY.includes(n))) {
    cur = name;
    console.log(`# ${name}`);
    const t0 = Date.now();
    try { await SC[name](); } catch (e) { check('scénario terminé sans exception', false, e.stack || e); }
    metrics[`${name}_s`] = Math.round((Date.now() - t0) / 1000);
    try { offline(false); } catch { /* best effort */ }
  }
} finally {
  try { offline(false); } catch { /* best effort */ }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ folder: FOLDER, metrics, results }, null, 2));
  await browser?.close().catch(() => {});
}
const failed = results.filter(r => !r.ok).length;
console.log(JSON.stringify(metrics));
console.log(`== ${results.length - failed} ok, ${failed} failed (${OUT}/results.json)`);
process.exit(failed ? 1 : 0);
