// OnlyOffice adapter of the "Office engine" interface (../../engine.ts, ADR 026).
//   local editor: the unmodified web editors (web-apps + sdkjs) downloaded from the platform's OnlyOffice server
//   (assets.ts), served by the privileged scheme oo:// (no TCP port), with a fake socket.io client injected into
//   the editor frame (web/fake-io.js) that plays the document server for a single local user, and x2t-wasm
//   (utilityProcess, ../../x2t.ts) for OOXML <-> internal format.
//   online editor: the platform's own Document Server, configured from GET /office/:id/open (like Twake Drive);
//   observed through sdkjs' public callbacks (watch scripts), read from its memory with asc_nativeGetFile().
//   host page: the generic page (../../web/editor.*) + web/editor-onlyoffice.js (DocsAPI.DocEditor).
// URL layout of oo://
//   oo://app/local/<file>                       host pages (online editor), from dist/office/web
//   oo://b-<build>/local/<file>                 host pages (local editor): same origin as the editor frame
//   oo://…/local/onlyoffice/<file>              this engine's web files (web/ here, copied by build-main.mjs)
//   oo://b-<build>/(web-apps|sdkjs|fonts|dictionaries)/…   editor assets of that build (cache, fetch-through);
//                                                          fonts, AllFonts.js and font thumbnails from the app's font pack
//   oo://b-<build>/doc/<key>/Editor.bin|media/<name>        documents converted by x2t
//   POST oo://b-<build>/upload/<key>            image insertion (stored as media/<name>, like the DS)
import type { CustomScheme, Protocol } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { Compat, Converter, EditorBuild, LocalDocument, OfficeEngine, OfficeExt, OnlineConfig, PrefetchResult } from '../../engine';
import type { FontPack } from '../../fonts';
import { isFontAsset } from '../../fonts';
import { x2tCompat } from '../../x2t';
import { AssetCache, assetPath } from './assets';
import type { Fetcher } from './assets';
import { binContains, internalFormatOf } from './format';

export const SCHEME = 'oo';
/** Where this engine's web files are served, under /local/ (build-main.mjs copies web/ there). */
export const WEB_DIR = 'onlyoffice';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.bin': 'application/octet-stream', '.txt': 'text/plain', '.xml': 'application/xml',
  '.dic': 'text/plain', '.aff': 'text/plain',
};
export const DOCUMENT_TYPE = { docx: 'word', xlsx: 'cell', pptx: 'slide' } as const;

/** Privileged scheme of the local editor (registered before app 'ready' with the other engines', registry.ts). */
export const ONLYOFFICE_SCHEME: CustomScheme = {
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, allowServiceWorkers: false },
};

/** sdkjs editor API object in an editor frame (word / slide: Asc.editor or editor, cell: editorCell). */
const EDITOR_API = '((window.Asc && Asc.editor) || window.editor || window.editorCell)';

export const buildHost = (b: EditorBuild) => `b-${b.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;

function respond(body: Uint8Array | string | null, type: string | undefined, status = 200) {
  return new Response(body as unknown as BodyInit, { status, headers: { 'content-type': type ?? 'application/octet-stream', 'cache-control': 'no-store' } });
}

/** Does the platform's GET /office/:id/open answer carry an OnlyOffice (Document Server) configuration? */
export function isOnlyOfficeAnswer(answer: unknown): boolean {
  const oo = (answer as { data?: { attributes?: { onlyoffice?: { url?: unknown } } } } | null)?.data?.attributes?.onlyoffice;
  return !!oo && typeof oo.url === 'string';
}

export interface OnlyOfficeOptions {
  cacheRoot: string;               // <userData>/office/editors/onlyoffice
  webDir: string;                  // dist/office/web
  fetcher: Fetcher;                // net.fetch
  converter: Converter & { stats?: Record<string, number> };
  converterDir?: string;           // where the x2t build lives (diagnostics)
  isOnline: () => boolean;         // fetch-through allowed
  fonts?: FontPack | null;         // the app's free font pack: replaces the server's fonts (AllFonts.js, fonts/, thumbnails)
  log: (e: string, d?: Record<string, unknown>) => void;
}

export class OnlyOfficeEngine implements OfficeEngine {
  readonly id = 'onlyoffice';
  readonly label = 'ONLYOFFICE';
  readonly licenseNotice = 'Éditeur basé sur ONLYOFFICE Docs (© Ascensio System SIA), logiciel libre sous licence GNU AGPL v3 avec '
    + 'conditions supplémentaires (section 7). Twake Desktop NG utilise les éditeurs non modifiés, fournis par le serveur '
    + 'OnlyOffice de votre plateforme Twake. Code source et licence : https://github.com/ONLYOFFICE/web-apps, '
    + 'https://github.com/ONLYOFFICE/sdkjs. ONLYOFFICE est une marque d\'Ascensio System SIA ; aucun droit sur la marque n\'est concédé. '
    + 'Polices de l\'éditeur local : polices libres livrées avec Twake Desktop NG (Liberation, Carlito, Caladea, DejaVu, Noto…), '
    + 'licences dans le fichier fonts/NOTICE.md des ressources de l\'application.';
  readonly scheme = SCHEME;
  readonly editorFrameName = 'frameEditor';
  readonly extractExpression = `${EDITOR_API}.asc_nativeGetFile()`;
  readonly changeCountExpression = 'window.__tdoServer ? window.__tdoServer.changeEvents : -1';
  readonly editorScript = `/local/${WEB_DIR}/editor-onlyoffice.js`;
  // Online editor observed with its public callbacks: participants (avatars, D2 bis "alone") and disconnection.
  readonly watchInstallScript = `(() => {
      const a = ${EDITOR_API};
      const W = window.__tdoWatch = { users: null, disconnected: false, events: [] };
      const A = Asc.c_oAscAsyncAction;
      a.asc_registerCallback('asc_onCoAuthoringDisconnect', () => { W.disconnected = true; W.events.push('coAuthoringDisconnect'); });
      a.asc_registerCallback('asc_onStartAction', (t, id) => { if (id === A.Disconnect) { W.disconnected = true; W.events.push('startDisconnect'); } });
      a.asc_registerCallback('asc_onEndAction', (t, id) => { if (id === A.Disconnect) { W.disconnected = false; W.events.push('endDisconnect'); } });
      a.asc_registerCallback('asc_onAuthParticipantsChanged', users => {
        W.users = Object.values(users || {}).map(u => ({ name: u.asc_getUserName ? u.asc_getUserName() : '', view: !!(u.asc_getView && u.asc_getView()) })); });
      a.asc_coAuthoringGetUsers();
      return true; })()`;
  readonly watchPollScript = `(() => { const W = window.__tdoWatch; if (!W) return null;
        try { ${EDITOR_API}.asc_coAuthoringGetUsers(); } catch (e) {}
        return { users: W.users, disconnected: W.disconnected, events: W.events.splice(0) }; })()`;
  readonly assets: AssetCache;
  readonly converter: Converter;
  private docs = new Map<string, LocalDocument & { build: EditorBuild }>();
  private builds_ = new Map<string, EditorBuild>(); // host -> build

  constructor(private readonly o: OnlyOfficeOptions) {
    this.assets = new AssetCache(o.cacheRoot, o.fetcher, o.log, !!o.fonts);
    this.converter = o.converter;
  }

  // ---------------------------------------------------------------- editor assets (assets.ts)
  detectBuild(serverUrl: string) { return this.assets.detect(serverUrl); }
  prefetch(build: EditorBuild, onProgress?: (p: { done: number; total: number; bytes: number }) => void): Promise<PrefetchResult> { return this.assets.prefetch(build, onProgress); }
  cachedBuild(serverUrl?: string) { return this.assets.cachedBuild(serverUrl); }
  builds() { return this.assets.builds(); }
  buildDir(build: EditorBuild) { return this.assets.dir(build); }
  pruneBuilds(keep: number) { this.assets.prune(keep); }

  // ---------------------------------------------------------------- converter, host page, diagnostics
  compat(editorVersion: string, format?: string | null): Compat { return x2tCompat(editorVersion, format); }
  hostPageUrl() { return `${SCHEME}://app/local/editor.html`; }
  diagnostics() {
    return { converter: { ...this.o.converter.info(), ...(this.o.converter.stats ?? {}), dir: this.o.converterDir }, fonts: this.o.fonts?.info() ?? null };
  }
  dispose() { this.o.converter.dispose?.(); }

  // ---------------------------------------------------------------- online editor
  onlineConfig(answer: unknown): OnlineConfig {
    const a = (answer as { data: { attributes: { public_name?: string; onlyoffice?: Record<string, unknown> } } }).data.attributes;
    const oo = a.onlyoffice as { url: string; token: string; documentType: string; document: { key: string }; editor: Record<string, unknown> } | undefined;
    if (!oo) throw new Error('la plateforme n\'a pas renvoyé de configuration OnlyOffice');
    const serverUrl = oo.url.replace(/\/$/, '');
    return {
      serverUrl, apiUrl: `${serverUrl}/web-apps/apps/api/documents/api.js`, key: oo.document.key, publicName: a.public_name ?? '',
      config: { document: oo.document, documentType: oo.documentType, token: oo.token, editorConfig: { ...oo.editor, user: { name: a.public_name } } },
    };
  }

  internalFormat(bin: string | Uint8Array): string | null { return internalFormatOf(bin); }
  documentContains(bin: string, text: string) { return binContains(bin, text); }

  // ---------------------------------------------------------------- local editor (oo:// + fake document server)
  registerProtocol(protocol: Protocol) { protocol.handle(SCHEME, req => this.handle(req)); }

  addDocument(doc: LocalDocument, build: EditorBuild): string {
    const host = buildHost(build);
    this.builds_.set(host, build);
    this.docs.set(doc.key, { ...doc, build });
    this.assets.touch(build);
    return `${SCHEME}://${host}/local/editor.html`;
  }
  localPageInfo(doc: { key: string; ext: OfficeExt }, pageUrl: string, build: EditorBuild) {
    return { documentType: DOCUMENT_TYPE[doc.ext], docUrl: pageUrl.replace(/\/local\/editor\.html$/, `/doc/${doc.key}/Editor.bin`), buildVersion: build.version.split('-')[0] };
  }
  dropDocument(key: string) { this.docs.delete(key); }
  documentMedia(key: string) { return this.docs.get(key)?.media ?? {}; }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/local/')) {
      const f = path.join(this.o.webDir, p.slice(7));
      if (!f.startsWith(this.o.webDir + path.sep)) return respond('forbidden', 'text/plain', 403);
      try { return respond(await fs.promises.readFile(f), MIME[path.extname(f).toLowerCase()]); } catch { return respond('not found', 'text/plain', 404); }
    }
    let m = /^\/doc\/([^/]+)\/(.+)$/.exec(p);
    if (m) {
      const d = this.docs.get(m[1]);
      if (!d) return respond('no doc', 'text/plain', 404);
      if (m[2] === 'Editor.bin') return respond(Buffer.from(d.bin), 'application/octet-stream');
      const media = m[2].startsWith('media/') ? d.media[m[2].slice(6)] : undefined;
      return media ? respond(Buffer.from(media), MIME[path.extname(m[2]).toLowerCase()]) : respond('no such part', 'text/plain', 404);
    }
    m = /^\/upload\/([^/]+)/.exec(p);
    if (m && request.method === 'POST') {
      const d = this.docs.get(m[1]);
      if (!d) return respond('no doc', 'text/plain', 404);
      const buf = Buffer.from(await request.arrayBuffer());
      const ext = buf[0] === 0x89 ? 'png' : buf[0] === 0xff ? 'jpg' : buf.subarray(0, 3).toString() === 'GIF' ? 'gif' : null;
      if (!ext) return respond('unsupported image', 'text/plain', 415);
      const name = `upload${Object.keys(d.media).length + 1}_${Date.now().toString(36)}.${ext}`;
      d.media[name] = buf;
      this.o.log('local-image-upload', { name, bytes: buf.length });
      return respond(JSON.stringify({ [`media/${name}`]: `${SCHEME}://${url.host}/doc/${m[1]}/media/${name}` }), 'application/json');
    }
    const build = this.builds_.get(url.host);
    const rel = assetPath(url.pathname);
    if (!build || !rel) { this.o.log('oo-403', { url: request.url.slice(0, 200) }); return respond('forbidden', 'text/plain', 403); }
    // Fonts: from the app's pack only (never the server's, which may hold non-redistributable fonts).
    let body = this.o.fonts && isFontAsset(rel) ? await this.o.fonts.read(rel) : await this.assets.read(build, rel, this.o.isOnline());
    if (!body) return respond('not found', 'text/plain', 404);
    if (this.o.fonts && rel.startsWith('fonts/')) this.o.log('office-font', { file: rel.slice(6) }); // which fonts a document uses
    if (/^web-apps\/apps\/[a-z]+editor\/main\/index(_loader)?\.html$/.test(rel)) {
      // The only change to the editor: our fake document server is loaded before sdkjs (window.io).
      body = Buffer.from(body.toString('utf8').replace('<head>', `<head><script src="/local/${WEB_DIR}/fake-io.js"></script>`));
    }
    return respond(body, MIME[path.extname(rel).toLowerCase()]);
  }
}
