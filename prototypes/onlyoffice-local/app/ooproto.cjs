// oo://editor/... protocol shared by the offline spike (main.cjs) and the online <-> local switch (switch.cjs).
//   /web-apps /sdkjs /fonts /dictionaries  -> prebuilt editors copied from the Document Server (vendor/ds)
//   /local/*                              -> app/web (host pages, fake-io.js)
//   /doc/<key>/Editor.bin, /doc/<key>/media/*  -> documents converted by x2t-wasm, kept in `docs`
//   POST /upload/<key>                    -> image insertion (stored as media/<name>, like the DS)
// The fake document server (web/fake-io.js) is injected into the editor's index.html when served.
const { protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.bin': 'application/octet-stream', '.txt': 'text/plain', '.xml': 'application/xml',
};
const TYPES = { docx: 'word', xlsx: 'cell', pptx: 'slide' };

// Must run before app 'ready'.
function registerScheme() {
  protocol.registerSchemesAsPrivileged([{
    scheme: 'oo',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, allowServiceWorkers: false },
  }]);
}

function respond(body, type, status = 200) {
  return new Response(body, { status, headers: { 'content-type': type || 'application/octet-stream', 'cache-control': 'no-store' } });
}

// docs: Map key -> { editorBin, media: { name: Buffer }, ext, name }
function makeHandler({ DS, WEB, docs, log }) {
  return async function handle(request) {
    const url = new URL(request.url);
    // The DS build bakes a cache-busting prefix into api.js ("/10.0.0-<hash>/web-apps/..."): strip it.
    const p = decodeURIComponent(url.pathname).replace(/^\/\d+\.\d+\.\d+-[0-9a-f]+\//, '/');
    let m = p.match(/^\/doc\/([^/]+)\/(.+)$/);
    if (m) {
      const d = docs.get(m[1]);
      if (!d) return respond('no doc', 'text/plain', 404);
      if (m[2] === 'Editor.bin') return respond(d.editorBin, 'application/octet-stream');
      const media = m[2].startsWith('media/') && d.media[m[2].slice(6)];
      if (media) return respond(media, MIME[path.extname(m[2]).toLowerCase()]);
      return respond('no such part', 'text/plain', 404);
    }
    m = p.match(/^\/upload\/([^/]+)/);
    if (m && request.method === 'POST') {
      const d = docs.get(m[1]);
      if (!d) return respond('no doc', 'text/plain', 404);
      const buf = Buffer.from(await request.arrayBuffer());
      const ext = buf[0] === 0x89 ? 'png' : buf[0] === 0xff ? 'jpg' : buf.slice(0, 3).toString() === 'GIF' ? 'gif' : null;
      if (!ext) return respond('unsupported image', 'text/plain', 415);
      const name = `upload${Object.keys(d.media).length + 1}_${Date.now().toString(36)}.${ext}`;
      d.media[name] = buf;
      log('upload', { name, bytes: buf.length });
      return respond(JSON.stringify({ ['media/' + name]: `oo://editor/doc/${m[1]}/media/${name}` }), 'application/json');
    }
    let fsPath;
    if (p.startsWith('/local/')) fsPath = path.join(WEB, p.slice(7));
    else if (/^\/(web-apps|sdkjs|sdkjs-plugins|fonts|dictionaries)\//.test(p)) fsPath = path.join(DS, p);
    if (!fsPath || !fsPath.startsWith(p.startsWith('/local/') ? WEB : DS)) {
      log('403', { url: request.url.slice(0, 200) });
      return respond('forbidden', 'text/plain', 403);
    }
    let body;
    try { body = await fs.promises.readFile(fsPath); } catch {
      log('404', { path: p });
      return respond('not found', 'text/plain', 404);
    }
    const ext = path.extname(fsPath).toLowerCase();
    if (/^\/web-apps\/apps\/[a-z]+editor\/main\/index(_loader)?\.html$/.test(p)) {
      body = body.toString('utf8').replace('<head>', '<head><script src="/local/fake-io.js"></script>');
      log('inject', { path: p });
    }
    return respond(body, MIME[ext]);
  };
}

module.exports = { registerScheme, makeHandler, respond, MIME, TYPES };
