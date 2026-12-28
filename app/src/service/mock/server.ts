// Mock sync service: speaks the twake-sync JSON-RPC protocol over a Unix socket (mode 600), with
// scripted states. Used by `pnpm dev`, the unit tests and the e2e tests until the real service
// is wired. Extra control methods (mock only): `mock.scenario {name, animate?}`, `mock.state`,
// `mock.activity {kind, data}` (appends an entry), `mock.conflict` (adds a content conflict).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { lineDecoder } from '../transport';
import { RPC_ERRORS } from '../contract';
import type { ActivityEntry, CachedFile, Conflict, DriveRefused, PendingOp, ServiceEvent, ServiceSettings, SyncStatus, TreeNode } from '../contract';
import { SCENARIOS, TREE, buildScenario } from './scenarios';
import type { FolderSeed, ScenarioName } from './scenarios';
import { fold, relevance } from '../../shared/launcher';
import { spaceKept } from '../../shared/present';
import type { SearchHit } from '../contract';

class Fail extends Error { constructor(readonly code: number, msg: string) { super(msg); } }

interface Node { id: string; path: string; name: string; type: 'directory' | 'file'; size: number; pinned: boolean; downloading?: number; children: Node[] }

const now = () => Date.now() / 1000;
const MB = 1024 * 1024;

export interface MockOptions { scenario?: ScenarioName; animate?: boolean; log?: (msg: string) => void }

export class MockService {
  status!: SyncStatus;
  activity: ActivityEntry[] = [];
  ops: PendingOp[] = [];
  conflicts: Conflict[] = [];
  /** Ops refused by a shared drive (state `refused`): their drive. */
  refusedDrives: Record<number, { sharing_id: string; name: string; read_only: boolean }> = {};
  settings: ServiceSettings = { cache_limit_bytes: 10 * 1024 * MB, min_free_bytes: 5 * 1024 * MB, evict_after_days: 30, upload_limit_bps: null, download_limit_bps: null,
    index_enabled: true, index_limit_bytes: 2 * 1024 * MB, index_exclude: [] };
  root!: Node;
  cache: CachedFile[] = [];
  scenario: ScenarioName = 'up_to_date';
  private nextActivityId = 1;
  private beforePause?: SyncStatus['state'];
  private subscribers = new Set<(e: ServiceEvent) => void>();
  private timers: NodeJS.Timeout[] = [];
  private animate = false;
  calls: { method: string; params: unknown }[] = [];

  constructor(private readonly opts: MockOptions = {}) {
    this.setScenario(opts.scenario ?? 'up_to_date', opts.animate ?? false);
  }

  setScenario(name: ScenarioName, animate = false) {
    if (!SCENARIOS.includes(name)) throw new Fail(RPC_ERRORS.INVALID_PARAMS, `unknown scenario: ${name}`);
    this.timers.forEach(clearTimeout);
    this.timers = [];
    const d = buildScenario(name, now());
    this.scenario = name;
    this.animate = animate;
    this.status = d.status;
    this.settings.cache_limit_bytes = d.status.cache_limit_bytes;
    this.ops = d.ops;
    this.conflicts = d.conflicts;
    this.refusedDrives = d.refusedDrives ?? {};
    this.nextActivityId = 1;
    // Stored oldest first; `activity` returns the most recent first.
    this.activity = [...d.activity].reverse().map(a => ({ ...a, id: this.nextActivityId++ }));
    this.root = buildTree();
    pinPath(this.root, '/Documents', true);
    pinPath(this.root, '/Projets/Lancement 2027', true);
    if (name === 'syncing') findNode(this.root, '/Projets/Lancement 2027')!.downloading = 72;
    this.cache = [
      { id: 'c1', path: '/Projets/Lancement 2027/Présentation comité.pptx', size: 7.8 * MB, last_open_at: now() - 86400, pinned: false },
      { id: 'c2', path: '/Photos/2026/Vacances-2026-0412.mov', size: 1.2 * 1024 * MB, last_open_at: now() - 23 * 86400, pinned: false },
      { id: 'c3', path: '/Documents/Rapport annuel 2025.pdf', size: 48 * MB, last_open_at: now() - 3 * 86400, pinned: true },
    ];
    this.pushStatus();
    if (animate && name === 'syncing') this.animateSync();
  }

  /** Syncing scenario: the running upload progresses, then everything completes. */
  private animateSync() {
    const tick = () => {
      const t = this.status.transfer;
      if (!t || this.status.paused) { this.timers.push(setTimeout(tick, 500)); return; }
      t.done_bytes = Math.min(t.total_bytes, t.done_bytes + 0.8 * MB);
      t.eta_s = Math.max(0, Math.round((t.total_bytes - t.done_bytes) / (0.8 * MB) / 2));
      const running = this.ops.find(o => o.state === 'running');
      if (running && running.size) running.progress_bytes = Math.min(running.size, (running.progress_bytes ?? 0) + 0.8 * MB);
      if (running && running.size && running.progress_bytes! >= running.size) {
        this.ops = this.ops.filter(o => o !== running);
        this.addActivity('uploaded', { path: running.item_path ?? '' });
        const next = this.ops[0];
        if (next) next.state = 'running';
      }
      if (t.done_bytes >= t.total_bytes) {
        for (const o of this.ops) this.addActivity('uploaded', { path: o.item_path ?? '' });
        this.ops = [];
        this.status = { ...this.status, state: 'up_to_date', pending_ops: 0, transfer: undefined, last_sync_at: now() };
        this.pushStatus();
        return;
      }
      this.status = { ...this.status, pending_ops: this.ops.length };
      this.pushStatus();
      this.timers.push(setTimeout(tick, 500));
    };
    this.timers.push(setTimeout(tick, 500));
  }

  subscribe(cb: (e: ServiceEvent) => void, afterId?: number): () => void {
    this.subscribers.add(cb);
    // Like twake-sync: replay the activity entries after `after_id`, then the current status.
    if (typeof afterId === 'number') this.activity.filter(a => a.id > afterId).forEach(entry => cb({ type: 'activity', entry }));
    cb({ type: 'status', status: this.snapshot() });
    return () => this.subscribers.delete(cb);
  }

  private emit(e: ServiceEvent) { this.subscribers.forEach(cb => cb(e)); }
  private snapshot(): SyncStatus {
    const failed = this.ops.filter(o => o.state === 'failed').length;
    const refused = this.ops.filter(o => o.state === 'refused').length;
    return { ...this.status, at: now(), pending_ops: this.ops.length - failed - refused, conflicts: this.openConflicts().length, failed_ops: failed,
      refused_ops: refused, drives_refused: this.drivesRefused() };
  }
  /** Like twake-sync's `drives.refused`: one entry per drive with refused writes. */
  private drivesRefused(): DriveRefused[] {
    const by = new Map<string, DriveRefused>();
    for (const o of this.ops.filter(x => x.state === 'refused')) {
      const d = this.refusedDrives[o.id];
      if (!d) continue;
      const e = by.get(d.sharing_id) ?? { ...d, ops: 0, items: [], next_retry: o.not_before ?? null };
      e.ops++;
      if (o.item_path && !e.items.includes(o.item_path)) e.items.push(o.item_path);
      by.set(d.sharing_id, e);
    }
    return [...by.values()];
  }
  private pushStatus() { this.emit({ type: 'status', status: this.snapshot() }); }
  private openConflicts() { return this.conflicts.filter(c => c.state === 'open'); }

  addActivity(kind: string, data: ActivityEntry['data']) {
    const entry: ActivityEntry = { id: this.nextActivityId++, at: now(), kind, data };
    this.activity.push(entry);
    if (this.activity.length > 500) this.activity.shift();
    this.emit({ type: 'activity', entry });
    return entry;
  }

  handle(method: string, p: Record<string, unknown> = {}): unknown {
    this.calls.push({ method, params: p });
    this.opts.log?.(`rpc ${method} ${JSON.stringify(p)}`);
    switch (method) {
      case 'status': return this.snapshot();
      case 'activity': {
        const limit = Math.min(Number(p.limit ?? 50), 500);
        if (typeof p.after_id === 'number') return this.activity.filter(a => a.id > (p.after_id as number)).slice(0, limit);
        return [...this.activity].reverse().slice(0, limit);
      }
      // Like twake-sync: the pending ops; with `all`, also the ones set aside (refused for good: `failed`).
      case 'ops.list': return p.all ? this.ops : this.ops.filter(o => o.state !== 'failed' && o.state !== 'refused');
      case 'ops.retry': {
        const ids = this.ops.filter(o => o.state === 'failed' && (p.id === undefined || o.id === p.id)).map(o => o.id);
        // The mock server accepts them this time: sent at once.
        for (const id of ids) {
          const o = this.ops.find(x => x.id === id)!;
          this.ops = this.ops.filter(x => x !== o);
          this.addActivity(o.kind === 'upload' ? 'uploaded' : o.kind === 'move' ? 'moved' : 'uploaded', { path: o.item_path ?? '' });
        }
        this.pushStatus();
        return { retried: ids.length };
      }
      case 'ops.revert': {
        if (typeof p.id !== 'number') throw new Fail(RPC_ERRORS.INVALID_PARAMS, 'expected "id"');
        const o = this.ops.find(x => x.id === p.id);
        if (!o) throw new Fail(RPC_ERRORS.NOT_FOUND, 'no such op');
        if (o.state !== 'failed') throw new Fail(RPC_ERRORS.SERVICE, 'op is not failed');
        this.ops = this.ops.filter(x => x !== o);
        const name = (o.item_path ?? '').split('/').pop() ?? '';
        const recovered = o.kind === 'upload' ? `/Récupérés/${name}` : null;
        this.addActivity('sync_reverted', { path: o.item_path ?? '', kind: o.kind, recovered_path: recovered });
        this.pushStatus();
        return { reverted: o.id, kind: o.kind, recovered_path: recovered };
      }
      case 'drives.refused': return this.drivesRefused();
      case 'drives.refused.send': case 'drives.refused.cancel': {
        if (typeof p.sharing_id !== 'string') throw new Fail(RPC_ERRORS.INVALID_PARAMS, 'expected "sharing_id"');
        const mine = this.ops.filter(o => o.state === 'refused' && this.refusedDrives[o.id]?.sharing_id === p.sharing_id);
        const drive = mine.length ? this.refusedDrives[mine[0].id].name : '';
        this.ops = this.ops.filter(o => !mine.includes(o));
        if (method === 'drives.refused.send') {
          // The mock drive accepts them this time (writable again).
          for (const o of mine) this.addActivity(o.kind === 'mkdir' ? 'created' : 'uploaded', { path: o.item_path ?? '' });
          this.pushStatus();
          return { retried: mine.length };
        }
        const recovered = mine.filter(o => o.kind === 'upload').length;
        this.addActivity('refused_cancelled', { drive, sharing_id: p.sharing_id, changes: mine.length, recovered });
        this.pushStatus();
        return { cancelled: mine.length, recovered };
      }
      case 'conflicts.list': return p.all ? this.conflicts : this.openConflicts();
      case 'conflicts.resolve': {
        const c = this.conflicts.find(x => x.id === p.id);
        if (typeof p.id !== 'number') throw new Fail(RPC_ERRORS.INVALID_PARAMS, 'expected "id"');
        if (!c || c.state !== 'open') throw new Fail(RPC_ERRORS.NOT_FOUND, 'no such conflict');
        if (!['keep_both', 'mine', 'server'].includes(p.choice as string)) throw new Fail(RPC_ERRORS.INVALID_PARAMS, 'expected "choice": keep_both | mine | server');
        c.state = 'resolved';
        c.resolution = p.choice as string;
        this.addActivity('conflict_resolved', { path: c.orig_path ?? c.orig_name, choice: p.choice });
        this.emit({ type: 'conflicts', conflicts: this.openConflicts() });
        this.pushStatus();
        return { resolved: c.id };
      }
      case 'pin': case 'unpin': {
        const target = typeof p.path === 'string' ? p.path : findById(this.root, p.id as string)?.path;
        if (!target) throw new Fail(RPC_ERRORS.INVALID_PARAMS, 'expected "id" or "path"');
        const n = findNode(this.root, target);
        if (!n) throw new Fail(RPC_ERRORS.NOT_FOUND, 'no such item');
        const pin = method === 'pin';
        pinPath(this.root, n.path, pin);
        this.addActivity(method, { path: n.path, id: n.id });
        if (pin && n.type === 'directory') {
          n.downloading = 0;
          const t = setTimeout(() => {
            n.downloading = undefined;
            this.addActivity('pinned_downloaded', { path: n.path, files: 12 });
            this.status = { ...this.status, pinned_bytes: pinnedSize(this.root) };
            this.pushStatus();
          }, 1500);
          this.timers.push(t);
        }
        const total = pinnedSize(this.root);
        this.status = { ...this.status, pinned_roots: countPinnedRoots(this.root), pinned_total_bytes: total, pinned_bytes: Math.min(this.status.pinned_bytes ?? 0, total) };
        this.pushStatus();
        return { id: n.id, path: n.path, pinned: pin };
      }
      case 'pause': case 'resume': {
        const pause = method === 'pause';
        if (pause && !this.status.paused) this.beforePause = this.status.state;
        const dur = typeof p.duration_s === 'number' ? p.duration_s : undefined;
        this.status = {
          ...this.status, paused: pause,
          state: pause ? 'paused' : (this.beforePause && this.beforePause !== 'paused' ? this.beforePause : 'up_to_date'),
          paused_until: pause && dur ? now() + dur : undefined,
        };
        this.addActivity(method, {});
        this.pushStatus();
        return { paused: pause };
      }
      case 'settings.get': return { ...this.settings };
      case 'settings.set': {
        let evicted_files = 0, evicted_bytes = 0;
        for (const [k, v] of Object.entries(p)) {
          if (!(k in this.settings)) throw new Fail(RPC_ERRORS.INVALID_PARAMS, `unknown setting: ${k}`);
          if (k === 'cache_limit_bytes' && (typeof v !== 'number' || v < 0)) throw new Fail(RPC_ERRORS.INVALID_PARAMS, 'cache_limit_bytes: integer expected');
          (this.settings as unknown as Record<string, unknown>)[k] = v;
        }
        if (typeof p.cache_limit_bytes === 'number') {
          // What is pinned does not count in the limit.
          evicted_bytes = Math.max(0, spaceKept(this.status).auto - p.cache_limit_bytes);
          evicted_files = Math.ceil(evicted_bytes / (10 * MB));
          this.status = { ...this.status, cache_limit_bytes: p.cache_limit_bytes, cache_bytes: this.status.cache_bytes - evicted_bytes };
          this.pushStatus();
        }
        return { ...this.settings, evicted_files, evicted_bytes };
      }
      case 'tree.list': {
        const n = findNode(this.root, (p.path as string) || '/');
        if (!n) throw new Fail(RPC_ERRORS.NOT_FOUND, 'no such item');
        return n.children.filter(c => c.type === 'directory').map(c => toTreeNode(c));
      }
      // (all modified at the same time; no favorite, nothing referenced)
      case 'files.query': return p.view === 'recent' ? this.searchNames({ q: '', type: 'file', limit: p.limit ?? 20 }).items : [];
      case 'search.names': return this.searchNames(p);
      case 'search.query': return this.searchQuery(p);
      case 'search.status': return { available: true, documents: Object.keys(MOCK_TEXTS).length, queued: 0, current: null,
        paused: this.settings.index_enabled === false ? 'disabled' : null,
        size_bytes: 48 * 1024, limit_bytes: this.settings.index_limit_bytes ?? 2 * 1024 ** 3, last_round_at: now(), last_error: null,
        counts: { indexed: Object.keys(MOCK_TEXTS).length, empty: 0, too_big: 0, failed: 0, text_bytes: 2048 }, failures: [],
        sandbox: { network: true, filesystem: true, mechanisms: ['rlimits', 'seccomp', 'landlock-6'] } };
      case 'search.reindex': return { started: true };
      case 'item.info': {
        const n = typeof p.id === 'string' ? findById(this.root, p.id) : findNode(this.root, String(p.path ?? ''));
        if (!n) throw new Fail(RPC_ERRORS.NOT_FOUND, 'no such item');
        return { id: n.id, rev: '1-mock', path: n.path, name: n.name, type: n.type, size: n.size };
      }
      case 'cache.list': return [...this.cache].sort((a, b) => b.size - a.size).slice(0, Number(p.limit ?? 20));
      case 'cache.evict': {
        const victims = this.cache.filter(c => !c.pinned && (p.all || c.path === p.path));
        this.cache = this.cache.filter(c => !victims.includes(c));
        const bytes = victims.reduce((s, c) => s + c.size, 0);
        const { pinned, auto } = spaceKept(this.status);
        this.status = { ...this.status, cache_bytes: pinned + (p.all ? 0 : Math.max(0, auto - bytes)) };
        this.pushStatus();
        return { evicted_files: victims.length, evicted_bytes: bytes };
      }
      case 'resync': this.addActivity('resync', {}); return { started: true };
      // ---- mock control ----
      case 'mock.scenario': this.setScenario(p.name as ScenarioName, Boolean(p.animate)); return { scenario: this.scenario };
      case 'mock.state': return { scenario: this.scenario, calls: this.calls.slice(-50) };
      case 'mock.activity': return this.addActivity(String(p.kind), (p.data as ActivityEntry['data']) ?? {});
      case 'mock.conflict': {
        const id = Math.max(0, ...this.conflicts.map(c => c.id)) + 1;
        const name = String(p.name ?? 'Notes atelier.md');
        const c: Conflict = {
          id, kind: 'content', orig_name: name, copy_name: name.replace(/(\.[^.]+)?$/, ' (conflit Ben)$1'),
          orig_path: `/Projets/Lancement 2027/${name}`, created_at: now(), state: 'open', copy_uploaded: true,
          local: { modified_at: now() - 600, size: 12 * 1024 }, remote: { modified_at: now() - 60, size: 13 * 1024, modified_by: 'Alice' },
        };
        this.conflicts.push(c);
        this.addActivity('conflict', { path: c.orig_path!, by: 'Alice' });
        this.emit({ type: 'conflicts', conflicts: this.openConflicts() });
        this.pushStatus();
        return c;
      }
      case '': throw new Fail(RPC_ERRORS.INVALID_REQUEST, 'invalid request: no method');
      default: throw new Fail(RPC_ERRORS.METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  /** `search.names` (launcher): same contract as twake-sync, over the mock tree. Local state: pinned below a pinned
   *  folder, a pending and a conflicted file of the mockup, cached when in the cache list, else online only. */
  private searchNames(p: Record<string, unknown>) {
    const t0 = Date.now();
    const q = String(p.q ?? ''), limit = Math.min(500, Number(p.limit ?? 50));
    let pool: { n: Node; pinned: boolean }[] = [];
    const walk = (n: Node, pinned: boolean) => { for (const c of n.children) { const pin = pinned || c.pinned; pool.push({ n: c, pinned: pin }); walk(c, pin); } };
    if (typeof p.dir === 'string') {
      const d = findNode(this.root, p.dir);
      if (!d || d.type !== 'directory') throw new Fail(RPC_ERRORS.NOT_FOUND, 'no such folder');
      const pinned = p.dir.split('/').filter(Boolean).some((_, i, a) => findNode(this.root, '/' + a.slice(0, i + 1).join('/'))?.pinned);
      pool = d.children.map(c => ({ n: c, pinned: pinned || c.pinned }));
    } else walk(this.root, false);
    if (p.type) pool = pool.filter(x => x.n.type === p.type);
    const scored = pool.flatMap(x => { const r = relevance(x.n.name, q); return r === null ? [] : [{ ...x, score: r }]; });
    if (typeof p.dir === 'string' && !q) scored.sort((a, b) => Number(b.n.type === 'directory') - Number(a.n.type === 'directory') || a.n.name.localeCompare(b.n.name, 'fr'));
    else scored.sort((a, b) => b.score - a.score || a.n.name.length - b.n.name.length);
    const items: SearchHit[] = scored.slice(0, limit).map(({ n, pinned, score }) => {
      const cached = this.cache.some(c => c.path === n.path);
      const state = n.name === 'Plan de lancement.docx' ? 'pending' : n.name === 'Rétroplanning.xlsx' ? 'conflict' : pinned ? 'pinned' : cached ? 'cached' : 'online';
      const parent = findNode(this.root, n.path.split('/').slice(0, -1).join('/') || '/');
      return { id: n.id, path: n.path, name: n.name, type: n.type, size: n.size, mtime: now() - 3600, dir_id: parent?.id ?? null, mime: null,
        state, pinned, available: n.type === 'file' && state !== 'online', score };
    });
    return { items, total: scored.length, indexed: pool.length, took_ms: Date.now() - t0 };
  }

  /** `search.query` (ADR 028): names (as search.names) merged with the texts of MOCK_TEXTS. Content matching here is a
   *  crude stand-in for the service's index: every query word (folded, 5 first letters for long words) must occur. */
  private searchQuery(p: Record<string, unknown>) {
    const t0 = Date.now();
    const q = String(p.q ?? ''), limit = Math.min(200, Number(p.limit ?? 50));
    const names = this.searchNames({ q, limit: 200, ...(p.type ? { type: p.type } : {}) }).items;
    const words = fold(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(w => (w.length > 5 ? w.slice(0, 5) : w));
    const byId = new Map<string, SearchHit>(names.map(h => [h.id, { ...h, match: 'name' }]));
    const all = this.searchNames({ q: '', limit: 500 }).items;
    for (const [path, text] of Object.entries(MOCK_TEXTS)) {
      const ft = fold(text);
      if (!words.length || !words.every(w => ft.includes(w))) continue;
      const hit = all.find(h => h.path === path) ?? names.find(h => h.path === path);
      if (!hit) continue;
      const snippet = mockSnippet(text, words);
      const prev = byId.get(hit.id);
      byId.set(hit.id, prev ? { ...prev, match: 'both', snippet, score: prev.score + 50 } : { ...hit, match: 'content', score: 300, snippet });
    }
    const items = [...byId.values()].filter(h => !p.type || h.type === p.type).sort((a, b) => b.score - a.score).slice(0, limit);
    return { items, name_total: names.length, content_hits: items.filter(i => i.snippet).length, took_ms: Date.now() - t0,
      index: { documents: Object.keys(MOCK_TEXTS).length, queued: 0, paused: null } };
  }

  dispose() { this.timers.forEach(clearTimeout); this.subscribers.clear(); }
}

/** Texts of a few mock files, for search.query. */
const MOCK_TEXTS: Record<string, string> = {
  '/Documents/Rapport annuel 2025.pdf': 'Rapport annuel 2025. Le chiffre d\'affaires progresse de 12 % ; les investissements portent sur la synchronisation hors ligne et le chiffrement des données.',
  '/Projets/Lancement 2027/Plan de lancement.docx': 'Calendrier du lancement : comité de pilotage le 14 janvier, recette en février, ouverture aux clients en mars.',
  '/Projets/Lancement 2027/Consignes.md': 'Consignes : déposer les comptes rendus du comité dans le dossier Réunions, au format Markdown.',
};

/** Fragment of `text` around the first query word, the words highlighted. */
function mockSnippet(text: string, words: string[]): { text: string; hl: boolean }[] {
  const tokens = text.split(/([\p{L}\p{N}]+)/u);
  const parts: { text: string; hl: boolean }[] = [];
  for (const t of tokens) {
    if (!t) continue;
    const hl = /[\p{L}\p{N}]/u.test(t) && words.some(w => fold(t).startsWith(w));
    const last = parts[parts.length - 1];
    if (last && !last.hl && !hl) last.text += t; else parts.push({ text: t, hl });
  }
  return parts;
}

function buildTree(): Node {
  const root: Node = { id: 'io.cozy.files.root-dir', path: '/', name: '', type: 'directory', size: 0, pinned: false, children: [] };
  let n = 0;
  const add = (parent: Node, seed: FolderSeed) => {
    const p = parent.path === '/' ? `/${seed.name}` : `${parent.path}/${seed.name}`;
    const node: Node = { id: `dir-${++n}`, path: p, name: seed.name, type: 'directory', size: seed.size, pinned: false, children: [] };
    parent.children.push(node);
    seed.children?.forEach(c => add(node, c));
    seed.files?.forEach(f => node.children.push({ id: `file-${++n}`, path: `${p}/${f.name}`, name: f.name, type: 'file', size: f.size, pinned: false, children: [] }));
  };
  TREE.forEach(s => add(root, s));
  root.size = root.children.reduce((s, c) => s + c.size, 0);
  return root;
}

function findNode(root: Node, p: string): Node | undefined {
  const norm = p.replace(/\/+$/, '') || '/';
  if (norm === '/') return root;
  for (const c of root.children) {
    if (c.path === norm) return c;
    if (norm.startsWith(c.path + '/')) return findNode(c, norm);
  }
  return undefined;
}

function findById(root: Node, id: string): Node | undefined {
  if (root.id === id) return root;
  for (const c of root.children) { const f = findById(c, id); if (f) return f; }
  return undefined;
}

function pinPath(root: Node, p: string, pinned: boolean) {
  const n = findNode(root, p);
  if (n) n.pinned = pinned;
}

const anyPinned = (n: Node): boolean => n.children.some(c => c.pinned || anyPinned(c));
const countPinnedRoots = (n: Node): number => n.children.reduce((s, c) => s + (c.pinned ? 1 : countPinnedRoots(c)), 0);
const pinnedSize = (n: Node): number => n.children.reduce((s, c) => s + (c.pinned ? c.size : pinnedSize(c)), 0);

function toTreeNode(n: Node): TreeNode {
  return {
    id: n.id, path: n.path, name: n.name, type: n.type, size: n.size, pinned: n.pinned,
    partially_pinned: !n.pinned && anyPinned(n),
    offline_state: n.downloading !== undefined ? 'downloading' : n.pinned ? 'up_to_date' : 'none',
    progress: n.downloading,
    has_children: n.children.some(c => c.type === 'directory'),
  };
}

/** Serves a MockService on a Unix socket (mode 600). Resolves once listening. */
export async function serveMock(socketPath: string, service: MockService): Promise<{ close: () => Promise<void> }> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(socketPath); } catch { /* absent */ }
  const conns = new Set<net.Socket>();
  const server = net.createServer(sock => {
    conns.add(sock);
    let unsubscribe: (() => void) | undefined;
    const write = (o: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify(o) + '\n'); };
    sock.on('data', lineDecoder(line => {
      if (unsubscribe) return; // like twake-sync: a subscribed connection only streams events
      let req: { id?: unknown; method?: unknown; params?: unknown };
      try { req = JSON.parse(line); } catch (e) {
        write({ jsonrpc: '2.0', id: null, error: { code: RPC_ERRORS.PARSE, message: `parse error: ${(e as Error).message}` } });
        return;
      }
      const id = req.id ?? null;
      if (req.method === 'subscribe') {
        write({ jsonrpc: '2.0', id, result: { subscribed: true } });
        const afterId = (req.params as { after_id?: unknown } | undefined)?.after_id;
        unsubscribe = service.subscribe(ev => write({ jsonrpc: '2.0', method: 'event', params: ev }), typeof afterId === 'number' ? afterId : undefined);
        return;
      }
      try {
        const result = service.handle(typeof req.method === 'string' ? req.method : '', (req.params ?? {}) as Record<string, unknown>);
        if (id !== null) write({ jsonrpc: '2.0', id, result });
      } catch (e) {
        const code = e instanceof Fail ? e.code : RPC_ERRORS.SERVICE;
        if (id !== null) write({ jsonrpc: '2.0', id, error: { code, message: (e as Error).message } });
      }
    }));
    sock.on('error', () => {});
    sock.on('close', () => { unsubscribe?.(); conns.delete(sock); });
  });
  const oldMask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  } finally { process.umask(oldMask); }
  fs.chmodSync(socketPath, 0o600);
  return {
    close: () => new Promise<void>(resolve => {
      conns.forEach(c => c.destroy());
      server.close(() => { try { fs.unlinkSync(socketPath); } catch { /* gone */ } resolve(); });
    }),
  };
}
