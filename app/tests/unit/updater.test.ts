// Interrupted update (catalogue, "Paquets, mises à jour"; points/robustesse.md Q2 a): the real electron-updater
// AppImage updater, configured by our configureUpdater, against a local feed. A download cut in the middle or a
// file whose SHA-512 does not match the feed must install nothing: the installed AppImage stays as it was, even
// when the app quits (install on quit). Positive control: a good download replaces it at quit.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppImageUpdater } from 'electron-updater';
import { configureUpdater } from '../../src/main/updater';

// builder-util-runtime is a dependency of electron-updater only (pnpm): resolve it from there.
const runtime = createRequire(require.resolve('electron-updater'))('builder-util-runtime');

/** Plain Node HTTP client for the updater (the app uses Electron's net module, absent under Vitest). */
class NodeHttpExecutor extends runtime.HttpExecutor {
  // Same as ElectronHttpExecutor.download, over Node's http module.
  download(url: URL, destination: string, options: { headers?: Record<string, string>; cancellationToken: { createPromise: (f: (resolve: (v: string) => void, reject: (e: Error) => void, onCancel: unknown) => void) => Promise<string> } }) {
    return options.cancellationToken.createPromise((resolve, reject, onCancel) => {
      const requestOptions = { headers: options.headers || undefined };
      runtime.configureRequestUrl(url, requestOptions);
      runtime.configureRequestOptions(requestOptions);
      this.doDownload(requestOptions, { destination, options, onCancel, responseHandler: null,
        callback: (error: Error | null) => (error == null ? resolve(destination) : reject(error)) }, 0);
    });
  }
  createRequest(options: http.RequestOptions & { protocol?: string }, callback: (r: http.IncomingMessage) => void) {
    const req = (options.protocol === 'https:' ? https : http).request(options);
    req.on('response', callback);
    return req;
  }
}

const TOKEN = 'feed-token-for-tests';
const OLD = '#!/bin/sh\n# Twake Desktop NG 1.0.0\nexit 0\n';
const NEW = `#!/bin/sh\n# Twake Desktop NG 9.9.9\n${'x'.repeat(256 * 1024)}\nexit 0\n`;

type Mode = 'ok' | 'bad-sum' | 'cut';
let dir: string;
let server: http.Server;
let mode: Mode;
let unauthorized: number;
let appImage: string;
let savedAppImage: string | undefined;
let quitHandlers: ((code: number) => void)[];

function sha512(s: string): string { return crypto.createHash('sha512').update(s).digest('base64'); }

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-update-'));
  appImage = path.join(dir, 'TwakeDesktopNG.AppImage');
  fs.writeFileSync(appImage, OLD, { mode: 0o755 });
  savedAppImage = process.env.APPIMAGE;
  process.env.APPIMAGE = appImage;
  fs.writeFileSync(path.join(dir, 'app-update.yml'), 'provider: generic\nurl: http://127.0.0.1/\nupdaterCacheDirName: twake-desktop-ng-updater\n');
  quitHandlers = [];
  unauthorized = 0;
  const file = 'TwakeDesktopNG-9.9.9.AppImage';
  server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { unauthorized++; res.writeHead(401).end(); return; }
    // test-linux.yml on x64, test-linux-arm64.yml on ARM.
    if (/^\/test\/test-linux(-\w+)?\.yml$/.test(req.url ?? '')) {
      res.end(`version: 9.9.9\nfiles:\n  - url: ${file}\n    sha512: ${sha512(NEW)}\n    size: ${NEW.length}\npath: ${file}\nsha512: ${sha512(NEW)}\nreleaseDate: '2026-12-26T00:00:00.000Z'\n`);
      return;
    }
    if (req.url === `/test/${file}`) {
      const body = mode === 'bad-sum' ? NEW.replace('9.9.9', '6.6.6') : NEW;
      res.writeHead(200, { 'content-length': String(body.length) });
      if (mode === 'cut') { res.write(body.slice(0, body.length / 2)); setTimeout(() => res.socket?.destroy(), 20); return; }
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
});

afterEach(async () => {
  await new Promise(r => server.close(r));
  if (savedAppImage === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = savedAppImage;
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeUpdater(): AppImageUpdater {
  const fakeApp = {
    version: '1.0.0', name: 'twake-desktop-ng', isPackaged: true,
    appUpdateConfigPath: path.join(dir, 'app-update.yml'), userDataPath: path.join(dir, 'userData'), baseCachePath: path.join(dir, 'cache'),
    whenReady: () => Promise.resolve(), relaunch: () => {}, quit: () => {},
    onQuit: (h: (code: number) => void) => { quitHandlers.push(h); },
  };
  const u = new AppImageUpdater(undefined, fakeApp);
  (u as unknown as { httpExecutor: unknown }).httpExecutor = new NodeHttpExecutor();
  const feed = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  configureUpdater(u, { feed, token: TOKEN, channel: 'test' }, 'AppImage', () => {});
  return u;
}

/** Checks for an update and waits for the download to end: "downloaded" or the error message. */
async function checkAndDownload(u: AppImageUpdater): Promise<string> {
  const outcome = new Promise<string>(resolve => {
    u.once('update-downloaded', () => resolve('downloaded'));
    u.once('error', e => resolve(`error: ${e?.message ?? e}`));
  });
  const check = await u.checkForUpdates().catch(e => ({ downloadPromise: Promise.reject(e) }));
  await check?.downloadPromise?.catch(() => {});
  return outcome;
}

function quitApp(): void { for (const h of quitHandlers) h(0); }

// Linux only, like the AppImage itself: elsewhere electron-updater refuses to download the whole file.
describe.skipIf(process.platform !== 'linux')('interrupted update (AppImage)', () => {
  it('download cut in the middle: nothing installed, the installed version stays, even at quit', async () => {
    mode = 'cut';
    const u = makeUpdater();
    expect(u.autoInstallOnAppQuit).toBe(true);
    expect(await checkAndDownload(u)).toBe('error: aborted');
    quitApp();
    expect(fs.readFileSync(appImage, 'utf8')).toBe(OLD);
  });

  it('downloaded file whose SHA-512 does not match the feed: refused, the installed version stays, even at quit', async () => {
    mode = 'bad-sum';
    const u = makeUpdater();
    expect(await checkAndDownload(u)).toMatch(/sha512 checksum mismatch/);
    quitApp();
    expect(fs.readFileSync(appImage, 'utf8')).toBe(OLD);
  });

  it('a good download after an interrupted one replaces the AppImage at quit (and the feed token is sent)', async () => {
    mode = 'cut';
    expect(await checkAndDownload(makeUpdater())).toBe('error: aborted');
    mode = 'ok';
    const u = makeUpdater();
    expect(await checkAndDownload(u)).toBe('downloaded');
    expect(fs.readFileSync(appImage, 'utf8')).toBe(OLD); // nothing replaced before quit
    quitApp();
    expect(fs.readFileSync(appImage, 'utf8')).toBe(NEW);
    expect(fs.statSync(appImage).mode & 0o111).not.toBe(0);
    expect(unauthorized).toBe(0);
  });
});
