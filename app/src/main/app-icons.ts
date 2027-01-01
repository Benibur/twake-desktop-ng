// Icons of the Twake application windows: each window shows the icon of its application (Drive, Accueil, Paramètres…),
// not the Twake Desktop NG mark. The icons come from the space (`GET /apps/` + `links.icon`, inlined as data URLs by
// AccountRuntime.listApps and kept in apps.json for offline use), usually SVG, which Electron's nativeImage cannot
// read: they are drawn once in a hidden window (canvas, no network, no script of the icon runs: an <img> never runs
// the scripts of an SVG) and kept as PNG (and .ico on Windows) under `<account apps dir>/icons/`, named after a hash
// of the source, so that an application update brings its new icon and an offline start finds the old one.
import { BrowserWindow, nativeImage } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodeIco } from './icons';

/** Sizes kept: window icons (16 to 64), taskbar and Alt+Tab (up to 256, Windows .ico and Linux _NET_WM_ICON). */
export const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256] as const;
/** Largest source accepted (data URL length): application icons are a few kB. */
const MAX_SOURCE = 2 << 20;

export interface AppIconFiles {
  /** Window icon on Linux (128 px, 256 px for scale 2). */
  image: Electron.NativeImage;
  /** PNG 256 px (Linux desktop entry). */
  png: string;
  /** Windows icon file (window icon and AppUserModel relaunch icon). */
  ico: string;
}

const safeSlug = (slug: string) => slug.replace(/[^a-z0-9_-]/gi, '_').slice(0, 64);

/** Name of the files of an icon: slug (safe characters only) and a hash of its source. */
export function iconFileBase(slug: string, source: string): string {
  return `${safeSlug(slug)}-${crypto.createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
}

/** Whether a data URL is an image the hidden window may draw (raster or SVG, base64 or not). */
export function drawableSource(source: string | undefined): source is string {
  return !!source && source.length <= MAX_SOURCE && /^data:image\/(svg\+xml|png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)[;,]/i.test(source);
}

/** Script run in the hidden window: the image drawn centred at each size, aspect ratio kept; PNG data URLs. */
function drawScript(source: string, sizes: readonly number[]): string {
  return `(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(source)};
    await img.decode();
    const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
    return ${JSON.stringify(sizes)}.map(s => {
      const c = document.createElement('canvas'); c.width = c.height = s;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      const k = s / Math.max(w, h), dw = img.naturalWidth ? w * k : s, dh = img.naturalHeight ? h * k : s;
      g.drawImage(img, (s - dw) / 2, (s - dh) / 2, dw, dh);
      return c.toDataURL('image/png');
    });
  })()`;
}

export class AppIcons {
  private readonly pending = new Map<string, Promise<AppIconFiles | null>>();
  private readonly loaded = new Map<string, AppIconFiles>();
  private win: BrowserWindow | null = null;
  private winTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string, private readonly log: (event: string, data?: Record<string, unknown>) => void) {}

  /** The icon files of an application, from its source (data URL), drawn at the first call; null when it cannot be
   *  drawn (no icon on the space, unreadable image): the window keeps the Twake Desktop NG icon. */
  get(slug: string, source: string | undefined): Promise<AppIconFiles | null> {
    if (!drawableSource(source)) return Promise.resolve(null);
    const base = iconFileBase(slug, source);
    const done = this.loaded.get(base);
    if (done) return Promise.resolve(done);
    let p = this.pending.get(base);
    if (!p) {
      p = this.load(slug, base, source).catch(e => { this.log('app-icon-error', { slug, error: String(e).slice(0, 200) }); return null; })
        .finally(() => this.pending.delete(base));
      this.pending.set(base, p);
    }
    return p;
  }

  private files(base: string) {
    return { ico: path.join(this.dir, `${base}.ico`), png: (s: number) => path.join(this.dir, `${base}-${s}.png`) };
  }

  private async load(slug: string, base: string, source: string): Promise<AppIconFiles | null> {
    const f = this.files(base);
    let pngs: Buffer[] | null = null;
    try { pngs = ICON_SIZES.map(s => fs.readFileSync(f.png(s))); if (!fs.existsSync(f.ico)) pngs = null; } catch { pngs = null; }
    if (!pngs) {
      const t0 = Date.now();
      pngs = await this.draw(source);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      ICON_SIZES.forEach((s, i) => fs.writeFileSync(f.png(s), pngs![i], { mode: 0o600 }));
      fs.writeFileSync(f.ico, encodeIco(ICON_SIZES.map((size, i) => ({ size, png: pngs![i] }))), { mode: 0o600 });
      this.prune(slug, base);
      this.log('app-icon-drawn', { slug, ms: Date.now() - t0 });
    }
    const image = nativeImage.createFromBuffer(pngs[ICON_SIZES.indexOf(128)]);
    image.addRepresentation({ scaleFactor: 2, buffer: pngs[ICON_SIZES.indexOf(256)] });
    const r = { image, png: f.png(256), ico: f.ico };
    this.loaded.set(base, r);
    return r;
  }

  /** Files of older icons of the application (its icon changed with an update). */
  private prune(slug: string, keep: string) {
    const prefix = `${safeSlug(slug)}-`;
    for (const n of fs.readdirSync(this.dir)) {
      if (n.startsWith(prefix) && !n.startsWith(keep) && /^[0-9a-f]{16}[-.]/.test(n.slice(prefix.length))) fs.rmSync(path.join(this.dir, n), { force: true });
    }
  }

  /** Draws the image at every size, one icon at a time, in one hidden window closed after a moment of idleness. */
  private draw(source: string): Promise<Buffer[]> {
    const run = this.queue.then(async () => {
      if (this.winTimer) { clearTimeout(this.winTimer); this.winTimer = null; }
      if (!this.win || this.win.isDestroyed()) {
        // Own in-memory partition, no preload; the page's CSP allows data: images only (an SVG drawn as an image
        // loads nothing and runs no script anyway).
        this.win = new BrowserWindow({ show: false, width: 300, height: 300, webPreferences: {
          partition: 'tdesk-app-icons', sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true } });
        this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        this.win.webContents.on('will-navigate', e => e.preventDefault());
        await this.win.loadURL('data:text/html;charset=utf-8,<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; script-src \'unsafe-inline\'">');
      }
      const urls = await Promise.race([
        this.win.webContents.executeJavaScript(drawScript(source, ICON_SIZES), true) as Promise<string[]>,
        new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('icon drawing timed out')), 10_000)),
      ]);
      return urls.map(u => Buffer.from(u.slice(u.indexOf(',') + 1), 'base64'));
    });
    this.queue = run.catch(() => {}).finally(() => {
      this.winTimer = setTimeout(() => { this.win?.destroy(); this.win = null; }, 5000);
      this.winTimer.unref?.();
    });
    return run;
  }
}
