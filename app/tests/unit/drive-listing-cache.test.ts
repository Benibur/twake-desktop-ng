// Drive window offline: a folder listing is asked to the service once for the requests Drive makes in a row (folder
// document, folders, pages of files), again after the delay or after a write of the window (tests/perf: a folder of
// 10 000 files took 28 s to scroll, one tree.list per page).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocsIndex, ResponseCache } from '../../src/apps/cache';
import { DriveOffline, ROOT_ID, bufferSource } from '../../src/apps/drive-offline';
import type { PlainRequest, ServiceItem } from '../../src/apps/drive-offline';
import { spaceHosts } from '../../src/apps/hosts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-listing-'));
afterEach(() => { vi.useRealTimers(); });

describe('Drive offline listing cache', () => {
  const items: ServiceItem[] = Array.from({ length: 250 }, (_, i) => (
    { id: `f${i}`, path: `/Big/F${i}.txt`, name: `F${i}.txt`, type: 'file', dir_id: 'big', rev: '1-x', size: 1, mime: 'text/plain', mtime: 1797300000 }));
  let calls = 0;
  const drive = new DriveOffline({
    space: spaceHosts('https://alice.twake.app'), driveOrigin: 'https://alice-drive.twake.app',
    cache: new ResponseCache(path.join(dir, 'c')), docs: new DocsIndex(path.join(dir, 'c', 'docs.json')),
    service: {
      children: async id => { calls++; return id === 'big' ? items : []; },
      item: async q => (q.id === 'big' ? { id: 'big', path: '/Big', name: 'Big', type: 'directory', dir_id: ROOT_ID, rev: '1-d' } : null),
      content: async () => bufferSource(Buffer.from('')),
    },
    notice: () => {}, log: () => {},
  });
  const req = (method: string, p: string, body = ''): PlainRequest => ({ method, url: `https://alice.twake.app${p}`, headers: { origin: 'https://alice-drive.twake.app' }, body });
  const page = async (skip: number) => JSON.parse(String((await drive.respond(req('POST', '/files/_find',
    JSON.stringify({ selector: { dir_id: 'big', type: 'file' }, sort: [{ name: 'asc' }], limit: 100, skip })))).body));

  it('lists the folder once for the folder document and every page, again after the delay or a write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect((await drive.respond(req('GET', '/files/big'))).status).toBe(200);
    const pages = [await page(0), await page(100), await page(200)];
    expect(pages.map(p => p.data.length)).toEqual([100, 100, 50]);
    expect(pages[0].meta.count).toBe(250);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(DriveOffline.LISTING_TTL_MS + 1);
    await page(0);
    expect(calls).toBe(2);
    // A write (refused here: no Twake Drive folder in this test) empties the cache all the same.
    await drive.respond(req('POST', '/files/big?Type=directory&Name=New'));
    await page(0);
    expect(calls).toBe(3);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
