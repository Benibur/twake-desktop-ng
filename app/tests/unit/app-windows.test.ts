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

it('answers for an account removed, then connected again while the application runs', async () => {
  const removed = windowsOf('persist:twake-apps');
  const again = windowsOf('persist:twake-apps');
  const other = windowsOf('persist:twake-apps-other');
  await electron.session.fromPartition('persist:twake-apps').ask('https://errors.cozycloud.cc/api');
  expect([removed, again, other].map(w => w.stats.blocked)).toEqual([0, 1, 0]);
});
