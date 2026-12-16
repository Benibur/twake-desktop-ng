// Files of the Twake Drive web application, prefetched in the background while online (lot 8, applications-pwa.md
// § 9 quinquies): the first offline opening of the Drive window works even when Drive was never opened online on this
// computer, including the features whose files are loaded on first use (bundler chunks, PDF viewer…).
// The platform gives the whole application as a package: `GET /apps/drive/download/<version>` (scope io.cozy.apps:GET,
// that of the device), a redirect to the registry's tarball (gzip) for an application installed from the registry.
// The files kept are bounded (APP_FILES_MAX_BYTES) and replaced when the version of Drive changes. The application
// page itself is a template rendered by the platform (token, locale…): it comes from a background visit instead
// (windows.ts). No Electron import here (unit tests).
import zlib from 'node:zlib';

export interface TarEntry { path: string; data: Buffer }

/** Entries (regular files) of a tar archive: ustar, GNU long names (`L`) and pax paths (`x`). */
export function readTar(buf: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  let longName: string | null = null;
  const str = (b: Buffer) => { const z = b.indexOf(0); return b.subarray(0, z < 0 ? b.length : z).toString('utf8'); };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every(x => x === 0)) break; // end of archive
    const size = parseInt(str(h.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(h.subarray(345, 500));
    let name = str(h.subarray(0, 100));
    if (str(h.subarray(257, 262)) === 'ustar' && prefix) name = `${prefix}/${name}`;
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = str(data); continue; }
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      if (m) longName = m[1];
      continue;
    }
    if (longName) { name = longName; longName = null; }
    if (type !== '0' && type !== '\0' && type !== '7') continue; // directories, links…
    out.push({ path: name.replace(/^\.\//, '').replace(/^package\//, ''), data: Buffer.from(data) });
  }
  return out;
}

/** Upper bound of the files of the application kept for offline use (Drive 1.113: 23 MB kept of 30 MB). */
export const APP_FILES_MAX_BYTES = 64 * 1024 * 1024;
/** Upper bound of the downloaded package (compressed). */
export const APP_PACKAGE_MAX_BYTES = 64 * 1024 * 1024;

/** Files of the package served by the application's host that the page may load: scripts, styles, fonts, images,
 *  WebAssembly… (not the page templates, the server-side services, licences or source maps). */
export function isAppAsset(p: string): boolean {
  if (!/^(static|assets|favicons)\//.test(p) && p !== 'favicon.ico') return false;
  return !/(\.map|\.LICENSE\.txt|\.br|\.gz)$/i.test(p) && !/(^|\/)index\.html$/.test(p);
}

const TYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json',
  wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  ico: 'image/x-icon', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8', xml: 'application/xml', pdf: 'application/pdf', webmanifest: 'application/manifest+json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export const contentTypeOf = (p: string) => TYPES[(p.split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream';

/** The application's files to keep from a package (gzip tar or plain tar), within `maxBytes` (the first ones in
 *  the archive order: scripts and styles come before the larger optional files in practice; a file that does not
 *  fit is skipped, the next ones may). */
export function appFilesOf(pkg: Buffer, maxBytes = APP_FILES_MAX_BYTES): { files: TarEntry[]; skipped: number; bytes: number } {
  const tar = pkg[0] === 0x1f && pkg[1] === 0x8b ? zlib.gunzipSync(pkg, { maxOutputLength: 512 * 1024 * 1024 }) : pkg;
  const files: TarEntry[] = [];
  let bytes = 0, skipped = 0;
  // Scripts and styles first: without them the application does not start at all.
  const all = readTar(tar).filter(e => isAppAsset(e.path));
  const rank = (p: string) => (/\.(m?js|css)$/.test(p) ? 0 : 1);
  all.sort((a, b) => rank(a.path) - rank(b.path));
  for (const e of all) {
    if (bytes + e.data.length > maxBytes) { skipped++; continue; }
    files.push(e);
    bytes += e.data.length;
  }
  return { files, skipped, bytes };
}
