// Launcher (global shortcut, maquette/lanceur.html, v1 without the assistant): one field completing as you type.
// Folders and files of the Drive (service: search.names, offline included, local state of each item), Twake
// applications (installed list, apps.json), commands of Twake Desktop NG. Prefixes: `/` browse folders (Tab enters,
// ⌫ goes up), `>` applications and commands; `#` `@` `?` are announced for later. Best result + grey completion
// (Tab), preview on the right with the actions and their shortcuts. Logic in src/shared/launcher.ts.
// Content (ADR 028): search.query in parallel; files found by their text only go to « Dans le contenu », with the
// highlighted snippet (also shown for a name match whose text matches).
// Several accounts (ADR 034, Q7, Q15): the window shows every account; each file or folder carries its account (shown
// before its location), an application present in several accounts is one line with one chip per account.
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon, Folder, FolderOpen, Gear, Magnifier, Offline, Drive, LinkOut, Openapp, FileNew, History, Laptop, Globe, WarningCircle, Sync } from '@linagora/twake-icons';
import type { AppsList, LauncherRun, TwakeApp, UiState } from '../../shared/ipc';
import type { SearchHit, SnippetPart } from '../../service/contract';
import { focusSnippet } from '../../shared/snippet';
import { mergeContentHits } from '../../shared/remote-search';
import {
  browseQuery, commands, completion, emptyHistory, highlight, newDocumentName, parseQuery, rank, recentEntries, relevance,
  shortcutKeys as keyNames, stateView, unreachable,
} from '../../shared/launcher';
import type { Command, ItemKind, UsageHistory } from '../../shared/launcher';
import { formatBytes, formatRelative } from '../../shared/present';
import { AccountBadge, Logo, PauseGlyph, PlayGlyph } from '../components';
import { FileIcon } from '../fileIcon';
import { twake } from '../hooks';

// ---------------------------------------------------------------- items
interface Base { key: string; kind: ItemKind; name: string; relevance: number; score?: number }
interface FileItem extends Base { kind: 'file'; hit: SearchHit; unknownState?: boolean }
interface FolderItem extends Base { kind: 'folder'; hit: SearchHit; unknownState?: boolean }
type EntryItem = FileItem | FolderItem;
interface AppItem extends Base { kind: 'app'; app: TwakeApp }
interface CmdItem extends Base { kind: 'command'; cmd: Command }
/** Browse mode, after "> Nouveau document" + Tab: create the document in the folder being browsed. */
interface CreateItem { key: 'create'; kind: 'create'; name: string; cmd: Command; docName: string; relevance: number }
type Item = EntryItem | AppItem | CmdItem | CreateItem;

const toEntry = (h: SearchHit): EntryItem => (h.type === 'directory'
  ? { key: `file:${h.id}`, kind: 'folder', name: h.name, relevance: h.score, hit: h }
  : { key: `file:${h.id}`, kind: 'file', name: h.name, relevance: h.score, hit: h });
const parentOf = (p: string) => { const s = p.split('/').filter(Boolean); s.pop(); return s; };
const where = (p: string) => { const s = parentOf(p); return s.length ? s.join(' › ') : 'Twake Drive'; };

/** Several accounts: label and colour of each account (null with one account: nothing shown). */
type AccountsMap = Map<string, { label: string; color: string }> | null;
const AccountsCtx = createContext<AccountsMap>(null);
/** « Perso › Projets › 2027 »: the account first when there are several. */
function Where({ hit }: { hit: SearchHit }) {
  const accs = useContext(AccountsCtx);
  const a = accs && hit.account ? accs.get(hit.account) : undefined;
  return a ? <span className="acc-tag"><AccountBadge label={a.label} color={a.color} size={14} />{a.label} › {where(hit.path)}</span> : <>{where(hit.path)}</>;
}

function Highlighted({ text, query }: { text: string; query: string }) {
  const ranges = highlight(text, query);
  if (!ranges.length) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([a, b], i) => { if (a > at) out.push(text.slice(at, a)); out.push(<b className="m" key={i}>{text.slice(a, b)}</b>); at = b; });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/** Fragment of a file's text, matched words highlighted (`search.query`). */
function Snippet({ parts }: { parts: SnippetPart[] }) {
  return <span className="snip" data-testid="launcher-snippet">{parts.map((p, i) => p.hl ? <b className="m" key={i}>{p.text}</b> : <React.Fragment key={i}>{p.text}</React.Fragment>)}</span>;
}

/** A key. On a Mac, ⌘ for Ctrl: the launcher takes both. */
const Kbd = ({ k }: { k: string }) => <span className="kbd">{k === 'Ctrl' && document.documentElement.dataset.os === 'mac' ? '⌘' : k}</span>;
const Keys = ({ keys }: { keys: string[] }) => <span className="keys">{keys.map((k, i) => <Kbd key={i} k={k} />)}</span>;

function AppIcon({ app, size = 28 }: { app: TwakeApp; size?: number }) {
  return app.icon ? <img className="l-appic" src={app.icon} alt="" width={size} height={size} /> : <span className="l-appic letter" style={{ width: size, height: size }}>{app.name.charAt(0).toUpperCase()}</span>;
}

const CMD_ICONS: Record<string, React.ComponentType<React.SVGAttributes<SVGSVGElement>>> = {
  pause: PauseGlyph, resume: PlayGlyph, prefs: Gear, 'launcher-prefs': Gear, 'drive-folder': FolderOpen, activity: History, main: Laptop,
  conflicts: WarningCircle, 'twake-web': Globe, 'new-docx': FileNew, 'new-xlsx': FileNew, 'new-pptx': FileNew,
};

function ItemIcon({ it }: { it: Item }) {
  if (it.kind === 'folder' || it.kind === 'file') return <span className="ic"><FileIcon name={it.name} folder={it.kind === 'folder'} mime={it.hit.mime} /></span>;
  if (it.kind === 'app') return <span className="ic"><AppIcon app={it.app} /></span>;
  if (it.kind === 'create' || it.cmd.ext) return <span className="ic"><FileIcon name={`document.${it.cmd.ext}`} /></span>;
  return <span className="ic cmd"><Icon icon={CMD_ICONS[it.cmd.id] ?? Openapp} size={16} /></span>;
}

const KIND_GROUP: Record<string, string> = { folder: 'Dossiers', file: 'Fichiers', app: 'Applications', command: 'Commandes' };

// ---------------------------------------------------------------- view
export function Launcher({ state }: { state: UiState }) {
  const [raw, setRaw] = useState('');
  const [sel, setSel] = useState(0);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [contentHits, setContentHits] = useState<SearchHit[]>([]);
  /** Files the platform finds by their text (online, ADR 028 F6), added after the local ones. */
  const [remoteHits, setRemoteHits] = useState<SearchHit[]>([]);
  const [total, setTotal] = useState(0);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [history, setHistory] = useState<UsageHistory>(emptyHistory());
  const [apps, setApps] = useState<AppsList>({ apps: [] });
  const [recentFiles, setRecentFiles] = useState<SearchHit[]>([]);
  const [notice, setNotice] = useState<{ text: string; tone?: 'err' | 'info' } | null>(null);
  const [pendingCreate, setPendingCreate] = useState<{ cmd: Command; name: string } | null>(null);
  const [shortcutKeys, setShortcutKeys] = useState<string | null>(null);
  const [took, setTook] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  /** Going up a folder: select the one we come from once the parent is listed. */
  const selectAfter = useRef<string | null>(null);

  const q = parseQuery(raw);
  const s = state.status;
  const accounts: AccountsMap = useMemo(() => ((state.accounts?.length ?? 0) > 1 ? new Map(state.accounts!.map(a => [a.id, { label: a.label, color: a.color }])) : null), [state.accounts]);
  /** Browsing in several accounts: the account of the folder being browsed (none at the root: every account). */
  const browseAccount = useRef<string | undefined>(undefined);
  const offline = !state.connected || !!s?.offline;
  const fm = state.platform === 'win32' ? 'l\'Explorateur' : state.platform === 'darwin' ? 'le Finder' : 'Fichiers';

  // ------------------------------------------------------------ show / hide
  const reset = useCallback((query = '') => {
    setRaw(query); setSel(0); setNotice(null); setPendingCreate(null); setSearchError(null);
  }, []);
  useEffect(() => {
    const offShow = twake().launcher.onShow(({ query }) => {
      reset(query);
      void twake().launcher.history().then(setHistory);
      void twake().apps().then(setApps);
      input.current?.focus();
      // Two frames: the first one painted with the new content.
      requestAnimationFrame(() => requestAnimationFrame(() => void twake().launcher.shown()));
    });
    const offHidden = twake().launcher.onHidden(() => reset());
    void twake().launcher.history().then(setHistory);
    void twake().apps().then(setApps);
    void twake().launcher.shortcut().then(st => setShortcutKeys(st.keys));
    const offSc = twake().launcher.onShortcut(st => setShortcutKeys(st.keys));
    // Warms the service's name index (built once, about 0.3 s for 100 000 items).
    void twake().rpc('search.names', { q: '', limit: 0 }).catch(() => {});
    return () => { offShow(); offHidden(); offSc(); };
  }, [reset]);
  useEffect(() => { input.current?.focus(); }, [raw]);

  // ------------------------------------------------------------ service queries
  useEffect(() => {
    const id = ++seq.current;
    setSearchError(null);
    if (!state.connected) { setHits([]); setTotal(0); setContentHits([]); return; }
    let params: { q: string; limit: number; dir?: string } | null = null;
    if (q.mode === 'browse') params = { q: q.text, dir: q.dir, limit: 300 };
    else if (q.mode === 'all' && q.text.trim()) params = { q: q.text, limit: 40 };
    const acc = q.mode === 'browse' && q.segments.length ? browseAccount.current : undefined;
    if (!params) { setHits([]); setTotal(0); setContentHits([]); return; }
    // Content: from two characters on, files only; a service without the index (-32601) just gives none.
    if (q.mode === 'all' && q.text.trim().length >= 2) {
      twake().rpc('search.query', { q: q.text, limit: 20, type: 'file' }).then(r => {
        if (id === seq.current) setContentHits(r.items.filter(i => i.match && i.match !== 'name'));
      }, () => { if (id === seq.current) setContentHits([]); });
    } else setContentHits([]);
    // The platform's search, online only, once the typing pauses (one request per pause, not per key).
    setRemoteHits([]);
    let remoteTimer: ReturnType<typeof setTimeout> | undefined;
    if (q.mode === 'all' && q.text.trim().length >= 3 && !offline) {
      const text = q.text;
      remoteTimer = setTimeout(() => {
        void twake().launcher.remoteSearch(text).then(async r => {
          if (id !== seq.current || !r) return;
          // An item the service knows keeps its local view (state, path); the platform adds the snippet.
          const hs = await Promise.all(r.filter(h => h.match === 'content').map(h => twake().rpc('item.info', { id: h.id }).then(
            it => ({ ...h, path: it.path, state: it.state ?? h.state, pinned: it.state === 'pinned', available: !!it.state && it.state !== 'online', size: it.size }), () => h)));
          if (id === seq.current) setRemoteHits(hs);
        }, () => {});
      }, 350);
    }
    const t0 = performance.now();
    twake().rpc('search.names', params, acc).then(r => {
      if (id !== seq.current) return;
      setHits(acc ? r.items.map(h => ({ ...h, account: acc })) : r.items); setTotal(r.total); setTook(Math.round(performance.now() - t0));
    }, (e: { code?: number; message: string }) => {
      if (id !== seq.current) return;
      setHits([]); setTotal(0);
      setSearchError(e.code === -32601 ? 'Recherche indisponible : service de synchronisation à mettre à jour.'
        : e.code === -32004 && q.mode === 'browse' ? `Dossier introuvable : ${q.dir}` : `Recherche impossible : ${e.message}`);
    });
    return () => clearTimeout(remoteTimer);
  }, [raw, state.connected]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opening state: recently modified files when the history is empty.
  useEffect(() => {
    if (!state.connected) { setRecentFiles([]); return; } // perhaps the account was removed
    if (raw) return;
    void twake().rpc('files.query', { view: 'recent', limit: 6 }).then(r => setRecentFiles(r.map(f => ({
      id: f.id, path: f.path, name: f.name, type: f.type, size: f.size, mtime: f.mtime, dir_id: f.dir_id, mime: f.mime,
      state: f.available ? 'cached' : 'online', pinned: !!f.pinned, available: !!f.available, score: 500,
    })))).catch(() => setRecentFiles([]));
  }, [raw, state.connected]);

  // ------------------------------------------------------------ items
  const cmdList = useMemo(() => commands({ paused: !!s?.paused, conflicts: s?.conflicts ?? 0, fileManager: fm, connected: state.connected, office: state.platform !== 'darwin' }), [s?.paused, s?.conflicts, fm, state.connected, state.platform]);
  const appItems = useCallback((text: string): AppItem[] => apps.apps.flatMap(a => {
    const r = relevance(a.name, text, [a.slug, a.slug === 'drive' ? 'fichiers' : '']);
    return r === null ? [] : [{ key: `app:${a.slug}`, kind: 'app' as const, name: a.name, relevance: r, app: a }];
  }), [apps]);
  const cmdItems = useCallback((text: string): CmdItem[] => cmdList.flatMap(c => {
    // "> nouveau document Compte rendu": the command matches its own words, the rest names the document.
    const named = c.ext && newDocumentName(text, c);
    const r = named ? 1000 : relevance(c.name, text, c.keywords);
    return r === null ? [] : [{ key: `cmd:${c.id}`, kind: 'command' as const, name: c.name, relevance: r, cmd: c }];
  }), [cmdList]);

  const { groups, flat } = useMemo(() => {
    const groups: { title: string; count?: number; items: Item[] }[] = [];
    if (q.mode === 'soon') return { groups, flat: [] as Item[] };
    if (q.mode === 'browse') {
      const items: Item[] = hits.map(toEntry);
      if (pendingCreate) items.unshift({ key: 'create', kind: 'create', name: pendingCreate.name || 'Sans titre', cmd: pendingCreate.cmd, docName: pendingCreate.name, relevance: 1000 });
      groups.push({ title: q.segments.length ? q.segments[q.segments.length - 1] : 'Twake Drive', count: total, items });
    } else if (q.mode === 'commands') {
      const ranked = rank([...appItems(q.text), ...cmdItems(q.text)], history, raw);
      const cmds = ranked.filter(i => i.kind === 'command'), as = ranked.filter(i => i.kind === 'app');
      // Best match first: commands when they match better.
      const first = ranked[0]?.kind === 'app' ? [['Applications', as], ['Commandes', cmds]] : [['Commandes', cmds], ['Applications', as]];
      for (const [t, its] of first as [string, Item[]][]) if (its.length) groups.push({ title: t, items: its });
    } else if (!q.text.trim()) {
      const rec = recentEntries(history, 6).map(([key, e]) => {
        if (e.kind === 'app') { const app = apps.apps.find(a => `app:${a.slug}` === key); return app ? { key, kind: 'app', name: app.name, relevance: 0, app } as AppItem : null; }
        if (e.kind === 'command') { const cmd = cmdList.find(c => `cmd:${c.id}` === key); return cmd ? { key, kind: 'command', name: cmd.name, relevance: 0, cmd } as CmdItem : null; }
        const hit: SearchHit = { id: key.slice(5), path: e.path ?? `/${e.label}`, name: e.label, type: e.kind === 'folder' ? 'directory' : 'file', state: 'online', pinned: false, available: false, score: 0, account: e.account };
        return { ...toEntry(hit), unknownState: true } as EntryItem;
      }).filter((x): x is AppItem | CmdItem | EntryItem => !!x);
      if (rec.length) groups.push({ title: 'Récents', items: rec });
      const recentKeys = new Set(rec.map(r => r.key));
      const mod = recentFiles.map(toEntry).filter(i => !recentKeys.has(i.key)).slice(0, rec.length ? 3 : 6);
      if (mod.length) groups.push({ title: 'Modifiés récemment', items: mod });
      const as = rank(appItems(''), history, '').filter(i => !recentKeys.has(i.key)).slice(0, 4);
      if (as.length) groups.push({ title: 'Applications', items: as });
    } else {
      // A name match whose text matches too shows its snippet.
      const snippets = new Map(contentHits.map(h => [h.id, h.snippet]));
      const named = hits.map(h => (snippets.get(h.id) ? { ...h, snippet: snippets.get(h.id) } : h));
      const ranked = rank<Exclude<Item, CreateItem>>([...named.map(toEntry), ...appItems(q.text), ...cmdItems(q.text)], history, q.text);
      if (ranked.length) {
        groups.push({ title: 'Meilleur résultat', items: [ranked[0]] });
        const rest = ranked.slice(1);
        const limits: Record<string, number> = { folder: 6, file: 12, app: 5, command: 4 };
        for (const k of ['folder', 'file', 'app', 'command'] as const) {
          const its = rest.filter(i => i.kind === k).slice(0, limits[k]);
          const count = k === 'file' || k === 'folder' ? undefined : undefined;
          if (its.length) groups.push({ title: KIND_GROUP[k], count, items: its });
        }
      }
      const byName = new Set(hits.map(h => h.id));
      const inText = mergeContentHits(contentHits.filter(h => h.match === 'content' && !byName.has(h.id)), remoteHits, byName, 8).map(toEntry);
      if (inText.length) groups.push({ title: 'Dans le contenu', items: inText });
    }
    return { groups, flat: groups.flatMap(g => g.items) };
  }, [q.mode, q.text, q.segments.join('/'), hits, contentHits, remoteHits, total, history, apps, cmdList, recentFiles, pendingCreate, appItems, cmdItems, raw]); // eslint-disable-line react-hooks/exhaustive-deps

  const selIndex = Math.min(sel, Math.max(0, flat.length - 1));
  const current: Item | undefined = flat[selIndex];
  useEffect(() => { setSel(0); }, [raw]);
  useEffect(() => {
    if (!selectAfter.current) return;
    const i = flat.findIndex(it => it.kind === 'folder' && it.name === selectAfter.current);
    if (i >= 0) { setSel(i); selectAfter.current = null; }
  }, [flat]);
  useLayoutEffect(() => { listRef.current?.querySelector('.it.sel')?.scrollIntoView({ block: 'nearest' }); }, [selIndex, flat.length]);

  // Grey completion: the best result's name (selected folder while browsing) when it starts with what was typed.
  const ghost = q.mode === 'soon' || !q.text ? '' : completion(q.text, current && current.kind !== 'create' ? current.name : '');

  // ------------------------------------------------------------ actions
  const remember = (it: Item) => {
    if (it.kind === 'create') return;
    const info = it.kind === 'app' ? { label: it.name, kind: it.kind, slug: it.app.slug }
      : it.kind === 'command' ? { label: it.name, kind: it.kind } : { label: it.name, kind: it.kind, path: it.hit.path, ...(it.hit.account ? { account: it.hit.account } : {}) };
    void twake().launcher.use(it.key, info, q.mode === 'all' ? q.text : raw).then(setHistory);
  };
  const runIt = async (r: LauncherRun) => {
    const err = await twake().launcher.run(r);
    if (err) setNotice({ text: err, tone: 'err' });
  };
  const createDir = q.mode === 'browse' ? q.dir : (localStorage.getItem('launcher.createDir') ?? '/');

  const primary = async (it: Item | undefined = current) => {
    if (!it) return;
    if (it.kind === 'file' || it.kind === 'folder') {
      const why = !!it.unknownState ? null : unreachable(it.hit, offline);
      if (why) { setNotice({ text: `Hors ligne : « ${it.name} » n'est pas sur cet ordinateur (${why}). Il s'ouvrira au retour du réseau ; « Garder hors ligne » le télécharge dès que possible.`, tone: 'info' }); return; }
      remember(it);
      if (it.kind === 'folder') { localStorage.setItem('launcher.createDir', it.hit.path); if (it.hit.account) localStorage.setItem('launcher.createAccount', it.hit.account); else localStorage.removeItem('launcher.createAccount'); }
      return runIt({ type: 'open', kind: it.kind, path: it.hit.path, localPath: it.hit.local_path, account: it.hit.account });
    }
    if (it.kind === 'app') { remember(it); return runIt({ type: 'app', slug: it.app.slug, account: it.app.accounts?.[0]?.id }); }
    if (it.kind === 'create') return runIt({ type: 'new-document', dir: q.dir, ext: it.cmd.ext!, name: it.docName, account: browseAccount.current });
    remember(it);
    const c = it.cmd;
    if (c.id === 'pause' || c.id === 'resume') {
      try { await twake().rpc(c.id); await twake().launcher.hide(); } catch (e) { setNotice({ text: (e as Error).message, tone: 'err' }); }
      return;
    }
    if (c.ext) return runIt({ type: 'new-document', dir: createDir, ext: c.ext, name: newDocumentName(q.text, c), account: localStorage.getItem('launcher.createAccount') || undefined });
    return runIt({ type: 'command', id: c.id });
  };
  const secondary = (it: Item | undefined = current) => {
    if (!it) return;
    if (it.kind === 'file') { remember(it); return runIt({ type: 'reveal', path: it.hit.path, localPath: it.hit.local_path, account: it.hit.account }); }
    if (it.kind === 'folder') { remember(it); return runIt({ type: 'drive-web', dirId: it.hit.id, account: it.hit.account }); }
    if (it.kind === 'app') { remember(it); return runIt({ type: 'app', slug: it.app.slug, browser: true, account: it.app.accounts?.[0]?.id }); }
  };
  const tertiary = (it: Item | undefined = current) => {
    if (it?.kind === 'file') { remember(it); return runIt({ type: 'drive-web', dirId: it.hit.dir_id, account: it.hit.account }); }
  };
  const togglePin = async (it: Item | undefined = current) => {
    if (!it || (it.kind !== 'file' && it.kind !== 'folder')) return;
    try {
      const r = await twake().rpc(it.hit.pinned ? 'unpin' : 'pin', { id: it.hit.id }, it.hit.account);
      setHits(hs => hs.map(h => (h.id === it.hit.id ? { ...h, pinned: r.pinned, state: r.pinned ? (h.available ? 'pinned' : h.state) : h.state } : h)));
      setNotice({ text: r.pinned ? `« ${it.name} » sera gardé sur cet ordinateur${offline ? ' (téléchargé au retour du réseau)' : ''}.` : `« ${it.name} » n'est plus gardé hors ligne.`, tone: 'info' });
    } catch (e) { setNotice({ text: (e as Error).message, tone: 'err' }); }
  };
  /** Tab: accept the completion; enter a folder (browsing, or from a result); new document → choose its folder. */
  const tab = () => {
    const it = current;
    if (q.mode === 'browse') {
      if (it?.kind === 'folder') { browseAccount.current = it.hit.account ?? browseAccount.current; return setRaw(browseQuery([...q.segments, it.name])); }
      if (ghost && current && current.kind !== 'create') return setRaw(browseQuery(q.segments, current.name));
      return;
    }
    if (it?.kind === 'command' && it.cmd.ext) {
      setPendingCreate({ cmd: it.cmd, name: newDocumentName(q.text, it.cmd) });
      const segs = createDir.split('/').filter(Boolean);
      browseAccount.current = localStorage.getItem('launcher.createAccount') || undefined;
      return setRaw(browseQuery(segs));
    }
    if (ghost && current && current.kind !== 'create') return setRaw((q.mode === 'commands' ? '>' : '') + current.name);
    if (it?.kind === 'folder') { browseAccount.current = it.hit.account; return setRaw(browseQuery(it.hit.path.split('/').filter(Boolean))); }
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const k = e.key;
    if (k === 'Escape') { e.preventDefault(); if (notice) setNotice(null); else void twake().launcher.hide(); return; }
    if (k === 'ArrowDown') { e.preventDefault(); setSel(i => Math.min(flat.length - 1, i + 1)); setNotice(null); return; }
    if (k === 'ArrowUp') { e.preventDefault(); setSel(i => Math.max(0, i - 1)); setNotice(null); return; }
    if (k === 'Tab') { e.preventDefault(); tab(); return; }
    if (k === 'Enter') {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) void secondary(); else if (e.shiftKey) void tertiary(); else void primary();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'd') { e.preventDefault(); void togglePin(); return; }
    if (k === 'Backspace' && input.current && input.current.selectionStart === 0 && input.current.selectionEnd === 0) {
      // ⌫ at the start of the field: up one folder, or out of the prefix.
      if (q.mode === 'browse') { e.preventDefault(); selectAfter.current = q.segments[q.segments.length - 1] ?? null; setRaw(q.segments.length ? browseQuery(q.segments.slice(0, -1)) : ''); if (!q.segments.length) setPendingCreate(null); return; }
      if (q.mode === 'commands' || q.mode === 'soon') { e.preventDefault(); setRaw(q.text); return; }
    }
    if (k === 'ArrowRight' && ghost && input.current?.selectionStart === q.text.length) { e.preventDefault(); tab(); }
  };

  // Text of the field: what follows the prefix (the prefix itself is shown as a token).
  const prefixPart = q.mode === 'browse' ? browseQuery(q.segments) : q.mode === 'commands' ? '>' : q.mode === 'soon' ? q.prefix! : '';
  const onInput = (v: string) => { setNotice(null); setRaw(q.mode === 'all' ? v : prefixPart + v); };

  // ------------------------------------------------------------ render
  return (
    <AccountsCtx.Provider value={accounts}>
    <div className={`launcher${offline ? ' offline' : ''}`} data-testid="view-launcher" data-mode={q.mode} data-os={state.platform}>
      <div className="lch" onMouseDown={e => { if (e.target !== input.current) e.preventDefault(); }}>
        <div className="lin">
          <span className={`lg${offline ? ' off' : ''}`}>{offline ? <Icon icon={Offline} size={18} /> : <Logo size={30} />}</span>
          <div className="q">
            {q.mode === 'browse' && (
              <span className="toks" data-testid="launcher-path">
                <span className="tok"><Icon icon={Drive} size={14} />Twake Drive</span>
                {q.segments.map((sg, i) => <React.Fragment key={i}><span className="sep">›</span><span className="tok">{sg}</span></React.Fragment>)}
                <span className="sep">›</span>
              </span>
            )}
            {q.mode === 'commands' && <span className="tok cmd" title="Applications et commandes">&gt;</span>}
            {q.mode === 'soon' && <span className="tok soon">{q.prefix}</span>}
            <span className="field">
              <span className="ghost" aria-hidden><span className="typed">{q.mode === 'all' ? raw : q.text}</span>{ghost}</span>
              <input ref={input} value={q.mode === 'all' ? raw : q.text} onChange={e => onInput(e.target.value)} onKeyDown={onKey}
                placeholder={q.mode === 'browse' ? 'filtrer ce dossier…' : q.mode === 'commands' ? 'application ou commande…' : 'Rechercher un fichier, un dossier, une application, une commande…'}
                spellCheck={false} autoFocus data-testid="launcher-input" aria-label="Rechercher" />
            </span>
          </div>
          <span className="mode">
            {offline ? <><Icon icon={Offline} size={14} />hors ligne</> : ghost ? <><Kbd k="Tab" /> compléter</> : null}
          </span>
        </div>
        <div className="lbody">
          <div className="list" ref={listRef} data-testid="launcher-list">
            {q.mode === 'soon' && (
              <div className="soon-box" data-testid="launcher-soon">
                <b>{q.prefix === '#' ? 'Tags' : q.prefix === '@' ? 'Personnes' : 'Assistant'} : bientôt</b>
                <div className="small muted">{q.prefix === '#' ? 'La recherche par tag (#urgent, #factures…) arrive dans une prochaine version.' : q.prefix === '@' ? 'Les fiches de personnes (Contacts, Chat, Agenda) arrivent dans une prochaine version.' : 'Les questions à l\'assistant arrivent dans une prochaine version.'}</div>
              </div>
            )}
            {searchError && <div className="l-msg err" data-testid="launcher-error">{searchError}</div>}
            {!state.connected && q.mode !== 'commands' && <div className="l-msg" data-testid="launcher-noservice">Le service de synchronisation ne répond pas : fichiers et dossiers indisponibles.</div>}
            {groups.map((g, gi) => (
              <div key={gi} className="grp">
                <div className="gh">{g.title}{g.count !== undefined && <span className="c">{g.count.toLocaleString('fr-FR')} élément{g.count > 1 ? 's' : ''}</span>}</div>
                {g.items.map(it => {
                  const i = flat.indexOf(it);
                  return <Row key={it.key} it={it} sel={i === selIndex} query={q.mode === 'all' || q.mode === 'commands' || q.mode === 'browse' ? q.text : ''} offline={offline} browse={q.mode === 'browse'}
                    onHover={() => setSel(i)} onClick={() => { setSel(i); void primary(it); }} />;
                })}
              </div>
            ))}
            {!searchError && q.mode !== 'soon' && flat.length === 0 && (raw || q.mode !== 'all') && state.connected && (
              <div className="empty" data-testid="launcher-empty">{q.mode === 'browse' ? (q.text ? 'Aucun élément de ce dossier ne correspond.' : 'Dossier vide.') : 'Aucun résultat.'}</div>
            )}
          </div>
          <div className="prev" data-testid="launcher-preview">
            {notice && <div className={`l-notice ${notice.tone ?? ''}`} data-testid="launcher-notice">{notice.text}</div>}
            {!raw ? <Help shortcut={shortcutKeys} platform={state.platform} /> : current ? <Preview it={current} offline={offline} fm={fm} createDir={createDir} q={q.text}
              actions={{ primary: () => void primary(), secondary: () => void secondary(), tertiary: () => void tertiary(), pin: () => void togglePin(), enter: tab }} /> : null}
          </div>
        </div>
        <div className="lfoot" data-testid="launcher-foot">
          <span className="st">
            {!state.connected ? <><Icon icon={WarningCircle} size={13} />Service de synchronisation arrêté</>
              : offline ? <><Icon icon={Offline} size={13} />Hors ligne · index local{s?.offline_since ? ` depuis ${formatRelative(s.offline_since)}` : ''}</>
              : <><Icon icon={Sync} size={13} />Index local à jour{s?.items ? ` · ${s.items.toLocaleString('fr-FR')} éléments` : ''}{took !== null && raw ? ` · ${took} ms` : ''}</>}
          </span>
          {q.mode === 'browse'
            ? <><span className="h"><Kbd k="Tab" /> entrer</span><span className="h"><Kbd k="⌫" /> remonter</span><span className="h"><Kbd k="↵" /> ouvrir</span></>
            : <><span className="h"><Kbd k="↑" /><Kbd k="↓" /> choisir</span><span className="h"><Kbd k="↵" /> ouvrir</span><span className="h"><Kbd k="Tab" /> compléter</span></>}
          <span className="h"><Kbd k="Échap" /> fermer</span>
        </div>
      </div>
    </div>
    </AccountsCtx.Provider>
  );
}

function Row({ it, sel, query, offline, browse, onHover, onClick }: { it: Item; sel: boolean; query: string; offline: boolean; browse: boolean; onHover: () => void; onClick: () => void }) {
  let sub: React.ReactNode = null;
  let dim = false;
  let right: React.ReactNode = sel ? <Kbd k="↵" /> : null;
  if (it.kind === 'file' || it.kind === 'folder') {
    const h = it.hit;
    const known = !(!!it.unknownState);
    const sv = stateView(h.state, h.type, h.pinned);
    const why = known ? unreachable(h, offline) : null;
    dim = !!why;
    sub = <>{known && <span className={`stl ${sv.tone}`}>{sv.label}</span>}{known && <span className="dot">·</span>}{browse ? (it.kind === 'folder' ? 'dossier' : formatBytes(h.size)) : <Where hit={h} />}{why && <><span className="dot">·</span>{why}</>}</>;
    if (sel && browse && it.kind === 'folder') right = <><Kbd k="Tab" /> entrer</>;
  } else if (it.kind === 'app') {
    dim = offline && it.app.slug !== 'drive';
    sub = <>Application Twake{dim ? ' · a besoin du réseau' : it.app.slug === 'drive' && offline ? ' · disponible hors ligne' : ''}</>;
    // One chip per account that has the application (Q15): a click opens it in that account.
    if (it.app.accounts && it.app.accounts.length > 1) {
      right = <span className="l-chips" data-testid="launcher-app-accounts">{it.app.accounts.map(a => (
        <button key={a.id} className="acc-chip" title={`Ouvrir dans ${a.label}`} onMouseDown={e => e.preventDefault()}
          onClick={e => { e.stopPropagation(); void twake().launcher.run({ type: 'app', slug: it.app.slug, account: a.id }); }} data-testid={`launcher-app-${a.id}`}>
          <AccountBadge label={a.label} color={a.color} size={16} />{a.label}</button>))}{sel && <Kbd k="↵" />}</span>;
    }
  } else if (it.kind === 'command') sub = it.cmd.sub;
  else sub = 'Créer le document ici et l\'ouvrir dans l\'éditeur Twake';
  const title = it.kind === 'create' ? `Créer « ${(it.docName || 'Sans titre').replace(new RegExp(`\\.${it.cmd.ext}$`), '')}.${it.cmd.ext} » ici` : it.name;
  return (
    <div className={`it${sel ? ' sel' : ''}${dim ? ' dim' : ''}`} onMouseMove={onHover} onClick={onClick} data-testid="launcher-item" data-key={it.key} data-kind={it.kind}>
      <ItemIcon it={it} />
      <div className="t"><div className="nm"><Highlighted text={title} query={it.kind === 'create' ? '' : query} /></div><div className="sub">{sub}</div>
        {(it.kind === 'file' && !browse && it.hit.snippet?.length) ? <div className="sub snipline"><Snippet parts={focusSnippet(it.hit.snippet)} /></div> : null}</div>
      {right && <span className="r">{right}</span>}
    </div>
  );
}

function Act({ icon, label, keys, onClick, hl, testid }: { icon: React.ComponentType<React.SVGAttributes<SVGSVGElement>>; label: string; keys: string[]; onClick: () => void; hl?: boolean; testid?: string }) {
  return <button className={`act-l${hl ? ' hl' : ''}`} onMouseDown={e => e.preventDefault()} onClick={onClick} data-testid={testid}><Icon icon={icon} size={15} /><span className="grow">{label}</span><Keys keys={keys} /></button>;
}

type Actions = { primary: () => void; secondary: () => void; tertiary: () => void; pin: () => void; enter: () => void };

function Preview({ it, offline, fm, createDir, q, actions }: { it: Item; offline: boolean; fm: string; createDir: string; q: string; actions: Actions }) {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    setCount(null);
    if (it.kind !== 'folder') return;
    let alive = true;
    void twake().rpc('search.names', { q: '', dir: it.hit.path, limit: 0 }, it.hit.account).then(r => { if (alive) setCount(r.total); }).catch(() => {});
    return () => { alive = false; };
  }, [it.key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (it.kind === 'file' || it.kind === 'folder') {
    const h = it.hit, known = !(!!it.unknownState);
    const sv = stateView(h.state, h.type, h.pinned);
    const why = known ? unreachable(h, offline) : null;
    return (
      <>
        <h3><FileIcon name={h.name} folder={it.kind === 'folder'} mime={h.mime} size={32} /><span className="nm">{h.name}</span></h3>
        <div className="meta">
          <span>Emplacement</span><span className="v"><Where hit={h} /></span>
          {known && <><span>{it.kind === 'folder' ? 'Hors ligne' : 'État'}</span><span className={`v stl ${sv.tone}`} data-testid="launcher-state">{sv.label}{why ? ` · ${why}` : ''}</span></>}
          {it.kind === 'folder' ? <><span>Contenu</span><span className="v">{count === null ? '…' : `${count.toLocaleString('fr-FR')} élément${count > 1 ? 's' : ''}`}</span></>
            : known && <><span>Taille</span><span className="v">{formatBytes(h.size)}</span></>}
          {h.mtime ? <><span>Modifié</span><span className="v">{formatRelative(h.mtime)}</span></> : null}
        </div>
        {h.snippet?.length ? <div className="card3 small snipcard"><span className="muted">{h.remote ? 'Dans le texte (recherche de votre espace Twake)' : 'Dans le texte'}</span><Snippet parts={h.snippet} /></div> : null}
        {known && (
          <button className="card3 pinrow" onMouseDown={e => e.preventDefault()} onClick={actions.pin} data-testid="launcher-pin">
            <span className="grow"><b>Toujours disponible hors ligne</b><span className="small muted">{h.pinned ? 'Gardé sur cet ordinateur' : it.kind === 'folder' ? 'Télécharger tout le dossier' : 'Télécharger et garder ce fichier'}</span></span>
            <span className={`sw${h.pinned ? ' on' : ''}`} /><Keys keys={['Ctrl', 'D']} />
          </button>
        )}
        <div className="acts">
          {it.kind === 'file' ? <>
            <Act icon={Openapp} label={/\.(docx|xlsx|pptx)$/i.test(h.name) ? 'Ouvrir dans l\'éditeur Twake' : 'Ouvrir'} keys={['↵']} onClick={actions.primary} hl testid="act-open" />
            <Act icon={FolderOpen} label={`Afficher dans ${fm}`} keys={['Ctrl', '↵']} onClick={actions.secondary} />
            <Act icon={Drive} label="Afficher dans Twake Drive" keys={['⇧', '↵']} onClick={actions.tertiary} />
          </> : <>
            <Act icon={FolderOpen} label={`Ouvrir dans ${fm}`} keys={['↵']} onClick={actions.primary} hl testid="act-open" />
            <Act icon={Drive} label="Ouvrir dans Twake Drive" keys={['Ctrl', '↵']} onClick={actions.secondary} />
            <Act icon={Folder} label="Entrer dans le dossier" keys={['Tab']} onClick={actions.enter} />
          </>}
        </div>
      </>
    );
  }
  if (it.kind === 'app') {
    const host = (() => { try { return new URL(it.app.url).host; } catch { return it.app.url; } })();
    return (
      <>
        <h3><AppIcon app={it.app} size={32} /><span className="nm">{it.app.name}</span></h3>
        <div className="meta"><span>Adresse</span><span className="v">{host}</span><span>S'ouvre</span><span className="v">dans sa fenêtre Twake Desktop NG</span>
          {offline && <><span>Hors ligne</span><span className="v">{it.app.slug === 'drive' ? 'disponible (copie locale)' : 'a besoin du réseau'}</span></>}</div>
        <div className="acts">
          <Act icon={Openapp} label="Ouvrir" keys={['↵']} onClick={actions.primary} hl testid="act-open" />
          <Act icon={LinkOut} label="Ouvrir dans le navigateur" keys={['Ctrl', '↵']} onClick={actions.secondary} />
        </div>
      </>
    );
  }
  const cmd = it.cmd;
  if (cmd.ext) {
    const name = it.kind === 'create' ? it.docName : newDocumentName(q, cmd);
    const dir = it.kind === 'create' ? null : createDir;
    return (
      <>
        <h3><FileIcon name={`document.${cmd.ext}`} size={32} /><span className="nm">{it.kind === 'create' ? 'Nouveau document' : cmd.name}</span></h3>
        <div className="meta">
          {dir !== null && <><span>Dans</span><span className="v">{dir === '/' ? 'Twake Drive' : dir.split('/').filter(Boolean).join(' › ')}</span></>}
          <span>Nom</span><span className="v"><span className="fv">{(name || 'Sans titre').replace(new RegExp(`\\.${cmd.ext}$`), '')}.{cmd.ext}</span></span>
          <span>S'ouvre dans</span><span className="v">l'éditeur Twake</span>
        </div>
        <div className="card3 small muted">Astuce : tapez le nom à la suite, « &gt;nouveau document Compte rendu ».{dir !== null && <> <Kbd k="Tab" /> pour choisir le dossier.</>}</div>
        <div className="acts"><Act icon={FileNew} label="Créer et ouvrir" keys={['↵']} onClick={actions.primary} hl testid="act-open" />
          {dir !== null && <Act icon={Folder} label="Changer de dossier" keys={['Tab']} onClick={actions.enter} />}</div>
      </>
    );
  }
  return (
    <>
      <h3><span className="ic cmd big"><Icon icon={CMD_ICONS[cmd.id] ?? Openapp} size={18} /></span><span className="nm">{cmd.name}</span></h3>
      <div className="small muted">{cmd.sub}</div>
      <div className="acts"><Act icon={Openapp} label="Exécuter" keys={['↵']} onClick={actions.primary} hl testid="act-open" /></div>
    </>
  );
}

function Help({ shortcut, platform }: { shortcut: string | null; platform: string }) {
  return (
    <div className="help-card" data-testid="launcher-help">
      <b>Chercher plus vite</b>
      <div className="small muted">Sans préfixe, tout est cherché ensemble : dossiers, fichiers, applications, commandes. Un préfixe restreint :</div>
      <div className="help">
        <span className="kbd">/</span><span>un <b>dossier</b> : parcourir le Drive au clavier, <Kbd k="Tab" /> pour entrer, <Kbd k="⌫" /> pour remonter</span>
        <span className="kbd">&gt;</span><span>une <b>application</b> ou une <b>commande</b> : {platform !== 'darwin' && 'nouveau document, '}pause, préférences…</span>
        <span className="kbd dim">#</span><span className="muted">un tag — bientôt</span>
        <span className="kbd dim">@</span><span className="muted">une personne — bientôt</span>
        <span className="kbd dim">?</span><span className="muted">une question à l'assistant — bientôt</span>
      </div>
      <div className="small muted hint"><Icon icon={Magnifier} size={13} /> Marche aussi hors ligne : l'arborescence vient de la base locale.</div>
      <div className="small muted hint">{shortcut ? <>Raccourci <Keys keys={keyNames(shortcut, platform)} /> · </> : null}<Kbd k="Ctrl" /> <Kbd k="D" /> garder hors ligne · <Kbd k="Échap" /> fermer</div>
    </div>
  );
}
