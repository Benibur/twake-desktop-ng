// Fusion of the platform's search with the local index in the launcher (ADR 028, F6).
import { describe, expect, it } from 'vitest';
import type { SearchHit } from '../../src/service/contract';
import { hitsOfServerSearch, mergeContentHits, segmentsOf } from '../../src/shared/remote-search';

const local = (id: string, match: SearchHit['match'] = 'content'): SearchHit => ({
  id, path: `/Docs/${id}.pdf`, name: `${id}.pdf`, type: 'file', state: 'cached', pinned: false, available: true, score: 500, match,
});

describe('platform search in the launcher', () => {
  it('reads an answer of POST /files/search (cozy-stack docs/files.md)', () => {
    const body = {
      data: [
        { type: 'io.cozy.files', id: 'f1', attributes: { name: 'Quarterly report.pdf', type: 'file', mime: 'application/pdf', updated_at: '2026-11-15T10:00:00Z', dir_id: 'd1', path: '/Documents/2026/Quarterly report.pdf' }, meta: {} },
        { type: 'io.cozy.files', id: 'f2', attributes: { name: 'Team report.odt', type: 'file', path: '/Team/Reports/Team report.odt', driveId: 'aae6' },
          meta: { highlights: [{ field: 'content', text: 'The quarterly report of the team lists the sales.', ranges: [[14, 6]] }] } },
        { type: 'io.cozy.files', id: 'd2', attributes: { name: 'Reports', type: 'directory', path: '/Team/Reports' } },
        { type: 'io.cozy.files', id: 3, attributes: {} },
      ],
      links: { next: '/files/search?page%5Bcursor%5D=x' },
    };
    const hits = hitsOfServerSearch(body);
    expect(hits.map(h => [h.id, h.type, h.match])).toEqual([['f1', 'file', 'name'], ['f2', 'file', 'content'], ['d2', 'directory', 'name']]);
    expect(hits[0]).toMatchObject({ path: '/Documents/2026/Quarterly report.pdf', mime: 'application/pdf', mtime: Date.parse('2026-11-15T10:00:00Z') / 1000, remote: true, available: false, state: 'online' });
    expect(hits[1].snippet).toEqual([{ text: 'The quarterly ', hl: false }, { text: 'report', hl: true }, { text: ' of the team lists the sales.', hl: false }]);
    expect(hitsOfServerSearch({ errors: [{ status: '503' }] })).toEqual([]);
    expect(hitsOfServerSearch(null)).toEqual([]);
  });

  it('cuts a snippet at its ranges in UTF-16 code units, skipping bad ones', () => {
    expect(segmentsOf('été 日本 😀 fin', [[4, 2], [7, 2]])).toEqual([
      { text: 'été ', hl: false }, { text: '日本', hl: true }, { text: ' ', hl: false }, { text: '😀', hl: true }, { text: ' fin', hl: false }]);
    expect(segmentsOf('abc', [[1, 10], [-1, 1], 'x', [0, 1], [0, 2]])).toEqual([{ text: 'a', hl: true }, { text: 'bc', hl: false }]);
    expect(segmentsOf('abc', undefined)).toEqual([{ text: 'abc', hl: false }]);
  });

  it('adds after the local hits the files only the server found by their text, without duplicates', () => {
    const remote = hitsOfServerSearch({ data: [
      { id: 'a', attributes: { name: 'a.pdf', type: 'file', path: '/a.pdf' }, meta: { highlights: [{ field: 'content', text: 'x', ranges: [[0, 1]] }] } },
      { id: 'z', attributes: { name: 'z.pdf', type: 'file', path: '/z.pdf' }, meta: { highlights: [{ field: 'content', text: 'x', ranges: [[0, 1]] }] } },
      { id: 'n', attributes: { name: 'n.pdf', type: 'file', path: '/n.pdf' } },
      { id: 'byname', attributes: { name: 'b.pdf', type: 'file', path: '/b.pdf' }, meta: { highlights: [{ field: 'content', text: 'x', ranges: [[0, 1]] }] } },
    ] });
    const merged = mergeContentHits([local('a'), local('b')], remote, ['byname'], 10);
    expect(merged.map(h => [h.id, !!h.remote])).toEqual([['a', false], ['b', false], ['z', true]]);
    expect(mergeContentHits([local('a'), local('b')], remote, [], 2).map(h => h.id)).toEqual(['a', 'b']);
  });
});
