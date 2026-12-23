// Search of the platform (`POST /files/search`, cozy-stack docs/files.md) merged with the local full-text index in
// the launcher (ADR 028, requirement F6 of docs/specs/index-plein-texte.md): online, the files the server finds by
// their text while their content is not on this device are added to « Dans le contenu », marked as on the server.
// Pure functions shared by the main process (which asks the server) and the launcher window; unit-tested
// (tests/unit/remote-search.test.ts).
import type { SearchHit, SnippetPart } from '../service/contract';

/** A result of `POST /files/search` (JSON:API object of io.cozy.files). */
interface ServerHit {
  id?: unknown;
  attributes?: { name?: unknown; type?: unknown; mime?: unknown; path?: unknown; dir_id?: unknown; updated_at?: unknown; driveId?: unknown };
  meta?: { highlights?: { field?: unknown; text?: unknown; ranges?: unknown }[] };
}

/** Segments of a snippet of the platform: `text` cut at the matched words (`ranges`: `[start, length]` in UTF-16
 *  code units, the unit of JavaScript strings). Ranges out of the text or overlapping are skipped. */
export function segmentsOf(text: string, ranges: unknown): SnippetPart[] {
  const rs = (Array.isArray(ranges) ? ranges : [])
    .filter((r): r is [number, number] => Array.isArray(r) && Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[0] >= 0 && r[1] > 0)
    .sort((a, b) => a[0] - b[0]);
  const out: SnippetPart[] = [];
  let at = 0;
  for (const [start, len] of rs) {
    if (start < at || start + len > text.length) continue;
    if (start > at) out.push({ text: text.slice(at, start), hl: false });
    out.push({ text: text.slice(start, start + len), hl: true });
    at = start + len;
  }
  if (at < text.length) out.push({ text: text.slice(at), hl: false });
  return out;
}

/** Launcher hits of an answer of `POST /files/search`: items as seen by the server (`remote`), not on this device
 *  (`available: false`; the launcher completes them with the local state when the service knows the item). */
export function hitsOfServerSearch(body: unknown): SearchHit[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const hits: SearchHit[] = [];
  for (const d of data as ServerHit[]) {
    const a = d?.attributes;
    if (typeof d?.id !== 'string' || !a || typeof a.name !== 'string' || typeof a.path !== 'string') continue;
    const type = a.type === 'directory' ? 'directory' : 'file';
    const h = d.meta?.highlights?.find(x => x?.field === 'content' && typeof x.text === 'string');
    const mtime = typeof a.updated_at === 'string' ? Date.parse(a.updated_at) / 1000 : NaN;
    hits.push({
      id: d.id, name: a.name, path: a.path, type, state: 'online', pinned: false, available: false, score: 0,
      mime: typeof a.mime === 'string' ? a.mime : null, dir_id: typeof a.dir_id === 'string' ? a.dir_id : null,
      ...(Number.isFinite(mtime) ? { mtime } : {}),
      match: h ? 'content' : 'name',
      ...(h ? { snippet: segmentsOf(h.text as string, h.ranges) } : {}),
      remote: true,
    });
  }
  return hits;
}

/** « Dans le contenu » of the launcher: the local content hits first (instant, offline included), then the files
 *  only the server found by their text, without duplicates (an item already found locally, by name or by text,
 *  stays where it is). */
export function mergeContentHits(local: SearchHit[], remote: SearchHit[], shownIds: Iterable<string>, limit: number): SearchHit[] {
  const seen = new Set<string>(shownIds);
  for (const h of local) seen.add(h.id);
  const extra = remote.filter(h => h.match === 'content' && h.type === 'file' && !seen.has(h.id));
  return [...local, ...extra].slice(0, limit);
}
