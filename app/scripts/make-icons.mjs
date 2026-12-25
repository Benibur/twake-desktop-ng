// Renders the application icon (drawn in code, src/main/icons.ts: no binary asset in the repo) as PNG files
// for the packages: dist/icons/<size>x<size>.png (electron-builder's linux.icon directory), dist/icons/icon.ico (Windows)
// and, on a Mac, dist/icons/icon.icns.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const out = path.resolve('dist/icons');
fs.mkdirSync(out, { recursive: true });
const tmp = path.join(out, '.icons.cjs');
await build({ entryPoints: ['src/main/icons.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: tmp, logLevel: 'warning' });
const { iconPng, macIconPng } = createRequire(import.meta.url)(tmp);
for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) fs.writeFileSync(path.join(out, `${size}x${size}.png`), iconPng(size));
// Windows: icon.ico with PNG-compressed entries (supported since Vista), 16 to 256 px.
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = icoSizes.map(s => iconPng(s));
const header = Buffer.alloc(6 + 16 * pngs.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
let offset = header.length;
pngs.forEach((png, i) => {
  const e = 6 + 16 * i, s = icoSizes[i] >= 256 ? 0 : icoSizes[i];
  header.writeUInt8(s, e); header.writeUInt8(s, e + 1); header.writeUInt8(0, e + 2); header.writeUInt8(0, e + 3);
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(png.length, e + 8); header.writeUInt32LE(offset, e + 12);
  offset += png.length;
});
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, ...pngs]));
// macOS: icon.icns, put together by Apple's own tool, which only a Mac has.
if (process.platform === 'darwin') {
  const set = path.join(out, 'icon.iconset');
  fs.mkdirSync(set, { recursive: true });
  const drawn = new Map([16, 32, 64, 128, 256, 512, 1024].map(size => [size, macIconPng(size)]));
  for (const size of [16, 32, 128, 256, 512]) {
    fs.writeFileSync(path.join(set, `icon_${size}x${size}.png`), drawn.get(size));
    fs.writeFileSync(path.join(set, `icon_${size}x${size}@2x.png`), drawn.get(size * 2));
  }
  execFileSync('iconutil', ['--convert', 'icns', '--output', path.join(out, 'icon.icns'), set]);
  fs.rmSync(set, { recursive: true });
}
fs.rmSync(tmp);
console.log(`icons -> ${out}`);
