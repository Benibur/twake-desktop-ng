// Renders the application icon (drawn in code, src/main/icons.ts: no binary asset in the repo) as PNG files
// for the packages: dist/icons/<size>x<size>.png (electron-builder's linux.icon directory) and dist/icons/icon.ico (Windows).
import { build } from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const out = path.resolve('dist/icons');
fs.mkdirSync(out, { recursive: true });
const tmp = path.join(out, '.icons.cjs');
await build({ entryPoints: ['src/main/icons.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: tmp, logLevel: 'warning' });
const { iconPng, encodeIco } = createRequire(import.meta.url)(tmp);
for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) fs.writeFileSync(path.join(out, `${size}x${size}.png`), iconPng(size));
// Windows: icon.ico with PNG-compressed entries (supported since Vista), 16 to 256 px.
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
fs.writeFileSync(path.join(out, 'icon.ico'), encodeIco(icoSizes.map(size => ({ size, png: iconPng(size) }))));
fs.rmSync(tmp);
console.log(`icons -> ${out}`);
