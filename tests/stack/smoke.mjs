// Smoke test of the Twake test platform: log in as alice, open Drive, open a docx in OnlyOffice.
// Usage: node tests/stack/smoke.mjs <file-id> <out-dir>   (password read from ~/.config/tdesk/stack.env)
// playwright-core comes from ~/.local/share/mk-shot until the repo has its own tooling (lot 1).
import { createRequire } from 'module'; import os from 'os'; import fs from 'fs';
const require = createRequire(os.homedir() + '/.local/share/mk-shot/');
const { chromium } = require('playwright-core');
const [FID, OUT] = process.argv.slice(2);
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.config/tdesk/stack.env', 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
const S = process.env.TDESK_STACK_DOMAIN || 'cozy.tdesk.dev.sonadresse.com';   // bin/stack domain
fs.mkdirSync(OUT, { recursive: true });
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1400, height: 900 }, locale: 'fr-FR' });
const errs = []; p.on('pageerror', e => errs.push(e.message));
await p.goto(`https://alice.${S}/`);
await p.waitForSelector('input[type=password]', { timeout: 30000 });
await p.screenshot({ path: `${OUT}/1-login.png` });
await p.fill('input[type=password]', env.PASSWORD_alice);
await p.keyboard.press('Enter');
await p.waitForURL(u => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
await p.goto(`https://alice-drive.${S}/#/folder`);
await p.waitForTimeout(6000);
await p.screenshot({ path: `${OUT}/2-drive.png` });
await p.goto(`https://alice-drive.${S}/#/onlyoffice/${FID}`);
const frame = await p.waitForSelector('iframe[name=frameEditor], iframe[src*="onlyoffice"]', { timeout: 60000 });
const src = await frame.getAttribute('src');
await p.waitForTimeout(15000);
await p.screenshot({ path: `${OUT}/3-onlyoffice.png` });
const ed = await frame.contentFrame();
const editorLoaded = ed ? await ed.$('#editor_sdk, #id_main, .toolbar').then(Boolean).catch(() => false) : false;
console.log(JSON.stringify({ editorIframe: (src || '').split('?')[0].slice(0, 80), editorLoaded, pageErrors: errs.length }));
await b.close();
