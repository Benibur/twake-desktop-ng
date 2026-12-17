// Puts the free font pack of the offline Office editor (version pinned in src/office/fonts.ts, sha512 checked)
// into vendor/fonts/<version>/ (git-ignored), shipped by electron-builder in resources/fonts.
// Source, in this order: the zip given as argument, the local build of `bin/build fonts`
// (.tdesk-out/fonts/<version>/twake-fonts.zip), else FONTS.url. Without any (pack not built nor published), it
// warns and exits 0: the app then takes the fonts from the platform's server, as before; --required makes it fail.
// Usage: node scripts/fetch-fonts.mjs [twake-fonts.zip] [--required]
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(APP, 'src/office/fonts.ts'), 'utf8');
const version = src.match(/version: '([^']+)'/)[1];
const sha512 = src.match(/sha512: '([0-9a-f]+)'/)[1];
const url = src.match(/url: '([^']+)'/)[1];
const args = process.argv.slice(2);
const required = args.includes('--required');
const given = args.find(a => !a.startsWith('--'));
const dest = path.join(APP, 'vendor', 'fonts', version);
if (fs.existsSync(path.join(dest, 'sdkjs', 'common', 'AllFonts.js'))) { console.log(`fonts ${version} already in ${dest}`); process.exit(0); }

let zip = null;
const local = path.join(APP, '..', '.tdesk-out', 'fonts', version, 'twake-fonts.zip');
if (given) zip = fs.readFileSync(given);
else if (fs.existsSync(local)) { console.log(`local build ${local}`); zip = fs.readFileSync(local); }
else {
  console.log(`downloading ${url}`);
  const r = await fetch(url).catch(e => ({ ok: false, status: String(e) }));
  if (r.ok) zip = Buffer.from(await r.arrayBuffer());
  else {
    const msg = `font pack ${version} not available (${url}: ${r.status}); build it with \`bin/build fonts\``;
    if (required) throw new Error(msg);
    console.warn(`WARNING: ${msg}. The app will take the editor fonts from the platform's server.`);
    process.exit(0);
  }
}
const got = crypto.createHash('sha512').update(zip).digest('hex');
if (got !== sha512) throw new Error(`twake-fonts.zip sha512 mismatch: ${got} (expected ${sha512}, src/office/fonts.ts)`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fonts-'));
fs.writeFileSync(path.join(tmp, 'twake-fonts.zip'), zip);
fs.mkdirSync(path.join(tmp, 'out'));
if (process.platform === 'win32') execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', path.join(tmp, 'twake-fonts.zip'), '-C', path.join(tmp, 'out')]);
else execFileSync('python3', ['-I', '-m', 'zipfile', '-e', path.join(tmp, 'twake-fonts.zip'), path.join(tmp, 'out')]);
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.cpSync(path.join(tmp, 'out'), dest, { recursive: true });
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`fonts ${version} -> ${dest}`);
