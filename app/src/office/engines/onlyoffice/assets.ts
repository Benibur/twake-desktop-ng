// Editor assets taken from the connected platform's OnlyOffice server (docs/architecture/onlyoffice.md § 9 ter):
// web-apps + sdkjs (pruned set, manifest.json) + 2 dictionaries, cached per editor build under
// <userData>/office/editors/onlyoffice/<build id>/. No editor is bundled with the app. Fonts: the app's own free
// font pack (../../fonts.ts) when present, and then nothing font-related is downloaded (`ownFonts`); without it
// (dev builds), the fonts listed by the server's AllFonts.js, as before.
//   - build = version of api.js ("10.0.0-169", from `_dc=`) + the hash baked in its asset URLs ("/10.0.0-<hash>/");
//   - prefetch: once per build, in the background, while online (≈ 135 MB + fonts, concurrency 8, atomic writes);
//   - fetch-through: a file not in the cache is fetched from the server when online and kept (lazy completion);
//   - a build is "complete" (usable offline) once its prefetch finished; the newest complete build is used to
//     open a document offline.
import fs from 'node:fs';
import path from 'node:path';
import type { EditorBuild, PrefetchResult } from '../../engine';
import { isFontAsset } from '../../fonts';
import manifest from './manifest.json';

export type Fetcher = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }>;

export const ENGINE_ID = 'onlyoffice';
const API_JS = 'web-apps/apps/api/documents/api.js';
const ALL_FONTS = 'sdkjs/common/AllFonts.js';

/** Parses the editor build out of the server's api.js. */
export function parseApiJs(text: string, serverUrl: string): EditorBuild {
  const version = /[?&]_dc=([0-9][0-9.]*-?[0-9a-z]*)/.exec(text)?.[1];
  const verPath = /const ver = '\/([0-9][0-9.]*)-([0-9a-f]+)'/.exec(text);
  if (!version) throw new Error('api.js : version introuvable');
  const hash = verPath?.[2] ?? 'nohash';
  return { engine: ENGINE_ID, version, hash, id: `${version}-${hash.slice(0, 8)}`.replace(/[^0-9a-zA-Z.-]/g, '_'), serverUrl: serverUrl.replace(/\/$/, '') };
}

/** Font files listed by AllFonts.js (window["__fonts_files"] = ["000", …]). */
export function parseFontFiles(allFontsJs: string): string[] {
  const m = /__fonts_files"\]\s*=\s*\[([^\]]*)\]/.exec(allFontsJs);
  if (!m) return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1]).filter(f => /^[\w.-]+$/.test(f));
}

/** Relative path of an asset request, or null if it is not an editor asset ("/10.0.0-<hash>/" prefix stripped). */
export function assetPath(pathname: string): string | null {
  const p = decodeURIComponent(pathname).replace(/^\/\d+\.\d+\.\d+-[0-9a-f]+\//, '/').replace(/^\/+/, '');
  if (!/^(web-apps|sdkjs|sdkjs-plugins|fonts|dictionaries)\//.test(p)) return null;
  if (p.split('/').some(s => s === '..' || s === '')) return null;
  return p;
}

interface BuildMeta { build: EditorBuild; complete: boolean; files: number; bytes: number; fonts: number; missing: string[]; at: string; lastUsed?: string }

export class AssetCache {
  private inflight = new Map<string, Promise<Buffer | null>>();
  private prefetching = new Map<string, Promise<PrefetchResult>>();

  constructor(readonly root: string, private readonly fetcher: Fetcher, private readonly log: (e: string, d?: Record<string, unknown>) => void,
    private readonly ownFonts = false) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  dir(build: EditorBuild) { return path.join(this.root, build.id); }
  private metaFile(build: EditorBuild) { return path.join(this.dir(build), 'build.json'); }

  meta(build: EditorBuild): BuildMeta | null {
    try { return JSON.parse(fs.readFileSync(this.metaFile(build), 'utf8')); } catch { return null; }
  }
  private writeMeta(m: BuildMeta) {
    fs.mkdirSync(this.dir(m.build), { recursive: true });
    const f = this.metaFile(m.build);
    fs.writeFileSync(f + '.tmp', JSON.stringify(m, null, 1));
    fs.renameSync(f + '.tmp', f);
  }

  /** All cached builds (complete or not), newest first. */
  builds(): BuildMeta[] {
    let names: string[] = [];
    try { names = fs.readdirSync(this.root); } catch { return []; }
    const out: BuildMeta[] = [];
    for (const n of names) {
      try { out.push(JSON.parse(fs.readFileSync(path.join(this.root, n, 'build.json'), 'utf8'))); } catch { /* partial */ }
    }
    return out.sort((a, b) => (b.lastUsed ?? b.at).localeCompare(a.lastUsed ?? a.at));
  }

  cachedBuild(serverUrl?: string): EditorBuild | null {
    const complete = this.builds().filter(b => b.complete);
    const own = serverUrl ? complete.find(b => b.build.serverUrl === serverUrl.replace(/\/$/, '')) : undefined;
    return (own ?? complete[0])?.build ?? null;
  }

  async detect(serverUrl: string): Promise<EditorBuild> {
    const base = serverUrl.replace(/\/$/, '');
    const r = await this.fetcher(`${base}/${API_JS}`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`${base}/${API_JS} : ${r.status}`);
    const text = await r.text();
    const build = parseApiJs(text, base);
    const dest = path.join(this.dir(build), API_JS);
    if (!fs.existsSync(dest)) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, text); }
    if (!this.meta(build)) this.writeMeta({ build, complete: false, files: 0, bytes: 0, fonts: 0, missing: [], at: new Date().toISOString() });
    return build;
  }

  private async download(build: EditorBuild, rel: string, timeoutMs = 30000): Promise<Buffer | null> {
    const dest = path.join(this.dir(build), rel);
    const key = `${build.id}/${rel}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = (async () => {
      const r = await this.fetcher(`${build.serverUrl}/${rel.split('/').map(encodeURIComponent).join('/')}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 404 || r.status === 403) return null; // absent, or refused by the server (e.g. extension-less theme files)
      if (!r.ok) throw new Error(`${rel} : ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dest);
      return buf;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /**
   * File of a build: from the cache, else (fetch-through) from the server when `online`.
   * Returns null when not available (offline miss or 404).
   */
  async read(build: EditorBuild, rel: string, online: boolean): Promise<Buffer | null> {
    const f = path.join(this.dir(build), rel);
    try { return await fs.promises.readFile(f); } catch { /* miss */ }
    if (!online) { this.log('asset-miss-offline', { build: build.id, path: rel }); return null; }
    try {
      const b = await this.download(build, rel, 15000);
      this.log('asset-fetch-through', { build: build.id, path: rel, bytes: b?.length ?? null });
      return b;
    } catch (e) {
      this.log('asset-fetch-failed', { build: build.id, path: rel, error: String(e) });
      return null;
    }
  }

  /** Downloads the pruned set + fonts of a build (once; concurrent callers share the same run). */
  prefetch(build: EditorBuild, onProgress?: (p: { done: number; total: number; bytes: number }) => void): Promise<PrefetchResult> {
    const running = this.prefetching.get(build.id);
    if (running) return running;
    const p = this.doPrefetch(build, onProgress).finally(() => this.prefetching.delete(build.id));
    this.prefetching.set(build.id, p);
    return p;
  }

  private async doPrefetch(build: EditorBuild, onProgress?: (p: { done: number; total: number; bytes: number }) => void): Promise<PrefetchResult> {
    const t0 = Date.now();
    const m = this.meta(build);
    if (m?.complete) return { files: m.files, bytes: m.bytes, missing: m.missing, fonts: m.fonts, ms: 0 };
    const allFonts = this.ownFonts ? null : await this.download(build, ALL_FONTS);
    const fonts = allFonts ? parseFontFiles(allFonts.toString('utf8')).map(f => `fonts/${f}`) : [];
    const list = [...(manifest.paths as string[]).filter(p => !(this.ownFonts && isFontAsset(p))), ...fonts];
    let done = 0, bytes = 0, next = 0;
    const missing: string[] = [];
    this.log('prefetch-start', { build: build.id, server: build.serverUrl, files: list.length, fonts: fonts.length, ownFonts: this.ownFonts });
    const worker = async () => {
      while (next < list.length) {
        const rel = list[next++];
        const dest = path.join(this.dir(build), rel);
        let size = 0;
        try { size = fs.statSync(dest).size; } catch { /* not yet */ }
        if (!size) {
          let buf: Buffer | null = null;
          for (let attempt = 0; ; attempt++) {
            try { buf = await this.download(build, rel); break; } catch (e) { if (attempt >= 2) throw e; await new Promise(r => setTimeout(r, 500 * (attempt + 1))); }
          }
          if (!buf) missing.push(rel); else size = buf.length;
        }
        bytes += size; done++;
        if (done % 100 === 0 || done === list.length) onProgress?.({ done, total: list.length, bytes });
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    const res = { files: list.length - missing.length, bytes, missing, fonts: fonts.length, ms: Date.now() - t0 };
    this.writeMeta({ build, complete: true, files: res.files, bytes, fonts: fonts.length, missing, at: new Date().toISOString() });
    this.log('prefetch-done', { build: build.id, ...res, missing: missing.length });
    return res;
  }

  touch(build: EditorBuild) {
    const m = this.meta(build);
    if (m) this.writeMeta({ ...m, lastUsed: new Date().toISOString() });
  }

  /** Removes the builds of a server older than the `keep` most recently used complete ones. */
  prune(keep = 2) {
    const complete = this.builds().filter(b => b.complete);
    for (const b of complete.slice(keep)) {
      fs.rmSync(this.dir(b.build), { recursive: true, force: true });
      this.log('asset-build-pruned', { build: b.build.id });
    }
  }
}
