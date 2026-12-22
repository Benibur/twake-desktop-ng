// Generates the "pruned set" of OnlyOffice editor files that Twake Desktop NG downloads from the connected
// platform's OnlyOffice server and caches for the local (offline) editor: src/office/engines/onlyoffice/manifest.json.
// Fonts are not listed: they are taken from the server's AllFonts.js at download time.
// Source: the file tree of a Document Server (the test stack's container by default), relative paths only.
// A path missing on another server version is skipped at download time (404), and a file the editor asks for
// that is not in the set is fetched on demand while online (fetch-through): the list does not need to be exact
// for every version, it only decides what is available on the FIRST offline use.
// Usage: node scripts/office-manifest.mjs [container]      (default tdesk-stack-onlyoffice-1)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const container = process.argv[2] || 'tdesk-stack-onlyoffice-1';
const ROOT = '/var/www/onlyoffice/documentserver';
const out = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/office/engines/onlyoffice/manifest.json');
const list = execFileSync('docker', ['exec', container, 'sh', '-c',
  `cd ${ROOT} && find web-apps sdkjs dictionaries/fr_FR dictionaries/en_US -type f -printf '%s %p\\n'`], { encoding: 'utf8', maxBuffer: 64 << 20 });
const version = execFileSync('docker', ['exec', container, 'dpkg-query', '-W', '-f', '${Version}', 'onlyoffice-documentserver'], { encoding: 'utf8' }).trim();

// What the desktop ("main") editors of word / cell / slide never need offline.
const EXCLUDE = [
  /\.(gz|br|map|tpl)$/,                                     // precompressed copies, source maps, templates
  /\/(mobile|embed|forms|ie)\//,                            // other editor flavours
  /^web-apps\/apps\/(pdfeditor|visioeditor)\//,
  /^web-apps\/apps\/api\/documents\/(preload|cache-scripts)\.html$/,
  /\/resources\/help\//,                                    // help pages (online only)
  /^web-apps\/vendor\/monaco\//,                            // macro editor
  /^sdkjs\/(pdf|visio)\//,
  /^sdkjs\/[a-z]+\/sdk-all\.(bin|cache)$/,
  /^sdkjs\/common\/serviceworker\//,
  /_ie\.js$/,                                               // Internet Explorer fallbacks of the wasm engines
  /^sdkjs\/slide\/themes\/src\//,                           // sources of the built-in themes (theme.bin is used)
  /^sdkjs\/common\/Native\//,                               // native (desktop/mobile app) host only
  // UI translations: French and English only (the app's languages); others are fetched on demand online.
  /\/(locale|formula-lang)\/(?!(en|fr)([._-][^/]*)?$)[^/]+$/,
];
const files = [];
let bytes = 0;
for (const line of list.split('\n').filter(Boolean)) {
  const i = line.indexOf(' ');
  const size = Number(line.slice(0, i)), p = line.slice(i + 1);
  if (EXCLUDE.some(re => re.test(p))) continue;
  files.push(p); bytes += size;
}
files.sort();
fs.writeFileSync(out, JSON.stringify({ generatedFrom: `onlyoffice-documentserver ${version}`, files: files.length, bytes, paths: files }) + '\n');
console.log(`${files.length} files, ${(bytes / 1e6).toFixed(1)} MB -> ${out}`);
