// Windows of the Twake applications, with a stand-in for Electron: its sessions outlive the accounts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

type Handler = (req: Request) => Promise<Response>;

const electron = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const { Readable } = await import('node:stream');
  /** The hosts that answer. */
  const online = new Set<string>();
  const refused = (url: string) => online.has(new URL(url).host) ? null : new Error('net::ERR_CONNECTION_REFUSED');
  /** As Electron's: a second handler for the same scheme is refused. */
  const newSession = () => {
    const handlers = new Map<string, Handler>();
    return {
      cookies: { get: async () => [] },
      fetch: async (url: string) => { const e = refused(url); if (e) throw e; return new Response('{}'); },
      /** `initiatorOrigin`: the page that asks, as Electron gives it. */
      ask: (url: string, init?: RequestInit, initiatorOrigin?: string) => handlers.get(new URL(url).protocol.slice(0, -1))!(Object.assign(new Request(url, init), { initiatorOrigin })),
      protocol: {
        isProtocolHandled: (scheme: string) => handlers.has(scheme),
        handle: (scheme: string, handler: Handler) => { if (handlers.has(scheme)) throw new Error(`Failed to register protocol: ${scheme}`); handlers.set(scheme, handler); },
        unhandle: (scheme: string) => { if (!handlers.delete(scheme)) throw new Error(`Failed to unhandle protocol: ${scheme}`); },
      },
    };
  };
  const sessions = new Map<string, ReturnType<typeof newSession>>();
  const fromPartition = (name: string) => sessions.get(name) ?? sessions.set(name, newSession()).get(name)!;
  const net = {
    request: ({ url }: { url: string }) => {
      const cr = Object.assign(new EventEmitter(), {
        setHeader: () => {}, abort: () => {},
        end: () => {
          const e = refused(url);
          if (e) cr.emit('error', e);
          else cr.emit('response', Object.assign(Readable.from([Buffer.from('<h1>page</h1>')]), { statusCode: 200, statusMessage: 'OK', headers: { 'content-type': 'text/html', ...url.endsWith('.pdf') ? { 'content-disposition': 'inline; filename="l’été.pdf"' } : {} } }));
        },
      });
      return cr;
    },
  };
  /** The hosts whose page has something to send: it refuses to go. */
  const unsent = new Set<string>();
  /** Runs our code in the page. */
  const inPage = { run: (_code: string): Promise<unknown> => new Promise(() => {}) };
  const dialog = {
    answer: '', asked: [] as string[],
    showMessageBox: async (_w: unknown, o: { buttons: string[]; detail: string }) => { dialog.asked.push(o.detail); return { response: o.buttons.indexOf(dialog.answer) }; },
  };
  /** A page is asked through the interception of its partition: ERR_UNEXPECTED (-9) when that one fails. */
  class WebContentsView {
    webContents;
    constructor(o: { webPreferences: { partition?: string } }) {
      let url = '', destroyed = false;
      const asked = (gone: () => void) => {
        let ignored = !url.startsWith('https:') || !unsent.has(new URL(url).host);
        if (!ignored) wc.emit('will-prevent-unload', { preventDefault: () => { ignored = true; } });
        if (ignored) gone();
      };
      const wc = Object.assign(new EventEmitter(), {
        getURL: () => url, isDestroyed: () => destroyed, setWindowOpenHandler: () => {}, executeJavaScript: async () => {},
        executeJavaScriptInIsolatedWorld: (_world: number, [{ code }]: { code: string }[]) => inPage.run(code),
        close: (c?: { waitForBeforeUnload: boolean }) => {
          const gone = () => { destroyed = true; wc.emit('destroyed'); };
          if (c?.waitForBeforeUnload) asked(gone); else gone();
        },
        reload: () => { asked(() => { wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }); }); },
        loadURL: async (to: string) => {
          url = to;
          const { partition } = o.webPreferences;
          const loaded = !partition || !to.startsWith('https:') || await fromPartition(partition).ask(to).then(() => true, () => false);
          if (loaded) wc.emit('did-finish-load'); else wc.emit('did-fail-load', {}, -9, 'ERR_UNEXPECTED', to, true);
        },
      });
      this.webContents = wc;
    }
    setBounds() {}
  }
  class BaseWindow extends EventEmitter {
    contentView = { addChildView: () => {} };
    private destroyed = false;
    getContentBounds() { if (this.destroyed) throw new TypeError('Object has been destroyed'); return { width: 1280, height: 820 }; }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    focus() {}
    setMenu() {}
    setMenuBarVisibility() {}
    show() {}
    close() { let kept = false; this.emit('close', { preventDefault: () => { kept = true; } }); if (!kept) this.destroy(); }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
  }
  return { online, unsent, inPage, dialog, session: { fromPartition }, net, WebContentsView, BaseWindow, Menu: { buildFromTemplate: () => ({}) } };
});
vi.mock('electron', () => electron);

import { AppWindows } from '../../src/apps/windows';
import type { AppWindowsDeps } from '../../src/apps/windows';

const windowsOf = (partition: string) => {
  const w = new AppWindows({ partition, accountUrl: () => null } as unknown as AppWindowsDeps);
  w.install();
  return w;
};

/** The Drive window of an account, offline: a file that is on this device. */
async function driveOffline(o: { mountPoint: string | null; file: string }) {
  const partition = `persist:twake-apps-${path.basename(o.file)}`, id = '0123456789abcdef0123456789abcdef';
  const w = new AppWindows({
    partition, accountUrl: () => 'https://alice.example.org', userData: path.dirname(o.file), mountPoint: () => o.mountPoint, serviceConnected: () => true, log: () => {}, test: true,
    rpc: async () => ({ id, path: '/a.png', name: 'a.png', type: 'file', mime: 'image/png', size: 5, available: true, local_path: o.file }),
  } as unknown as AppWindowsDeps);
  w.install();
  w.setServiceOffline(true);
  const ask = (url: string, method = 'GET') => electron.session.fromPartition(partition).ask(url, { method, headers: { origin: 'https://alice-drive.example.org' } }, 'https://alice-drive.example.org');
  const statuses = {
    content: (await ask(`https://alice.example.org/files/download/${id}`)).status,
    deletion: (await ask(`https://alice.example.org/files/${id}`, 'DELETE')).status,
  };
  return { ...statuses, band: w.restingBand({ slug: 'drive' } as Parameters<AppWindows['restingBand']>[0]).text };
}

it('offline, the Drive window leaves the folder to the Finder on macOS: the application would have to ask the user', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-win-'));
  try {
    const file = (name: string) => { fs.mkdirSync(path.join(dir, name)); fs.writeFileSync(path.join(dir, name, name), 'hello'); return path.join(dir, name, name); };
    const linux = file('linux'), mac = file('mac');
    const there = await driveOffline({ mountPoint: path.dirname(linux), file: linux });
    expect(there).toMatchObject({ content: 200, deletion: 200 });
    expect(there.band).toMatch(/Vos modifications seront envoyées/);
    const left = await driveOffline({ mountPoint: null, file: mac });
    expect(left).toMatchObject({ content: 503, deletion: 503 });
    expect(left.band).toMatch(/dans le Finder/);
    expect([linux, mac].map(f => fs.existsSync(f))).toEqual([false, true]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('« Ouvrir Twake Drive » on the page « a besoin du réseau » opens another window: this one stays on the page and says so', () => {
  type Guard = Parameters<AppWindows['guardNavigation']>;
  const windows = new AppWindows({ partition: 'persist:needs-network', accountUrl: () => 'https://alice.example.org', appName: () => 'Accueil', serviceConnected: () => true, log: () => {} } as unknown as AppWindowsDeps);
  const open = vi.spyOn(windows, 'open').mockReturnValue(null);
  windows.setServiceOffline(true);
  const home = { slug: 'home', showsNeedsNetwork: true, wc: { getURL: () => 'data:text/html,' } } as unknown as Guard[0];
  const click = (url: string) => windows.guardNavigation(home, { url, preventDefault: () => {} } as Guard[1]);
  click('https://alice-drive.example.org/');
  expect(open).toHaveBeenCalledWith('drive', 'https://alice-drive.example.org/');
  expect(home.showsNeedsNetwork).toBe(true); // loaded again when the network is back
  expect(windows.restingBand(home).text).toMatch(/Accueil a besoin du réseau/);
  click('https://alice-home.example.org/'); // « Réessayer »
  expect(home.showsNeedsNetwork).toBe(false);
});

/** The window of an application never opened before, while only `hosts` answer. */
async function withWindow(slug: string, name: string, hosts: string[], check: (h: { windows: AppWindows; page: () => string; band: () => string; later: (ms: number) => Promise<unknown>; ask: (url: string) => Promise<Response> }) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-app-')), partition = `persist:${path.basename(dir)}`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    for (const h of hosts) electron.online.add(h);
    const windows = new AppWindows({
      partition, accountUrl: () => 'https://alice.example.org', userData: dir, distMain: dir, mountPoint: () => null, serviceConnected: () => false, log: () => {}, test: true,
      appName: () => name,
    } as unknown as AppWindowsDeps);
    windows.open(slug);
    const w = windows.get(slug)!;
    await check({ windows, page: () => decodeURIComponent(w.wc.getURL()), band: () => w.bandState.text, later: ms => vi.advanceTimersByTimeAsync(ms), ask: electron.session.fromPartition(partition).ask });
  } finally { vi.useRealTimers(); electron.online.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
}

/** One that keeps copies for offline use (KEPT_APPS), one that does not. */
const apps = it.each([['home', 'Accueil'], ['settings', 'Paramètres']]);

apps('online, an application that does not answer is not taken for a lost network, and its window loads it once it answers (%s)', (slug, name) => withWindow(slug, name, ['alice.example.org'], async ({ windows, page, band, later }) => {
  await vi.waitFor(() => expect(page()).toContain(`${name} ne répond pas`));
  expect(band()).toContain(`${name} ne répond pas`);
  expect(windows.offline).toBe(false); // the other windows stay online
  windows.setServiceOffline(true);
  expect([page(), band()].map(t => t.includes(`${name} a besoin du réseau`))).toEqual([true, true]);
  windows.setServiceOffline(false);
  await later(1500);
  await vi.waitFor(() => expect(page()).toContain(`${name} ne répond pas`));
  electron.online.add(`alice-${slug}.example.org`);
  await later(60_000);
  expect([page(), band()]).toEqual([`https://alice-${slug}.example.org/`, '']);
}));

apps('no answer from the space either: the window waits for the network, and loads its application when it is back (%s)', (slug, name) => withWindow(slug, name, [], async ({ windows, page, band, later }) => {
  await vi.waitFor(() => expect(page()).toContain(`${name} a besoin du réseau`));
  expect(band()).toContain(`Hors ligne : ${name} a besoin du réseau`);
  expect(windows.offline).toBe(true);
  for (const h of ['alice.example.org', `alice-${slug}.example.org`]) electron.online.add(h);
  await later(5000 + 1500);
  expect(page()).toBe(`https://alice-${slug}.example.org/`);
  expect(windows.offline).toBe(false);
}));

it('a file that does not come, the first time an application is opened, does not take its page away', () => withWindow('home', 'Accueil', ['alice.example.org', 'alice-home.example.org'], async ({ page, band, ask }) => {
  await (await ask('https://alice-home.example.org/')).text();
  electron.online.delete('alice-home.example.org');
  expect((await ask('https://alice-home.example.org/app.js')).ok).toBe(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(page()).toBe('https://alice-home.example.org/');
  expect(band()).toContain('Accueil affiche les dernières informations vues en ligne');
}));

it('an address opened in a window that waits for the network is still there once the network is back', () => withWindow('settings', 'Paramètres', [], async ({ windows, page, later }) => {
  await vi.waitFor(() => expect(page()).toContain('a besoin du réseau'));
  for (const h of ['alice.example.org', 'alice-settings.example.org']) electron.online.add(h);
  windows.open('settings', 'https://alice-settings.example.org/#/profile');
  await later(5000 + 1500);
  expect(page()).toBe('https://alice-settings.example.org/#/profile');
}));

/** The window of Notes, whose page has something to send. */
const unsentNotes = (check: (h: { windows: AppWindows; later: (ms: number) => Promise<unknown>; asked: string[]; answer: (button: string) => void }) => Promise<void>) =>
  withWindow('notes', 'Notes', ['alice.example.org', 'alice-notes.example.org'], async ({ windows, page, later }) => {
    await vi.waitFor(() => expect(page()).toBe('https://alice-notes.example.org/'));
    electron.dialog.asked.length = 0;
    electron.unsent.add('alice-notes.example.org');
    try { await check({ windows, later, asked: electron.dialog.asked, answer: button => { electron.dialog.answer = button; } }); } finally { electron.unsent.clear(); }
  });

it('a window that closes gives its page the time to send what was typed last', () => unsentNotes(async ({ windows, later, asked }) => {
  windows.get('notes')!.base.close();
  await later(1500);
  expect(windows.get('notes')).toBeDefined();
  electron.unsent.clear();
  await later(500);
  expect(windows.get('notes')).toBeUndefined();
  expect(asked).toEqual([]);
}));

it('what cannot be sent is only lost if the user says so, when they close the window or quit', () => unsentNotes(async ({ windows, later, asked, answer }) => {
  answer('Annuler');
  const quit = windows.closeAll();
  await later(4500);
  expect(await quit).toBe(false);
  expect(windows.get('notes')).toBeDefined();
  windows.setServiceOffline(true); // nothing to wait for
  answer('Fermer quand même');
  windows.get('notes')!.base.close();
  await later(200);
  expect(windows.get('notes')).toBeUndefined();
  expect(asked).toHaveLength(2);
  expect(windows.closeAll()).toBeNull();
}));

it('« Recharger » asks too, then loads the page again', () => unsentNotes(async ({ windows, later, asked, answer }) => {
  const w = windows.get('notes')!, loaded = vi.fn();
  w.wc.on('did-start-navigation', loaded);
  answer('Annuler');
  void w.leave('reload');
  await later(4500);
  expect(loaded).not.toHaveBeenCalled();
  answer('Recharger quand même');
  void w.leave('reload');
  await later(4500);
  expect(loaded).toHaveBeenCalledTimes(1);
  expect(asked).toHaveLength(2);
}));

it('the window of a document waits until OnlyOffice says that everything is sent, and stops listening to it after that', () => withWindow('drive', 'Twake Drive', ['alice.example.org', 'alice-drive.example.org'], async ({ windows, page, later }) => {
  const w = windows.get('drive')!, messages = new EventTarget();
  let heard = 0;
  const allSent = () => messages.dispatchEvent(Object.defineProperty(new Event('message'), 'data', { get: () => { heard++; return '{"event":"onDocumentStateChange","data":false}'; } }));
  const timeout = (ms: number) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
  electron.inPage.run = code => runInNewContext(code, { addEventListener: messages.addEventListener.bind(messages), AbortSignal: { timeout } }) as Promise<unknown>;
  await vi.waitFor(() => expect(page()).toBe('https://alice-drive.example.org/'));
  await w.load('https://alice-drive.example.org/#/onlyoffice/0123');
  electron.unsent.add('alice-drive.example.org');
  try {
    electron.dialog.answer = 'Annuler';
    w.base.close();
    await later(4500); // asked several times, then the user stays
    allSent();
    expect(heard).toBe(0);
    w.base.close();
    await later(500);
    electron.unsent.clear();
    allSent();
    await later(100);
    expect([heard, w.base.isDestroyed()]).toEqual([1, true]);
  } finally { electron.unsent.clear(); }
}));

it('an application opened while its window closes gets a new window', () => unsentNotes(async ({ windows, later }) => {
  const first = windows.get('notes')!;
  first.base.close();
  windows.open('notes');
  electron.unsent.clear();
  await later(500);
  expect(first.base.isDestroyed()).toBe(true);
  expect(windows.get('notes')?.base.isDestroyed()).toBe(false);
}));

it('a window closed while its band shows a message for a few seconds', () => withWindow('notes', 'Notes', ['alice.example.org', 'alice-notes.example.org'], async ({ windows, later }) => {
  const w = windows.get('notes')!;
  w.setBand({ kind: 'updated', text: 'Connexion rétablie : Notes est à jour.' }, 5000);
  w.base.close();
  expect(w.base.isDestroyed()).toBe(true);
  await later(5000); // the message ends: nothing left to change
}));

it('gives the page a file whose name is not plain ASCII, as the server sent it (a document printed from OnlyOffice)', async () => {
  windowsOf('persist:twake-print');
  electron.online.add('office.example.org');
  try {
    const { headers } = await electron.session.fromPartition('persist:twake-print').ask('https://office.example.org/print.pdf');
    expect(Buffer.from(headers.get('content-disposition')!, 'latin1').toString('utf8')).toBe('inline; filename="l’été.pdf"');
  } finally { electron.online.clear(); }
});

it('answers for an account removed, then connected again while the application runs', async () => {
  const removed = windowsOf('persist:twake-apps');
  const again = windowsOf('persist:twake-apps');
  const other = windowsOf('persist:twake-apps-other');
  await electron.session.fromPartition('persist:twake-apps').ask('https://errors.cozycloud.cc/api');
  expect([removed, again, other].map(w => w.stats.blocked)).toEqual([0, 1, 0]);
});
