// Installs the x2t WebAssembly build shipped with the app (version pinned in src/office/x2t.ts, sha512 checked)
// into vendor/x2t/<version>/ (git-ignored). The editors themselves are NOT shipped: they are downloaded from the
// connected platform's OnlyOffice server at run time (docs/architecture/onlyoffice.md § 9 ter).
// x2t.zip is taken from, in this order: the argument; the local build of `bin/build x2t` (infra/x2t-wasm,
// .tdesk-out/x2t/<version>/x2t.zip); the published copy (X2T.url).
// Usage: node scripts/fetch-x2t.mjs [local x2t.zip]
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // (URL.pathname is wrong on Windows)
const src = fs.readFileSync(path.join(APP, 'src/office/x2t.ts'), 'utf8');
const version = src.match(/version: '([^']+)'/)[1];
const sha512 = src.match(/sha512: '([0-9a-f]+)'/)[1];
const url = src.match(/url: '([^']*)'/)?.[1] ?? '';
const source = src.match(/source: '([^']*)'/)?.[1] ?? '';
const localBuild = path.join(APP, '..', '.tdesk-out', 'x2t', version, 'x2t.zip');
const dest = path.join(APP, 'vendor', 'x2t', version);
// x2t.js is an Emscripten CommonJS build, and app/package.json says "type": "module".
const cjs = () => fs.writeFileSync(path.join(dest, 'package.json'), '{ "type": "commonjs" }\n');
if (fs.existsSync(path.join(dest, 'x2t.wasm'))) { cjs(); console.log(`x2t ${version} already in ${dest}`); process.exit(0); }

let zip;
if (process.argv[2]) zip = fs.readFileSync(process.argv[2]);
else if (fs.existsSync(localBuild)) { console.log(`local build ${localBuild}`); zip = fs.readFileSync(localBuild); }
else {
  if (!url) throw new Error(`x2t ${version} is not published yet: build it with \`bin/build x2t\` (infra/x2t-wasm)`);
  console.log(`downloading ${url}`);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  zip = Buffer.from(await r.arrayBuffer());
}
const got = crypto.createHash('sha512').update(zip).digest('hex');
if (got !== sha512) throw new Error(`x2t.zip sha512 mismatch: ${got}`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x2t-'));
fs.writeFileSync(path.join(tmp, 'x2t.zip'), zip);
fs.mkdirSync(path.join(tmp, 'out'));
// Windows (CI job windows-packages): the system's bsdtar reads zip files; elsewhere python3's zipfile.
if (process.platform === 'win32') execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', path.join(tmp, 'x2t.zip'), '-C', path.join(tmp, 'out')]);
else execFileSync('python3', ['-I', '-m', 'zipfile', '-e', path.join(tmp, 'x2t.zip'), path.join(tmp, 'out')]);
const inner = fs.existsSync(path.join(tmp, 'out', 'x2t.wasm')) ? path.join(tmp, 'out') : path.join(tmp, 'out', 'x2t');
fs.mkdirSync(dest, { recursive: true });
for (const f of ['x2t.js', 'x2t.wasm']) fs.copyFileSync(path.join(inner, f), path.join(dest, f));
cjs();
fs.writeFileSync(path.join(dest, 'VERSION'), `${version}\nsha512(x2t.zip)=${sha512}\n${source}\nAGPL-3.0-only (ONLYOFFICE/core, Ascensio System SIA)\n`);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`x2t ${version} -> ${dest}`);
