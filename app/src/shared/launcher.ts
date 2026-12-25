// Launcher (global shortcut, maquette/lanceur.html, docs/ux/accueil-et-assistant-ia.md § 3): pure logic shared by
// the main process and the launcher window, unit-tested (tests/unit/launcher.test.ts). Query parsing (prefixes),
// folding and matching of local items (applications, commands), ranking (relevance + usage history), grey
// completion, highlight ranges, commands, shortcut plan per OS.

// ---------------------------------------------------------------- folding and matching
const LIGATURES: Record<string, string> = { œ: 'oe', æ: 'ae', ß: 'ss', ẞ: 'ss', ø: 'o', ł: 'l', đ: 'd', '’': "'", '‘': "'", 'ʼ': "'", ' ': ' ', ' ': ' ' };

/** Same folding as the service (core/crates/twake-core/src/search.rs): accents removed (NFD), lowercase, a few
 *  ligatures. One input character may give 0 to 2 output characters (see `foldMap`). */
export function fold(s: string): string {
  let out = '';
  for (const ch of s) out += foldChar(ch);
  return out;
}

function foldChar(ch: string): string {
  const lower = ch.toLowerCase();
  const lig = LIGATURES[lower];
  if (lig) return lig;
  return lower.normalize('NFD').replace(/\p{M}/gu, '').replace(/[‐-―]/g, '-');
}

/** Folded string and, for each folded UTF-16 index, the index of the original character it comes from. */
function foldMap(s: string): { folded: string; from: number[] } {
  let folded = '';
  const from: number[] = [];
  let i = 0;
  for (const ch of s) {
    const f = foldChar(ch);
    folded += f;
    for (let k = 0; k < f.length; k++) from.push(i);
    i += ch.length;
  }
  from.push(i);
  return { folded, from };
}

const isWordStart = (s: string, p: number) => p === 0 || !/[\p{L}\p{N}]/u.test(s[p - 1]);

/** Relevance of `name` for `query` (0 to 1000, null: no match), same scale as `search.names`: exact name (or name
 *  without extension) 1000, prefix 900, word start 750, substring 600, every word somewhere 400+; minus up to 40 for
 *  longer names. `extra`: other words that also match (keywords of a command). */
export function relevance(name: string, query: string, extra: string[] = []): number | null {
  const q = fold(query).trim().split(/\s+/).filter(Boolean).join(' ');
  if (!q) return 500;
  const n = fold(name);
  const stem = n.includes('.') && n.lastIndexOf('.') > 0 ? n.slice(0, n.lastIndexOf('.')) : n;
  if (n === q || stem === q) return 1000;
  const scoreIn = (hay: string): number | null => {
    const p = hay.indexOf(q);
    let base: number | null = null;
    if (p === 0) base = 900;
    else if (p > 0) {
      let wordStart = false;
      for (let i = p; i >= 0; i = hay.indexOf(q, i + 1)) if (isWordStart(hay, i)) { wordStart = true; break; }
      base = wordStart ? 750 : 600;
    } else {
      const tokens = q.split(' ');
      if (tokens.length > 1 && tokens.every(t => hay.includes(t))) {
        const pts = tokens.reduce((s, t) => s + (hay.startsWith(t) ? 3 : hay.split(/[^\p{L}\p{N}]+/u).some(w => w.startsWith(t)) ? 2 : 1), 0);
        base = 400 + Math.floor((pts * 20) / tokens.length);
      }
    }
    return base === null ? null : base - Math.min(40, Math.max(0, [...hay].length - [...q].length));
  };
  const best = scoreIn(n);
  if (best !== null) return best;
  // Keywords (commands: "pause", "suspendre"…): a bit below the same match on the name.
  const kw = extra.map(k => scoreIn(fold(k))).filter((x): x is number => x !== null);
  return kw.length ? Math.max(...kw) - 50 : null;
}

/** Ranges [start, end) of `name` to highlight for `query` (the whole phrase, else each word), in UTF-16 indexes. */
export function highlight(name: string, query: string): [number, number][] {
  const q = fold(query).trim().split(/\s+/).filter(Boolean).join(' ');
  if (!q) return [];
  const { folded, from } = foldMap(name);
  const find = (needle: string): [number, number] | null => {
    let p = -1;
    for (let i = folded.indexOf(needle); i >= 0; i = folded.indexOf(needle, i + 1)) { if (isWordStart(folded, i)) { p = i; break; } if (p < 0) p = i; }
    if (p < 0) return null;
    // End: where the source of the next folded character starts (combining marks of the last letter included).
    const last = from[p + needle.length - 1], next = from[p + needle.length];
    const end = next > last ? next : last + ((name.codePointAt(last) ?? 0) > 0xffff ? 2 : 1);
    return [from[p], end];
  };
  const whole = find(q);
  if (whole) return [whole];
  const out = q.split(' ').map(find).filter((r): r is [number, number] => !!r).sort((a, b) => a[0] - b[0]);
  // Merge overlaps.
  const merged: [number, number][] = [];
  for (const r of out) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]); }
  return merged;
}

/** Grey completion: the rest of `name` when it starts with what was typed (folded), else ''. */
export function completion(typed: string, name: string): string {
  if (!typed) return '';
  const t = fold(typed);
  const { folded, from } = foldMap(name);
  if (!folded.startsWith(t) || folded.length === t.length) return '';
  return name.slice(from[t.length]);
}

// ---------------------------------------------------------------- query parsing (prefixes)
export type Mode = 'all' | 'browse' | 'commands' | 'soon';

export interface ParsedQuery {
  mode: Mode;
  /** Text to match (after the prefix, and after the folders typed in browse mode). */
  text: string;
  /** Browse mode: folders typed so far ("/Projets/Lancement 2027/" → ['Projets', 'Lancement 2027']). */
  segments: string[];
  /** Browse mode: path of the folder being listed ('/' at the root). */
  dir: string;
  /** Prefix of a later feature (#, @, ?): shown as "bientôt". */
  prefix?: '#' | '@' | '?';
}

/** `/` browse folders, `>` applications and commands, `#` `@` `?` later (tags, people, assistant), else everything. */
export function parseQuery(raw: string): ParsedQuery {
  if (raw.startsWith('/')) {
    const parts = raw.slice(1).split('/');
    const text = parts.pop() ?? '';
    const segments = parts.filter(Boolean);
    return { mode: 'browse', text, segments, dir: '/' + segments.join('/') };
  }
  if (raw.startsWith('>')) return { mode: 'commands', text: raw.slice(1).trimStart(), segments: [], dir: '/' };
  const p = raw.charAt(0);
  if (p === '#' || p === '@' || p === '?') return { mode: 'soon', text: raw.slice(1), segments: [], dir: '/', prefix: p };
  return { mode: 'all', text: raw, segments: [], dir: '/' };
}

/** Raw query of a browse position. */
export const browseQuery = (segments: string[], text = '') => '/' + segments.map(s => `${s}/`).join('') + text;

// ---------------------------------------------------------------- usage history (frequency + recency)
export interface UsageEntry {
  /** Times opened from the launcher. */
  n: number;
  /** Last use, Unix ms. */
  last: number;
  /** What is needed to show the entry again offline, without asking the service. */
  label: string;
  kind: ItemKind;
  path?: string;
  slug?: string;
  /** Several accounts (ADR 034): the account of a file or folder. */
  account?: string;
}
export interface UsageHistory {
  items: Record<string, UsageEntry>;
  /** Folded query → key of what was chosen for it (the same letters bring it back first). */
  queries: Record<string, string>;
}
export const emptyHistory = (): UsageHistory => ({ items: {}, queries: {} });

const HALF_LIFE_MS = 7 * 86400_000;
const MAX_ITEMS = 300, MAX_QUERIES = 300;

/** Usage boost of an entry, 0 to about 250: frequency (log) decayed by recency (half-life 7 days), plus 200 when
 *  this exact query (or a shorter one it extends) chose it last time. */
export function frecency(h: UsageHistory, key: string, query: string, now = Date.now()): number {
  const e = h.items[key];
  let s = 0;
  if (e) s += Math.min(120, 40 * Math.log2(1 + e.n) * Math.pow(0.5, Math.max(0, now - e.last) / HALF_LIFE_MS));
  const q = fold(query).trim();
  if (q) {
    for (let k = q.length; k >= 1; k--) {
      if (h.queries[q.slice(0, k)] === key) { s += k === q.length ? 200 : 120; break; }
    }
  }
  return s;
}

/** Records a use (returns a new history, bounded). */
export function recordUse(h: UsageHistory, key: string, info: Omit<UsageEntry, 'n' | 'last'>, query: string, now = Date.now()): UsageHistory {
  const items = { ...h.items, [key]: { ...info, n: (h.items[key]?.n ?? 0) + 1, last: now } };
  const queries = { ...h.queries };
  const q = fold(query).trim();
  if (q) { delete queries[q]; queries[q] = key; }
  const trim = <T>(o: Record<string, T>, max: number, by?: (v: T) => number) => {
    const keys = Object.keys(o);
    if (keys.length <= max) return o;
    const order = by ? keys.sort((a, b) => by(o[b]) - by(o[a])) : keys.slice(keys.length - max);
    return Object.fromEntries(order.slice(0, max).map(k => [k, o[k]]));
  };
  return { items: trim(items, MAX_ITEMS, v => (v as UsageEntry).last), queries: trim(queries, MAX_QUERIES) };
}

/** Most used entries first (opening state: "Récents"). */
export function recentEntries(h: UsageHistory, limit: number, now = Date.now()): [string, UsageEntry][] {
  return Object.entries(h.items).sort((a, b) => frecency(h, b[0], '', now) - frecency(h, a[0], '', now)).slice(0, limit);
}

// ---------------------------------------------------------------- ranking
export type ItemKind = 'file' | 'folder' | 'app' | 'command';

export interface Rankable { key: string; kind: ItemKind; name: string; relevance: number }

/** Order of the kinds when everything else is equal (and of the groups). */
export const KIND_ORDER: Record<ItemKind, number> = { app: 0, folder: 1, file: 2, command: 3 };

/** Final score: relevance (0-1000) + usage (0-~320) + a small bonus for applications (few, often opened by name). */
export function score(it: Rankable, h: UsageHistory, query: string, now = Date.now()): number {
  return it.relevance + frecency(h, it.key, query, now) + (it.kind === 'app' ? 30 : 0);
}

export function rank<T extends Rankable>(items: T[], h: UsageHistory, query: string, now = Date.now()): (T & { score: number })[] {
  return items
    .map(it => ({ ...it, score: score(it, h, query, now) }))
    .sort((a, b) => b.score - a.score || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.length - b.name.length || a.name.localeCompare(b.name, 'fr'));
}

// ---------------------------------------------------------------- commands
export type CommandId = 'pause' | 'resume' | 'prefs' | 'launcher-prefs' | 'drive-folder' | 'activity' | 'main' | 'conflicts'
  | 'twake-web' | 'new-docx' | 'new-xlsx' | 'new-pptx';

export interface Command { id: CommandId; name: string; sub: string; keywords: string[]; ext?: 'docx' | 'xlsx' | 'pptx' }

/** `office`: false without the office editor (macOS, first version). */
export interface CommandContext { paused: boolean; conflicts: number; fileManager: string; connected: boolean; office?: boolean }

/** Commands of Twake Desktop NG offered by the launcher (`>` or mixed with the other results). */
export function commands(c: CommandContext): Command[] {
  const list: Command[] = [
    c.paused
      ? { id: 'resume', name: 'Reprendre la synchronisation', sub: 'Twake Desktop NG', keywords: ['reprendre', 'continuer', 'synchro', 'resume'] }
      : { id: 'pause', name: 'Mettre la synchronisation en pause', sub: 'Twake Desktop NG · jusqu\'à reprise', keywords: ['pause', 'suspendre', 'arreter', 'synchro'] },
    ...(c.office === false ? [] : [
      { id: 'new-docx', name: 'Nouveau document texte', sub: 'Éditeur Twake · dans le dossier choisi', keywords: ['nouveau document', 'texte', 'word', 'docx', 'creer'], ext: 'docx' },
      { id: 'new-xlsx', name: 'Nouvelle feuille de calcul', sub: 'Éditeur Twake · dans le dossier choisi', keywords: ['nouveau tableur', 'tableau', 'excel', 'xlsx', 'creer'], ext: 'xlsx' },
      { id: 'new-pptx', name: 'Nouvelle présentation', sub: 'Éditeur Twake · dans le dossier choisi', keywords: ['nouveau diaporama', 'powerpoint', 'pptx', 'creer'], ext: 'pptx' },
    ] satisfies Command[]),
    { id: 'drive-folder', name: 'Ouvrir le dossier Twake Drive', sub: `dans ${c.fileManager}`, keywords: ['dossier', 'drive', 'fichiers', 'explorateur', 'finder'] },
    { id: 'activity', name: 'Afficher l\'activité', sub: 'Derniers envois et changements', keywords: ['activite', 'historique', 'journal'] },
    { id: 'prefs', name: 'Ouvrir les préférences', sub: 'Hors ligne, cache, réseau, compte', keywords: ['preferences', 'reglages', 'parametres', 'options'] },
    { id: 'launcher-prefs', name: 'Régler le raccourci du lanceur', sub: 'Préférences › Lanceur', keywords: ['raccourci', 'clavier', 'lanceur', 'shortcut'] },
    { id: 'main', name: 'Synchronisation et activité', sub: 'Twake Desktop NG · état, activité, préférences', keywords: ['twake desktop', 'synchronisation', 'activite', 'fenetre', 'etat'] },
    { id: 'twake-web', name: 'Ouvrir Twake dans le navigateur', sub: 'Votre espace Twake', keywords: ['navigateur', 'web', 'twake'] },
  ];
  if (c.conflicts > 0) list.push({ id: 'conflicts', name: `Résoudre ${c.conflicts > 1 ? `les ${c.conflicts} conflits` : 'le conflit'}`, sub: 'Vos deux versions sont conservées', keywords: ['conflit', 'resoudre'] });
  return list;
}

/** `>nouveau document Compte rendu`: the name typed after a "new document" command's words, '' when none. */
export function newDocumentName(text: string, cmd: Command): string {
  const t = text.trim();
  const words = [cmd.name, ...cmd.keywords.filter(k => k.includes(' '))].map(fold);
  const ft = fold(t);
  for (const w of words.sort((a, b) => b.length - a.length)) {
    if (ft.startsWith(w + ' ')) return t.slice(t.length - (ft.length - w.length - 1)).trim();
  }
  return '';
}

/** File name of a new document: typed name (or "Sans titre") with the extension, made unique with " (2)", " (3)"… */
export function newDocumentFile(name: string, ext: string, taken: (n: string) => boolean): string {
  const base = (name.trim() || 'Sans titre').replace(/[/\\\0]/g, '-').replace(new RegExp(`\\.${ext}$`, 'i'), '');
  for (let i = 1; i < 1000; i++) {
    const n = `${base}${i > 1 ? ` (${i})` : ''}.${ext}`;
    if (!taken(n)) return n;
  }
  return `${base} ${Date.now()}.${ext}`;
}

// ---------------------------------------------------------------- local state of a file
export interface StateView { label: string; tone: 'ok' | 'online' | 'pending' | 'conflict' | 'muted' }

/** Words for `state` (values of item.info / user.twake.state). */
export function stateView(state: string, type: 'file' | 'directory', pinned: boolean): StateView {
  if (state === 'conflict') return { label: 'En conflit', tone: 'conflict' };
  if (state === 'pending') return { label: 'En attente d\'envoi', tone: 'pending' };
  if (state === 'syncing') return { label: 'Synchronisation…', tone: 'pending' };
  if (pinned || state === 'pinned') return { label: 'Toujours disponible hors ligne', tone: 'ok' };
  if (type === 'directory') return { label: 'En ligne seulement', tone: 'online' };
  if (state === 'cached') return { label: 'Sur cet ordinateur', tone: 'ok' };
  return { label: 'En ligne seulement', tone: 'online' };
}

/** Why an item cannot be opened now (offline and its content is not on this computer), null when it can. */
export function unreachable(it: { type: 'file' | 'directory'; available: boolean; state: string }, offline: boolean): string | null {
  if (!offline || it.type !== 'file' || it.available || it.state === 'pending' || it.state === 'conflict') return null;
  return 'réseau nécessaire';
}

// ---------------------------------------------------------------- global shortcut
export type ShortcutMethod = 'global' | 'portal' | 'gnome' | 'none';

export interface SessionInfo { platform: NodeJS.Platform | string; sessionType?: string; waylandDisplay?: boolean; desktop?: string }

/** GNOME (and Ubuntu's GNOME session): Super+Space switches the input source there (P42). */
export const isGnome = (desktop?: string) => /gnome|unity|ubuntu/i.test(desktop ?? '');

/** Default accelerator (Electron syntax). Windows: Alt+Space is the window menu (and PowerToys Run), hence
 *  Ctrl+Alt+Space; macOS: ⌥ Space (⌘ Space stays Spotlight's); Linux: Super+Space, except under GNOME where Super+Space
 *  switches the input source: Ctrl+Alt+Space (P42). `desktop`: XDG_CURRENT_DESKTOP. */
export function defaultShortcut(platform: string, desktop?: string): string {
  if (platform === 'win32') return 'Control+Alt+Space';
  if (platform === 'darwin') return 'Alt+Space';
  return isGnome(desktop) ? 'Control+Alt+Space' : 'Super+Space';
}

/** Accelerators tried in order when none is configured (the first that registers wins). */
export function shortcutCandidates(platform: string, configured?: string, desktop?: string): string[] {
  if (configured) return [configured];
  if (platform === 'linux') return isGnome(desktop) ? ['Control+Alt+Space', 'Super+Space'] : ['Super+Space', 'Control+Alt+Space'];
  if (platform === 'darwin') return ['Alt+Space', 'Control+Alt+Space'];
  return ['Control+Alt+Space'];
}

export const isWayland = (s: SessionInfo) => s.platform === 'linux' && (s.sessionType === 'wayland' || !!s.waylandDisplay);

/** How the global shortcut can work in this session. X11, Windows, macOS: Electron's globalShortcut. Wayland: an
 *  application cannot grab keys itself (and under XWayland a grab only fires while an X11 window has the focus):
 *  the GlobalShortcuts portal when the desktop has it, else a GNOME custom shortcut running `--launcher`. */
export function shortcutMethods(s: SessionInfo, portal: boolean): ShortcutMethod[] {
  if (!isWayland(s)) return ['global'];
  const out: ShortcutMethod[] = [];
  if (portal) out.push('portal');
  if (isGnome(s.desktop)) out.push('gnome');
  return out.length ? out : ['none'];
}

const KEY_NAMES: Record<string, string> = { Control: 'Ctrl', CommandOrControl: 'Ctrl', CmdOrCtrl: 'Ctrl', Alt: 'Alt', Option: 'Alt', Super: 'Super', Meta: 'Super', Shift: 'Maj', Space: 'Espace', Command: '⌘', Cmd: '⌘' };

/** "Control+Alt+Space" → ["Ctrl", "Alt", "Espace"] (keys shown in the UI; macOS symbols for Alt/Shift). */
export function shortcutKeys(accel: string, platform = 'linux'): string[] {
  return accel.split('+').filter(Boolean).map(k => {
    if (platform === 'darwin') { if (k === 'Alt' || k === 'Option') return '⌥'; if (k === 'Shift') return '⇧'; if (k === 'Control') return '⌃'; if (k === 'Super' || k === 'Meta') return '⌘'; }
    if (platform === 'win32' && (k === 'Super' || k === 'Meta')) return 'Win';
    return KEY_NAMES[k] ?? (k.length === 1 ? k.toUpperCase() : k);
  });
}

/** Electron accelerator → GNOME binding ("Control+Alt+Space" → "<Control><Alt>space"), null when not expressible. */
export function gnomeBinding(accel: string): string | null {
  const parts = accel.split('+').filter(Boolean);
  const key = parts.pop();
  if (!key) return null;
  const mods: Record<string, string> = { Control: '<Control>', CommandOrControl: '<Control>', CmdOrCtrl: '<Control>', Alt: '<Alt>', Super: '<Super>', Meta: '<Super>', Shift: '<Shift>' };
  let out = '';
  for (const m of parts) { if (!mods[m]) return null; out += mods[m]; }
  const k = key === 'Space' ? 'space' : /^[A-Z0-9]$/i.test(key) ? key.toLowerCase() : /^F\d{1,2}$/.test(key) ? key : null;
  return k ? out + k : null;
}

/** Keyboard event → Electron accelerator (Preferences: "press the new shortcut"), null for a lone modifier. */
export function acceleratorOf(e: { key: string; code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta', 'OS', 'AltGraph'].includes(e.key)) return null;
  let key: string | null = null;
  if (e.code === 'Space') key = 'Space';
  else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^F\d{1,2}$/.test(e.code)) key = e.code;
  if (!key) return null;
  const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean) as string[];
  if (!mods.length || (mods.length === 1 && mods[0] === 'Shift')) return null; // a global shortcut needs a real modifier
  return [...mods, key].join('+');
}
