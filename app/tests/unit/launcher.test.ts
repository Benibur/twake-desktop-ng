// Launcher logic (src/shared/launcher.ts): prefixes, folding, ranking, completion, commands, shortcut fallback.
import { describe, expect, it } from 'vitest';
import {
  acceleratorOf, browseQuery, commands, completion, defaultShortcut, emptyHistory, fold, frecency, gnomeBinding, highlight,
  newDocumentFile, newDocumentName, parseQuery, rank, recentEntries, recordUse, relevance, shortcutCandidates, shortcutKeys,
  shortcutMethods, stateView, unreachable,
} from '../../src/shared/launcher';

describe('parseQuery', () => {
  it('plain text searches everything', () => {
    expect(parseQuery('bud')).toMatchObject({ mode: 'all', text: 'bud' });
  });
  it('/ browses folders: typed folders become segments, the rest filters', () => {
    expect(parseQuery('/')).toMatchObject({ mode: 'browse', segments: [], dir: '/', text: '' });
    expect(parseQuery('/Projets/Lancement 2027/ma')).toMatchObject({ mode: 'browse', segments: ['Projets', 'Lancement 2027'], dir: '/Projets/Lancement 2027', text: 'ma' });
    expect(parseQuery('/Projets/')).toMatchObject({ dir: '/Projets', text: '' });
    expect(browseQuery(['Projets', 'Lancement 2027'], 'ma')).toBe('/Projets/Lancement 2027/ma');
  });
  it('> applications and commands', () => {
    expect(parseQuery('> pause')).toMatchObject({ mode: 'commands', text: 'pause' });
  });
  it('#, @ and ? are reserved for later (tags, people, assistant)', () => {
    expect(parseQuery('#urgent')).toMatchObject({ mode: 'soon', prefix: '#', text: 'urgent' });
    expect(parseQuery('@paul').prefix).toBe('@');
    expect(parseQuery('?quoi').prefix).toBe('?');
  });
});

describe('fold and relevance', () => {
  it('folds like the service (accents, case, NFD, ligatures)', () => {
    expect(fold('Été')).toBe('ete');
    expect(fold('Été')).toBe('ete');
    expect(fold('Œuvre STRASSE ß')).toBe('oeuvre strasse ss');
    expect(fold('L’été')).toBe("l'ete");
  });
  it('ranks exact > prefix > word start > substring > words', () => {
    expect(relevance('Budget 2027.xlsx', 'budget 2027')).toBe(1000);
    const prefix = relevance('Budget 2027.xlsx', 'bud')!, word = relevance('Revue budgétaire.pptx', 'bud')!, sub = relevance('Rebudget.txt', 'bud')!;
    expect(prefix).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(sub);
    expect(relevance('Budget 2027.xlsx', '2027 budget')).toBeGreaterThanOrEqual(400);
    expect(relevance('Plan.docx', 'xyz')).toBeNull();
  });
  it('commands also match their keywords, a bit lower', () => {
    expect(relevance('Mettre la synchronisation en pause', 'suspendre', ['suspendre'])).toBe(850);
    expect(relevance('Ouvrir les préférences', 'reglages', ['reglages'])).toBeGreaterThan(800);
  });
});

describe('highlight and completion', () => {
  it('highlights the phrase in the original name, accents included', () => {
    expect(highlight('Budget 2027.xlsx', 'bud')).toEqual([[0, 3]]);
    expect(highlight('Revue budgétaire', 'BUDGETAIRE')).toEqual([[6, 16]]);
    // NFD: the combining accent of the last letter belongs to the match.
    expect(highlight('Été 2026', 'ete')).toEqual([[0, 5]]);
    // Words apart.
    expect(highlight('Plan de lancement', 'lanc plan')).toEqual([[0, 4], [8, 12]]);
  });
  it('grey completion: the rest of the best name', () => {
    expect(completion('bud', 'Budget 2027.xlsx')).toBe('get 2027.xlsx');
    expect(completion('ete', 'Été 2026')).toBe(' 2026');
    expect(completion('get', 'Budget')).toBe('');
    expect(completion('budget', 'Budget')).toBe('');
  });
});

describe('usage history and ranking', () => {
  const now = Date.UTC(2026, 11, 22);
  it('frequency and recency raise an item; the same query brings back what was chosen', () => {
    let h = emptyHistory();
    h = recordUse(h, 'file:b', { label: 'Budget prévisionnel.pdf', kind: 'file', path: '/Contrats/Budget prévisionnel.pdf' }, 'bud', now - 1000);
    expect(frecency(h, 'file:b', '', now)).toBeGreaterThan(0);
    expect(frecency(h, 'file:b', 'bud', now)).toBeGreaterThan(200);
    expect(frecency(h, 'file:b', 'budg', now)).toBeGreaterThan(100); // extends "bud"
    expect(frecency(h, 'file:x', '', now)).toBe(0);
    // An old use counts less than a recent one.
    const old = recordUse(emptyHistory(), 'file:b', { label: 'x', kind: 'file' }, '', now - 30 * 86400_000);
    expect(frecency(old, 'file:b', '', now)).toBeLessThan(frecency(h, 'file:b', '', now));
  });
  it('rank: relevance first, usage can overtake a slightly better name', () => {
    let h = emptyHistory();
    for (let i = 0; i < 5; i++) h = recordUse(h, 'file:prev', { label: 'Budget prévisionnel signé.pdf', kind: 'file' }, 'bud', now);
    const items = [
      { key: 'file:2027', kind: 'file' as const, name: 'Budget 2027.xlsx', relevance: relevance('Budget 2027.xlsx', 'bud')! },
      { key: 'file:prev', kind: 'file' as const, name: 'Budget prévisionnel signé.pdf', relevance: relevance('Budget prévisionnel signé.pdf', 'bud')! },
      { key: 'file:rev', kind: 'file' as const, name: 'Revue budgétaire T3.pptx', relevance: relevance('Revue budgétaire T3.pptx', 'bud')! },
    ];
    expect(rank(items, emptyHistory(), 'bud', now).map(i => i.key)).toEqual(['file:2027', 'file:prev', 'file:rev']);
    expect(rank(items, h, 'bud', now)[0].key).toBe('file:prev');
    expect(recentEntries(h, 3, now)[0][0]).toBe('file:prev');
  });
  it('history stays bounded', () => {
    let h = emptyHistory();
    for (let i = 0; i < 400; i++) h = recordUse(h, `file:${i}`, { label: `${i}`, kind: 'file' }, `q${i}`, now + i);
    expect(Object.keys(h.items).length).toBe(300);
    expect(Object.keys(h.queries).length).toBe(300);
    expect(h.items['file:399']).toBeDefined();
  });
});

describe('commands', () => {
  const ctx = { paused: false, conflicts: 0, fileManager: 'Fichiers', connected: true };
  it('pause or resume depending on the state, conflicts only when there are some', () => {
    expect(commands(ctx).map(c => c.id)).toContain('pause');
    expect(commands({ ...ctx, paused: true }).map(c => c.id)).toContain('resume');
    expect(commands(ctx).map(c => c.id)).not.toContain('conflicts');
    expect(commands({ ...ctx, conflicts: 2 }).find(c => c.id === 'conflicts')?.name).toBe('Résoudre les 2 conflits');
  });
  it('new document: name typed after the command words, unique file name', () => {
    const doc = commands(ctx).find(c => c.id === 'new-docx')!;
    expect(newDocumentName('nouveau document Compte rendu comité', doc)).toBe('Compte rendu comité');
    expect(newDocumentName('Nouveau document texte Réunion', doc)).toBe('Réunion');
    expect(newDocumentName('nouv', doc)).toBe('');
    const taken = new Set(['Sans titre.docx', 'Sans titre (2).docx']);
    expect(newDocumentFile('', 'docx', n => taken.has(n))).toBe('Sans titre (3).docx');
    expect(newDocumentFile('a/b.docx', 'docx', () => false)).toBe('a-b.docx');
  });
  it('without the office editor (macOS, first version): no new document, everything else', () => {
    const ids = commands({ ...ctx, office: false }).map(c => c.id);
    expect(ids).toEqual(commands(ctx).map(c => c.id).filter(id => !id.startsWith('new-')));
    expect(ids).toContain('drive-folder');
  });
});

describe('local state', () => {
  it('words for each state; unreachable offline when the content is not here', () => {
    expect(stateView('cached', 'file', false).label).toBe('Sur cet ordinateur');
    expect(stateView('online', 'file', false).label).toBe('En ligne seulement');
    expect(stateView('pinned', 'file', true).label).toBe('Toujours disponible hors ligne');
    expect(stateView('conflict', 'file', false).tone).toBe('conflict');
    expect(unreachable({ type: 'file', available: false, state: 'online' }, true)).toBe('réseau nécessaire');
    expect(unreachable({ type: 'file', available: false, state: 'online' }, false)).toBeNull();
    expect(unreachable({ type: 'file', available: true, state: 'cached' }, true)).toBeNull();
    expect(unreachable({ type: 'directory', available: false, state: 'online' }, true)).toBeNull();
  });
});

describe('global shortcut', () => {
  it('defaults per OS (Windows: Alt+Space is taken)', () => {
    expect(defaultShortcut('win32')).toBe('Control+Alt+Space');
    expect(defaultShortcut('darwin')).toBe('Alt+Space');
    expect(defaultShortcut('linux')).toBe('Super+Space');
    expect(shortcutCandidates('linux')).toEqual(['Super+Space', 'Control+Alt+Space']);
    expect(shortcutCandidates('linux', 'Control+Shift+K')).toEqual(['Control+Shift+K']);
  });
  it('GNOME: Ctrl+Alt+Space by default (Super+Space switches the input source, P42)', () => {
    expect(defaultShortcut('linux', 'ubuntu:GNOME')).toBe('Control+Alt+Space');
    expect(defaultShortcut('linux', 'GNOME')).toBe('Control+Alt+Space');
    expect(defaultShortcut('linux', 'KDE')).toBe('Super+Space');
    expect(shortcutCandidates('linux', undefined, 'ubuntu:GNOME')).toEqual(['Control+Alt+Space', 'Super+Space']);
    expect(shortcutCandidates('linux', 'Control+Shift+K', 'GNOME')).toEqual(['Control+Shift+K']);
    expect(shortcutCandidates('win32', undefined, 'GNOME')).toEqual(['Control+Alt+Space']);
  });
  it('fallback: X11 grabs, Wayland portal then GNOME custom shortcut', () => {
    expect(shortcutMethods({ platform: 'linux', sessionType: 'x11' }, false)).toEqual(['global']);
    expect(shortcutMethods({ platform: 'win32' }, false)).toEqual(['global']);
    expect(shortcutMethods({ platform: 'linux', sessionType: 'wayland', desktop: 'ubuntu:GNOME' }, true)).toEqual(['portal', 'gnome']);
    expect(shortcutMethods({ platform: 'linux', sessionType: 'wayland', desktop: 'ubuntu:GNOME' }, false)).toEqual(['gnome']);
    expect(shortcutMethods({ platform: 'linux', waylandDisplay: true, desktop: 'KDE' }, true)).toEqual(['portal']);
    expect(shortcutMethods({ platform: 'linux', sessionType: 'wayland', desktop: 'sway' }, false)).toEqual(['none']);
  });
  it('GNOME binding, displayed keys, accelerator from a key press', () => {
    expect(gnomeBinding('Control+Alt+Space')).toBe('<Control><Alt>space');
    expect(gnomeBinding('Super+Space')).toBe('<Super>space');
    expect(gnomeBinding('Super+K')).toBe('<Super>k');
    expect(gnomeBinding('Super+Plus')).toBeNull();
    expect(shortcutKeys('Control+Alt+Space', 'win32')).toEqual(['Ctrl', 'Alt', 'Espace']);
    expect(shortcutKeys('Alt+Space', 'darwin')).toEqual(['⌥', 'Espace']);
    const ev = { key: ' ', code: 'Space', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false };
    expect(acceleratorOf(ev)).toBe('Control+Alt+Space');
    expect(acceleratorOf({ ...ev, ctrlKey: false, altKey: false })).toBeNull();
    expect(acceleratorOf({ ...ev, key: 'Control', code: 'ControlLeft' })).toBeNull();
  });
});
