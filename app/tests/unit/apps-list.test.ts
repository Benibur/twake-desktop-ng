// Grid of the applications of the space (AccountRuntime.listApps): what is installed, without what the space hides from
// its web home. A real HTTP server plays the space.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountRuntime, sortApps } from '../../src/main/account-runtime';
import type { AccountConfig } from '../../src/shared/ipc';

const INSTALLED = [['home', 'Home'], ['dataproxy', 'cozy-data-proxy'], ['chatng', 'Twake Chat'], ['chat', 'Chat'], ['notes', 'Notes'], ['drive', 'Drive'], ['onboarding', 'Onboarding']];

let dir: string, server: http.Server, url: string;
/** Answer of `GET /settings/flags`: the flags, or a status. */
let flags: Record<string, unknown> | number;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-list-'));
  flags = {};
  server = http.createServer((req, res) => {
    const attributes = req.url === '/settings/flags' ? flags : undefined;
    res.statusCode = typeof attributes === 'number' ? attributes : 200;
    if (req.url === '/apps/') res.end(JSON.stringify({ data: INSTALLED.map(([slug, name]) => ({ attributes: { slug, name, state: 'ready' } })) }));
    else if (req.url === '/settings/flags') res.end(JSON.stringify({ data: { attributes } }));
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fs.writeFileSync(path.join(dir, 'token.json'), JSON.stringify({ instance: url, access_token: 't' }));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const runtime = () => new AccountRuntime({ id: 'alice', url, label: 'Alice', color: '#000', mountPoint: '/nowhere', legacy: true } as AccountConfig, {
  userData: dir, home: dir, syncBin: null, managed: false, serviceSpec: 'socket:/nowhere', test: true, testTokenFile: path.join(dir, 'token.json'),
  log: () => {}, changed: () => {}, event: () => {},
});
const slugs = async (rt: AccountRuntime) => (await rt.listApps()).apps.map(a => a.slug);

describe('applications of the space', () => {
  it('nothing hidden: all but "onboarding", Drive first and the home last', async () => {
    expect(await slugs(runtime())).toEqual(['drive', 'chatng', 'chat', 'dataproxy', 'notes', 'home']);
  });

  it('those the space hides from its web home are not shown; their windows keep their name', async () => {
    flags = { 'apps.hidden': ['dataproxy', 'ChatNG'], 'apps.hidden-in-home': ['notes'] };
    const rt = runtime();
    expect(await slugs(rt)).toEqual(['drive', 'chat', 'home']);
    expect(rt.appName('dataproxy')).toBe('cozy-data-proxy');
  });

  it('flags that cannot be read: what they hid the last time, nothing if it is not known', async () => {
    flags = 403;
    expect(await slugs(runtime())).toContain('dataproxy');

    flags = { 'apps.hidden': ['dataproxy'] };
    const rt = runtime();
    expect(await slugs(rt)).not.toContain('dataproxy');
    rt.appsCache!.at = 0;
    flags = 500;
    expect(await slugs(rt)).not.toContain('dataproxy');
    rt.appsCache!.at = 0;
    flags = {};
    expect(await slugs(rt)).toContain('dataproxy');
  });

  it('started offline: the list kept on the disk hides the same ones', async () => {
    flags = { 'apps.hidden': ['dataproxy'] };
    await runtime().listApps();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    const { apps, error } = await runtime().listApps();
    expect(apps.map(a => a.slug)).toEqual(['drive', 'chatng', 'chat', 'notes', 'home']);
    expect(error).toBeTruthy();
  });

  it('the order the space gives its web home (apps.sort) comes first, ours for the others', async () => {
    flags = { 'apps.sort': ['notes', 'Home', 'unknown'] };
    expect(await slugs(runtime())).toEqual(['notes', 'home', 'drive', 'chatng', 'chat', 'dataproxy']);
  });

  it('flags that cannot be read, or started offline: the order of the last time', async () => {
    flags = { 'apps.sort': ['notes'] };
    const rt = runtime();
    await rt.listApps();
    rt.appsCache!.at = 0;
    flags = 500;
    expect((await slugs(rt))[0]).toBe('notes');
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    expect((await slugs(runtime()))[0]).toBe('notes');
  });
});

describe('sortApps', () => {
  const app = (slug: string, name = slug) => ({ slug, name, url: `https://${slug}` });
  it('no order from the space: Drive first, the home last, the others by name', () => {
    expect(sortApps([app('home'), app('notes', 'Notes'), app('drive'), app('chat', 'Chat')], []).map(a => a.slug)).toEqual(['drive', 'chat', 'notes', 'home']);
  });
});
