// Windows of the Twake applications, with a stand-in for Electron: its sessions outlive the accounts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

type Handler = (req: Request) => Promise<Response>;

const electron = vi.hoisted(() => {
  /** As Electron's: a second handler for the same scheme is refused. */
  const newSession = () => {
    const handlers = new Map<string, Handler>();
    return {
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
  return { session: { fromPartition } };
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

it('answers for an account removed, then connected again while the application runs', async () => {
  const removed = windowsOf('persist:twake-apps');
  const again = windowsOf('persist:twake-apps');
  const other = windowsOf('persist:twake-apps-other');
  await electron.session.fromPartition('persist:twake-apps').ask('https://errors.cozycloud.cc/api');
  expect([removed, again, other].map(w => w.stats.blocked)).toEqual([0, 1, 0]);
});
