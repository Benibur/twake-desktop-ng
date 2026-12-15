// Client of the x2t utilityProcess (x2t-worker.ts) + the version-matching rule between the converter, which is
// an app asset (versioned with the app), and the editors, which come from the connected platform (§ 9 ter).
//
// Version-matching rule (see app/README-office.md § "x2t"):
//   - the editors never send OOXML to the converter: they exchange their INTERNAL format (DOCY / XLSY / PPTY,
//     each with its own format version), produced and read by sdkjs;
//   - an x2t build can serve an editor build iff it reads and writes the internal format versions that editor
//     produces: checked at runtime on every extraction (internalFormat() of the engine) against X2T.formats;
//   - preferred: x2t built from ONLYOFFICE/core at the SAME major.minor as the platform's editors ("exact");
//     accepted: another version whose formats match ("format-compatible", e.g. x2t 9.3.2 with editors 10.0.0,
//     verified on the test stack); otherwise the local editor is refused for that build (the document stays
//     in the online editor, and the switch falls back to the last saved version) and the error is logged.
import { utilityProcess } from 'electron';
import type { UtilityProcess } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { Converter, OfficeExt } from './engine';

/** The x2t-wasm build shipped with the app (scripts/fetch-x2t.mjs downloads it into vendor/x2t/<version>/). */
export const X2T = {
  version: '9.3.2+4',
  source: 'https://github.com/cryptpad/onlyoffice-x2t-wasm/releases/tag/v9.3.2%2B4',
  sha512: '8fa965d86ef81c8615f2cc7c67eb0da270f88c573d137dcf82bb5b54d7ffacd66adb0e29f16b46a537279fc1c9ddf13ebc2b6e2f491c08cc4f266e6669763af6',
  /** Internal formats read and written by this build (verified: round trips of the three editors 10.0.0). */
  formats: ['DOCY;v5', 'XLSY;v2', 'PPTY;v1'],
};

export type Compat = { ok: true; level: 'exact' | 'format' } | { ok: false; reason: string };

/** Can this x2t build serve the editors of version `editorVersion` producing `format` (when known)? */
export function x2tCompat(editorVersion: string, format?: string | null, x2tVersion = X2T.version, formats = X2T.formats): Compat {
  if (format !== undefined && format !== null && !formats.includes(format)) return { ok: false, reason: `format ${format} non pris en charge par x2t ${x2tVersion}` };
  if (format === null) return { ok: false, reason: 'format interne non reconnu' };
  const mm = (v: string) => v.split(/[.+-]/).slice(0, 2).join('.');
  return { ok: true, level: mm(editorVersion) === mm(x2tVersion) ? 'exact' : 'format' };
}

/** Where the x2t build lives: packaged app resources, else app/vendor/x2t/<version> (dev, tests). */
export function x2tDir(appRoot: string, resourcesPath?: string): string {
  const env = process.env.TDESK_X2T_DIR;
  if (env) return env;
  const candidates = [resourcesPath && path.join(resourcesPath, 'x2t'), path.join(appRoot, 'vendor', 'x2t', X2T.version)].filter(Boolean) as string[];
  return candidates.find(d => fs.existsSync(path.join(d, 'x2t.wasm'))) ?? candidates.at(-1)!;
}

interface Pending { resolve: (v: { data: Uint8Array; media: Record<string, Uint8Array>; ms: number }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export class X2tConverter implements Converter {
  private proc: UtilityProcess | null = null;
  private ready: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  readonly stats = { conversions: 0, restarts: 0, lastMs: 0 };

  constructor(private readonly workerPath: string, private readonly dir: string, private readonly log: (e: string, d?: Record<string, unknown>) => void) {}

  info() { return { version: X2T.version, formats: X2T.formats }; }

  available(): boolean { return fs.existsSync(path.join(this.dir, 'x2t.wasm')); }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    if (!this.available()) return Promise.reject(new Error(`x2t introuvable dans ${this.dir} (pnpm --filter twake-desktop-ng-app fetch-x2t)`));
    const proc = utilityProcess.fork(this.workerPath, [this.dir], { serviceName: 'Twake Desktop NG — conversion Office', stdio: 'pipe' });
    this.proc = proc;
    proc.stdout?.on('data', () => { /* x2t prints its progress: ignored */ });
    proc.stderr?.on('data', d => this.log('x2t-stderr', { text: String(d).slice(0, 300) }));
    this.ready = new Promise((resolve, reject) => {
      proc.on('message', (m: { ready?: boolean; error?: string; ms?: number; id?: number; ok?: boolean; data?: Uint8Array; media?: Record<string, Uint8Array> }) => {
        if (m.ready !== undefined) {
          this.log('x2t-ready', { ok: m.ready, ms: m.ms, error: m.error, version: X2T.version });
          return m.ready ? resolve() : reject(new Error(m.error));
        }
        const p = this.pending.get(m.id!);
        if (!p) return;
        this.pending.delete(m.id!);
        clearTimeout(p.timer);
        if (m.ok) p.resolve({ data: m.data!, media: m.media ?? {}, ms: m.ms ?? 0 }); else p.reject(new Error(m.error));
      });
    });
    proc.on('exit', code => {
      this.log('x2t-exit', { code, pending: this.pending.size });
      if (this.proc === proc) { this.proc = null; this.ready = null; }
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`le convertisseur s'est arrêté (code ${code})`)); }
      this.pending.clear();
    });
    return this.ready;
  }

  private async run(from: string, to: string, input: Uint8Array, media: Record<string, Uint8Array> = {}, timeoutMs = 120000) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.start();
        const id = this.nextId++;
        const r = await new Promise<{ data: Uint8Array; media: Record<string, Uint8Array>; ms: number }>((resolve, reject) => {
          const timer = setTimeout(() => { this.pending.delete(id); this.proc?.kill(); reject(new Error(`conversion ${from} → ${to} trop longue`)); }, timeoutMs);
          this.pending.set(id, { resolve, reject, timer });
          this.proc!.postMessage({ id, from, to, input, media });
        });
        this.stats.conversions++; this.stats.lastMs = r.ms;
        this.log('x2t-convert', { from, to, inBytes: input.length, outBytes: r.data.length, ms: r.ms });
        return r;
      } catch (e) {
        // A crashed worker (wasm out of memory…) is restarted once; a conversion error is not retried.
        if (attempt === 0 && /arrêté/.test(String((e as Error).message))) { this.stats.restarts++; continue; }
        throw e;
      }
    }
  }

  async toInternal(file: Uint8Array, ext: OfficeExt) {
    const r = await this.run(ext, 'bin', file);
    return { bin: r.data, media: r.media };
  }

  async fromInternal(bin: Uint8Array, ext: OfficeExt, media: Record<string, Uint8Array>) {
    return (await this.run('bin', ext, bin, media)).data;
  }

  dispose() { this.proc?.kill(); this.proc = null; this.ready = null; }
}
