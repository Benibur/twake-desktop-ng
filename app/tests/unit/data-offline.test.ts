// Local data server of an application window offline (ADR 033, stream « apps-hors-ligne »): `/data` reads answered
// from the service's replica like cozy-stack would (bodies of its errors checked on the test platform), anything
// uncertain left to the kept copies (null).
import { describe, expect, it } from 'vitest';
import { DataOffline, readRight } from '../../src/apps/data-offline';
import type { ManifestPermission } from '../../src/apps/data-offline';
import type { PlainRequest } from '../../src/apps/drive-offline';
import type { ReplicaDocs } from '../../src/service/contract';

const SPACE = 'https://alice.twake.app';
const req = (method: string, path: string, body: unknown = ''): PlainRequest =>
  ({ method, url: `${SPACE}${path}`, headers: {}, body: typeof body === 'string' ? body : JSON.stringify(body) });

// Contacts' manifest (1.14.0), as `GET /apps/contacts` gives it.
const CONTACTS_PERMS: ManifestPermission[] = [
  { type: 'io.cozy.contacts', verbs: ['ALL'] }, { type: 'io.cozy.contacts.groups', verbs: ['ALL'] },
  { type: 'io.cozy.contacts.accounts', verbs: ['ALL'] }, { type: 'io.cozy.triggers', verbs: ['GET', 'POST'] },
  { type: 'io.cozy.ai.chat.*' }, { type: 'io.cozy.apps', verbs: ['GET'] },
];

const contact = (id: string, family: string | null, extra: Record<string, unknown> = {}) => ({
  _id: id, _rev: `1-${id}`, fullname: family ?? id,
  ...(family ? { indexes: { byFamilyNameGivenNameEmailCozyUrl: family.toLowerCase() } } : {}), ...extra,
});
const CONTACTS = [
  contact('c3', 'Martin'), contact('c1', 'Dupont'), contact('c2', null), contact('c4', 'Bernard', { trashed: true }),
  contact('c5', 'Arnaud', { trashed: false }),
];

function server(replicas: Record<string, Partial<ReplicaDocs>>, perms: ManifestPermission[] | null = CONTACTS_PERMS) {
  const calls: string[] = [];
  const data = new DataOffline({
    log: () => {}, permissions: () => perms,
    replica: { docs: async doctype => {
      calls.push(doctype);
      const r = replicas[doctype];
      return r ? { doctype, status: 'ok', seq: '1', synced_at: 1, docs: [], ...r } : { doctype, status: 'untracked', seq: '', synced_at: null, docs: [] };
    } },
  });
  return { data, calls };
}
const body = (r: { body: unknown } | null) => JSON.parse(String(r?.body));

describe('manifest read rights', () => {
  it('exact type, wildcard, verbs; restricted rules are partial', () => {
    expect(readRight(CONTACTS_PERMS, 'io.cozy.contacts')).toBe('yes');
    expect(readRight(CONTACTS_PERMS, 'io.cozy.triggers')).toBe('yes');
    expect(readRight(CONTACTS_PERMS, 'io.cozy.ai.chat.events')).toBe('yes');
    expect(readRight(CONTACTS_PERMS, 'io.cozy.banners')).toBe('no');
    expect(readRight([{ type: 'io.cozy.x', verbs: ['POST'] }], 'io.cozy.x')).toBe('no');
    expect(readRight([{ type: 'io.cozy.x', values: ['a'] }], 'io.cozy.x')).toBe('partial');
  });
});

describe('local /data server (ADR 033)', () => {
  it('_find: the three queries of Contacts, with its paging on _id and the trash', async () => {
    const { data } = server({ 'io.cozy.contacts': { docs: CONTACTS } });
    const notTrashed = { $or: [{ trashed: { $exists: false } }, { trashed: false }] };
    // Indexed contacts, sorted by the index.
    let r = await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: { ...notTrashed, 'indexes.byFamilyNameGivenNameEmailCozyUrl': { $exists: true, $gt: null } },
      sort: [{ 'indexes.byFamilyNameGivenNameEmailCozyUrl': 'asc' }], limit: 1000, skip: 0, use_index: '_design/by_indexes' }));
    expect(r?.status).toBe(200);
    expect(body(r).docs.map((d: { _id: string }) => d._id)).toEqual(['c5', 'c1', 'c3']);
    expect(body(r)).toMatchObject({ limit: 1000, next: false });
    // Contacts without an index, paged by _id.
    r = await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: { ...notTrashed, _id: { $gt: null }, 'indexes.byFamilyNameGivenNameEmailCozyUrl': { $exists: false } }, limit: 1000, skip: 0 }));
    expect(body(r).docs.map((d: { _id: string }) => d._id)).toEqual(['c2']);
    // Trash.
    r = await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: { trashed: true }, skip: 0 }));
    expect(body(r).docs.map((d: { _id: string }) => d._id)).toEqual(['c4']);
    expect(body(r).limit).toBe(100);
  });

  it('_find: limit, next, our bookmark, fields; an unsupported operator or a server bookmark goes to the copies', async () => {
    const { data } = server({ 'io.cozy.contacts': { docs: CONTACTS } });
    const first = body(await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: {}, limit: 2, fields: ['_id', 'indexes.byFamilyNameGivenNameEmailCozyUrl'] })));
    expect(first.docs).toEqual([{ _id: 'c1', indexes: { byFamilyNameGivenNameEmailCozyUrl: 'dupont' } }, { _id: 'c2' }]);
    expect(first.next).toBe(true);
    const second = body(await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: {}, limit: 2, bookmark: first.bookmark })));
    expect(second.docs.map((d: { _id: string }) => d._id)).toEqual(['c3', 'c4']);
    expect(await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: { fullname: { $mod: [2, 0] } } }))).toBeNull();
    expect(await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: {}, bookmark: 'g1AAAABweJzLYWBg' }))).toBeNull();
    expect(data.stats.fallback).toBe(2);
  });

  it('GET :id, _all_docs (keys in the body or the query, include_docs), _normal_docs', async () => {
    const { data } = server({ 'io.cozy.contacts': { docs: CONTACTS } });
    expect(body(await data.respond(req('GET', '/data/io.cozy.contacts/c1')))).toMatchObject({ _id: 'c1', _rev: '1-c1' });
    const miss = await data.respond(req('GET', '/data/io.cozy.contacts/trash'));
    expect([miss?.status, body(miss)]).toEqual([404, { error: 'not_found', ok: false, reason: 'missing', status: '404' }]);
    const all = body(await data.respond(req('POST', '/data/io.cozy.contacts/_all_docs?include_docs=true', { keys: ['c3', 'nope'] })));
    expect(all).toMatchObject({ offset: null, rows: [{ id: 'c3', key: 'c3', value: { rev: '1-c3' }, doc: { fullname: 'Martin' } }, { key: 'nope', error: 'not_found' }] });
    const q = body(await data.respond(req('GET', `/data/io.cozy.contacts/_all_docs?keys=${encodeURIComponent('["c2"]')}`)));
    expect(q.rows).toEqual([{ id: 'c2', key: 'c2', value: { rev: '1-c2' } }]);
    const range = body(await data.respond(req('GET', '/data/io.cozy.contacts/_all_docs?startkey=%22c2%22&limit=2')));
    expect([range.offset, range.rows.map((x: { id: string }) => x.id)]).toEqual([1, ['c2', 'c3']]);
    const n1 = body(await data.respond(req('GET', '/data/io.cozy.contacts/_normal_docs?limit=3')));
    expect([n1.total_rows, n1.rows.map((d: { _id: string }) => d._id)]).toEqual([5, ['c1', 'c2', 'c3']]);
    const n2 = body(await data.respond(req('GET', `/data/io.cozy.contacts/_normal_docs?limit=3&bookmark=${n1.bookmark}`)));
    expect(n2.rows.map((d: { _id: string }) => d._id)).toEqual(['c4', 'c5']);
  });

  it('errors of the stack: 403 outside the manifest, 404 for a doctype never written', async () => {
    const { data, calls } = server({ 'io.cozy.contacts.groups': { status: 'missing', docs: [] }, 'io.cozy.banners': { docs: [{ _id: 'b' }] } });
    const f = await data.respond(req('POST', '/data/io.cozy.contacts.groups/_find', { selector: {} }));
    expect([f?.status, body(f)]).toEqual([404, { error: 'not_found', ok: false, reason: 'Database does not exist.', status: '404' }]);
    const a = await data.respond(req('POST', '/data/io.cozy.contacts.groups/_all_docs', { keys: [] }));
    expect([a?.status, body(a)]).toEqual([404, { error: 'not_found', reason: 'Database does not exist.' }]);
    const g = await data.respond(req('GET', '/data/io.cozy.contacts.groups/x'));
    expect([g?.status, body(g).reason]).toEqual([404, 'wrong_doctype']);
    // Outside the manifest: 403 like the stack, without even reading the replica.
    const b = await data.respond(req('GET', '/data/io.cozy.banners/_all_docs'));
    expect([b?.status, body(b)]).toEqual([403, { error: 'code=403, message=Forbidden' }]);
    expect(calls).not.toContain('io.cozy.banners');
  });

  it('left to the copies: replica not ready, unknown manifest, writes, other routes, no service', async () => {
    const { data } = server({ 'io.cozy.contacts': { status: 'never', synced_at: null } });
    expect(await data.respond(req('POST', '/data/io.cozy.contacts/_find', { selector: {} }))).toBeNull();
    expect(await data.respond(req('POST', '/data/io.cozy.triggers/_find', { selector: {} }))).toBeNull(); // untracked
    expect(await data.respond(req('PUT', '/data/io.cozy.contacts/c1', { _rev: '1-c1' }))).toBeNull();
    expect(await data.respond(req('POST', '/data/io.cozy.contacts/', {}))).toBeNull();
    expect(await data.respond(req('GET', '/data/io.cozy.contacts/_changes'))).toBeNull();
    expect(await data.respond(req('GET', '/settings/instance'))).toBeNull();
    const unknown = server({ 'io.cozy.contacts': { docs: CONTACTS } }, null).data;
    expect(await unknown.respond(req('GET', '/data/io.cozy.contacts/c1'))).toBeNull();
    const down = new DataOffline({ log: () => {}, permissions: () => CONTACTS_PERMS, replica: { docs: async () => null } });
    expect(await down.respond(req('GET', '/data/io.cozy.contacts/c1'))).toBeNull();
    // A replica that failed after a successful read is still served.
    const stale = server({ 'io.cozy.contacts': { status: 'error', synced_at: 5, docs: CONTACTS } }).data;
    expect((await stale.respond(req('GET', '/data/io.cozy.contacts/c1')))?.status).toBe(200);
  });
});
