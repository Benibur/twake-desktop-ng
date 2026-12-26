// Windows of the Twake applications, with a stand-in for Electron: its sessions outlive the accounts.
import { expect, it, vi } from 'vitest';

type Handler = (req: Request) => Promise<Response>;

const electron = vi.hoisted(() => {
  /** As Electron's: a second handler for the same scheme is refused. */
  const newSession = () => {
    const handlers = new Map<string, Handler>();
    return {
      ask: (url: string) => handlers.get(new URL(url).protocol.slice(0, -1))!(new Request(url)),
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
