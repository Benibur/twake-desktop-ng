// Subset of CouchDB Mango queries (selectors, sort, limit, skip) evaluated in memory, for the requests the Twake Drive
// web app sends to `/files/_find` (applications-pwa.md § 2.3, § 5.3). An operator outside the subset throws
// `UnsupportedQuery`: the caller then answers with the last server response kept for that query, or an error,
// never with a wrong list.

export class UnsupportedQuery extends Error {}

type Doc = Record<string, unknown>;
export type Selector = Record<string, unknown>;
export interface MangoQuery { selector?: Selector; sort?: (string | Record<string, 'asc' | 'desc'>)[]; limit?: number; skip?: number; fields?: string[] }

const collator = new Intl.Collator('en', { sensitivity: 'variant' });

export function getField(doc: Doc, field: string): unknown {
  let v: unknown = doc;
  for (const part of field.split('.')) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
    v = (v as Doc)[part];
  }
  return v;
}

const rank = (v: unknown) => v === null ? 0 : typeof v === 'boolean' ? 1 : typeof v === 'number' ? 2 : typeof v === 'string' ? 3 : Array.isArray(v) ? 4 : 5;

/** CouchDB view collation: null < booleans < numbers < strings < arrays < objects. */
export function collate(a: unknown, b: unknown): number {
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'boolean' || typeof a === 'number') return a === b ? 0 : (a as number) < (b as number) ? -1 : 1;
  if (typeof a === 'string') return collator.compare(a, b as string);
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    for (let i = 0; i < Math.min(a.length, bb.length); i++) { const c = collate(a[i], bb[i]); if (c) return c; }
    return a.length - bb.length;
  }
  if (a === null) return 0;
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}

const isOperatorObject = (c: unknown): c is Record<string, unknown> =>
  !!c && typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length > 0 && Object.keys(c).every(k => k.startsWith('$'));

/** Does `value` (a field of the document, undefined when absent) satisfy the condition? */
function matchCondition(value: unknown, cond: unknown): boolean {
  if (!isOperatorObject(cond)) return value !== undefined && JSON.stringify(value) === JSON.stringify(cond);
  for (const [op, arg] of Object.entries(cond)) {
    let ok: boolean;
    switch (op) {
      case '$eq': ok = matchCondition(value, arg); break;
      case '$ne': ok = !matchCondition(value, arg); break;
      case '$gt': ok = value !== undefined && collate(value, arg) > 0; break;
      case '$gte': ok = value !== undefined && collate(value, arg) >= 0; break;
      case '$lt': ok = value !== undefined && collate(value, arg) < 0; break;
      case '$lte': ok = value !== undefined && collate(value, arg) <= 0; break;
      case '$exists': ok = (value !== undefined) === !!arg; break;
      case '$in': ok = value !== undefined && (arg as unknown[]).some(a => matchCondition(value, a)); break;
      case '$nin': ok = value === undefined || !(arg as unknown[]).some(a => matchCondition(value, a)); break;
      case '$or': ok = (arg as unknown[]).some(c => matchCondition(value, c)); break;
      case '$and': ok = (arg as unknown[]).every(c => matchCondition(value, c)); break;
      case '$not': ok = !matchCondition(value, arg); break;
      case '$regex': ok = typeof value === 'string' && new RegExp(arg as string).test(value); break;
      case '$elemMatch': ok = Array.isArray(value) && value.some(v => (v && typeof v === 'object' && !isOperatorObject(arg) ? matchSelector(v as Doc, arg as Selector) : matchCondition(v, arg))); break;
      case '$size': ok = Array.isArray(value) && value.length === arg; break;
      default: throw new UnsupportedQuery(`operator ${op}`);
    }
    if (!ok) return false;
  }
  return true;
}

export function matchSelector(doc: Doc, selector: Selector = {}): boolean {
  for (const [key, cond] of Object.entries(selector)) {
    if (key === '$and') { if (!(cond as Selector[]).every(s => matchSelector(doc, s))) return false; continue; }
    if (key === '$or') { if (!(cond as Selector[]).some(s => matchSelector(doc, s))) return false; continue; }
    if (key === '$nor') { if ((cond as Selector[]).some(s => matchSelector(doc, s))) return false; continue; }
    if (key === '$not') { if (matchSelector(doc, cond as Selector)) return false; continue; }
    if (key.startsWith('$')) throw new UnsupportedQuery(`operator ${key}`);
    if (!matchCondition(getField(doc, key), cond)) return false;
  }
  return true;
}

/** Filters, sorts and pages `docs` like CouchDB would. */
export function runQuery<T extends Doc>(docs: T[], q: MangoQuery): { docs: T[]; total: number } {
  const matched = docs.filter(d => matchSelector(d, q.selector));
  const sort = (q.sort ?? []).map(s => typeof s === 'string' ? { field: s, dir: 1 } : { field: Object.keys(s)[0], dir: Object.values(s)[0] === 'desc' ? -1 : 1 });
  if (sort.length) {
    matched.sort((a, b) => {
      for (const s of sort) { const c = collate(getField(a, s.field) ?? null, getField(b, s.field) ?? null); if (c) return c * s.dir; }
      return 0;
    });
  }
  const skip = q.skip ?? 0;
  const limit = q.limit ?? 25; // CouchDB's default limit
  return { docs: matched.slice(skip, skip + limit), total: matched.length };
}

/** The `dir_id` a selector is restricted to (plain equality or `$eq`), when there is one: the query can then be
 *  answered from the folder's children only. */
export function selectorDirId(selector: Selector = {}): string | null {
  const c = selector.dir_id;
  if (typeof c === 'string') return c;
  if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).$eq === 'string') return (c as Record<string, string>).$eq;
  return null;
}
