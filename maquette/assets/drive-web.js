/* Twake Drive web — interactive mockup (page 10). Vanilla JS, no build, fake data from dw-data.js.
 * Structure: state (persisted) → commands (keymap, palette, menus) → renderers (sidebar, layout, views, panels). */
(function () {
  'use strict';
  const DD = window.DWDATA;
  const KEY = 'dw-state-v3', KEYD = 'dw-data-v3';
  const ME = 'Ben';
  const now = () => Date.now();

  // ------------------------------------------------------------------ helpers
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ico = (n, cls = '') => `<svg class="ico ${cls}" aria-hidden="true"><use href="#${n.startsWith('dw-') ? n : 'i-' + n}"/></svg>`;
  const fold = s => Array.from(String(s)).map(c => c.normalize('NFD')[0]).join('').toLowerCase();
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const plural = (n, s, p) => `${n} ${n > 1 ? (p || s + 's') : s}`;
  const fmtSize = b => b < 1024 ? b + ' o' : b < 1048576 ? (b / 1024).toFixed(0) + ' Ko' : b < 1073741824 ? (b / 1048576).toFixed(1).replace('.', ',') + ' Mo' : (b / 1073741824).toFixed(1).replace('.', ',') + ' Go';
  const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  function fmtDate(t, withTime = false) {
    const d = new Date(t), diff = now() - t;
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (diff < 60e3 && diff > -60e3) return "à l'instant";
    if (diff > 0 && diff < 3600e3) return `il y a ${Math.round(diff / 60e3)} min`;
    const today = new Date(now()); today.setHours(0, 0, 0, 0);
    if (t >= today.getTime()) return `aujourd'hui ${hm}`;
    if (t >= today.getTime() - 864e5) return `hier ${hm}`;
    return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() !== today.getFullYear() ? ' ' + d.getFullYear() : ''}${withTime ? ' ' + hm : ''}`;
  }
  function dayLabel(t) {
    const today = new Date(now()); today.setHours(0, 0, 0, 0);
    if (t >= today.getTime()) return "Aujourd'hui";
    if (t >= today.getTime() - 864e5) return 'Hier';
    const d = new Date(t); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  }

  // ------------------------------------------------------------------ data
  let N = load(KEYD) || JSON.parse(JSON.stringify(DD.nodes));
  const typeOf = DD.typeOf;
  const isFolder = n => n && n.kind === 'folder';
  const all = () => Object.values(N);
  const kids = id => all().filter(n => n.parent === id && !n.trashed);
  function alive(n) { for (let p = n; p; p = N[p.parent]) if (p.trashed) return false; return true; }
  function ancestorTrashed(n) { for (let p = N[n.parent]; p; p = N[p.parent]) if (p.trashed) return true; return false; }
  function rootOf(n) { let p = n; while (p && p.parent) p = N[p.parent]; return p; }
  function ancestors(id) { const out = []; for (let p = N[id]; p; p = N[p.parent]) out.unshift(p); return out; }
  const pathStr = id => ancestors(id).map(n => n.name).join('/');
  function descendants(id) { const out = []; const rec = pid => kids(pid).forEach(k => { out.push(k); if (isFolder(k)) rec(k.id); }); rec(id); return out; }
  const isAncestor = (a, b) => ancestors(b).some(n => n.id === a);
  const allFolders = () => all().filter(n => isFolder(n) && alive(n) && n.id !== 'shared');
  function uniqueName(parent, name, exceptId) {
    const taken = new Set(kids(parent).filter(k => k.id !== exceptId).map(k => k.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    const m = name.match(/^(.*?)(\.[^.]+)?$/); let i = 2;
    while (taken.has(`${m[1]} (${i})${m[2] || ''}`.toLowerCase())) i++;
    return `${m[1]} (${i})${m[2] || ''}`;
  }
  let seqN = 1000;
  function newNode(parent, name, kind, extra = {}) {
    const id = 'x' + (++seqN) + Math.random().toString(36).slice(2, 6);
    const ext = kind === 'folder' ? '' : name.split('.').pop().toLowerCase();
    N[id] = { id, name: uniqueName(parent, name), kind, ext, parent, size: kind === 'folder' ? 0 : 12000, mtime: now(), owner: ME, modBy: ME,
      shared: null, fav: false, trashed: null, editing: null, ai: false, versions: kind === 'folder' ? [] : [{ id: 'v0', at: now(), by: ME, label: null, src: 0, size: 12000 }], ...extra };
    return N[id];
  }
  function logAct(n, text) { (n.log = n.log || []).unshift({ at: now(), by: ME, text }); }
  const VLOC = { 'v:recent': ['Récents', 'dw-clock'], 'v:fav': ['Favoris', 'dw-star'], 'v:sharedout': ['Partagés par moi', 'share'], 'v:trash': ['Corbeille', 'trash'] };
  const isVirtual = loc => loc.startsWith('v:');
  const locName = loc => isVirtual(loc) ? VLOC[loc][0] : (N[loc] ? N[loc].name : '?');
  const canWrite = loc => !isVirtual(loc) && loc !== 'shared' && N[loc];

  // ------------------------------------------------------------------ state
  const SETTINGS_DEF = [
    // [id, cat, label, desc, adv, type, default, options]
    ['preset', 'Affichage', 'Disposition', 'Préréglage de la fenêtre : panneaux, barre d\'outils, barre latérale. Remplace la disposition actuelle.', false, 'select', 'simple', () => presetOptions()],
    ['defaultView', 'Affichage', 'Mode d\'affichage par défaut', 'Pour les nouveaux onglets.', false, 'select', 'list', [['list', 'Liste'], ['tree', 'Arborescence'], ['icons', 'Icônes'], ['thumbs', 'Vignettes'], ['columns', 'Colonnes']]],
    ['foldersFirst', 'Affichage', 'Dossiers en premier', 'Sinon, dossiers et fichiers sont mélangés selon le tri.', false, 'bool', true],
    ['zoomDefault', 'Affichage', 'Zoom par défaut', 'Taille des lignes, icônes et vignettes (Ctrl+0 y revient).', false, 'range', 1, [0.7, 1.8, 0.05]],
    ['toolbar', 'Affichage', 'Barre d\'outils des dossiers', 'Simple : fil d\'Ariane et filtre. Complète : boutons de navigation, modes d\'affichage et zoom visibles.', true, 'select', 'simple', [['simple', 'Simple'], ['full', 'Complète']]],
    ['hideSingleTab', 'Affichage', 'Masquer la barre d\'onglets s\'il n\'y a qu\'un onglet', '', true, 'bool', true],
    ['statusBar', 'Affichage', 'Barre d\'état', 'Nombre d\'éléments, sélection, filtre, raccourcis utiles.', true, 'bool', false],
    ['showExt', 'Affichage', 'Afficher les extensions', '', true, 'bool', true],
    ['naturalSort', 'Affichage', 'Tri naturel', '« fichier 2 » avant « fichier 10 ».', true, 'bool', true],
    ['colModified', 'Affichage', 'Colonne « Modifié »', '', true, 'bool', true],
    ['colModBy', 'Affichage', 'Colonne « Modifié par »', '', true, 'bool', false],
    ['colSize', 'Affichage', 'Colonne « Taille »', '', true, 'bool', true],
    ['colShare', 'Affichage', 'Colonne « Partage »', '', true, 'bool', true],
    ['typing', 'Navigation', 'Frappe au clavier dans un dossier', 'Filtrer le dossier, ou aller au premier élément qui commence par les lettres tapées.', false, 'select', 'filter', [['filter', 'Filtrer'], ['jump', 'Aller au premier élément']]],
    ['arrowsSelect', 'Navigation', 'Les flèches sélectionnent (comme sous Windows)', 'Sinon, les flèches déplacent seulement le focus ; Ctrl+Espace sélectionne.', true, 'bool', false],
    ['clickOpen', 'Navigation', 'Ouvrir avec', '', true, 'select', 'double', [['double', 'Un double clic'], ['single', 'Un simple clic']]],
    ['recursiveDefault', 'Navigation', 'Le filtre inclut les sous-dossiers par défaut', '', true, 'bool', false],
    ['caseSensitive', 'Navigation', 'Filtre sensible à la casse', 'Les accents sont toujours ignorés.', true, 'bool', false],
    ['openOffice', 'Ouverture', 'Documents, tableurs, présentations : Entrée ouvre', 'Maj+Entrée ouvre l\'autre mode. Espace ouvre toujours la visionneuse.', false, 'select', 'editor', [['editor', 'L\'éditeur'], ['viewer', 'La visionneuse']]],
    ['openText', 'Ouverture', 'Notes et textes : Entrée ouvre', '', false, 'select', 'viewer', [['editor', 'L\'éditeur'], ['viewer', 'La visionneuse']]],
    ['sideTree', 'Panneaux', 'Arborescence de Mon Drive dans la barre latérale', '', true, 'bool', false],
    ['detailsFollow', 'Panneaux', 'Détails et aperçu suivent l\'élément qui a le focus', 'Sinon, ils suivent la sélection.', true, 'bool', true],
    ['confirmDestroy', 'Corbeille et versions', 'Confirmer avant une suppression définitive', '', false, 'bool', true],
    ['groupAutoVersions', 'Corbeille et versions', 'Grouper les versions par jour', '', true, 'bool', true],
    ['aiEnabled', 'Assistant', 'Activer l\'assistant', '', false, 'bool', true],
    ['aiConfirm', 'Assistant', 'Demander confirmation avant chaque action de l\'assistant', 'Sinon, l\'action s\'applique tout de suite (toujours annulable).', true, 'bool', true],
    ['aiReadContent', 'Assistant', 'Autoriser l\'assistant à lire le contenu des fichiers', 'Nécessaire pour renommer d\'après le contenu ou résumer.', true, 'bool', true],
    ['aiPosition', 'Assistant', 'Position de l\'assistant à l\'ouverture', 'On peut ensuite le déplacer comme tout panneau.', true, 'select', 'right', [['right', 'À droite'], ['left', 'À gauche'], ['bottom', 'En bas'], ['tab', 'En onglet du panneau actif']]],
    ['a11y', 'Accessibilité', 'Mode accessible (RGAA)', 'Focus très visible, cases à cocher et libellés toujours affichés, cibles agrandies, animations réduites.', false, 'bool', false],
    ['contrast', 'Accessibilité', 'Contraste renforcé', '', true, 'bool', false],
    ['reduceMotion', 'Accessibilité', 'Réduire les animations', '', true, 'bool', false],
    ['alwaysCheckbox', 'Accessibilité', 'Cases à cocher toujours visibles', 'Sélection possible sans raccourci ni touche Ctrl.', true, 'bool', false],
    ['textLabels', 'Accessibilité', 'Libellés texte sur les boutons', '', true, 'bool', false],
    ['announceVisible', 'Accessibilité', 'Afficher les annonces du lecteur d\'écran (maquette)', 'Montre en clair ce qu\'un lecteur d\'écran lirait (aria-live).', true, 'bool', false],
    ['shortcuts', 'Raccourcis', 'Raccourcis clavier', 'Voir et modifier n\'importe quel raccourci (touche ?).', false, 'button', null],
  ];
  const defaults = () => Object.fromEntries(SETTINGS_DEF.filter(d => d[5] !== 'button').map(d => [d[0], d[6]]));

  let S = load(KEY);
  function initState() {
    const s = { seq: 0, settings: defaults(), keymap: {}, tabs: {}, layout: null, activeGroup: null, lastFilesTab: null,
      sidebar: true, sideExpanded: ['my', 'projets'], detailsTab: 'info', customPresets: [], recentCmds: [], ai: { msgs: [] }, clip: null };
    S = s; applyPreset('simple', true); return S;
  }
  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  let saveT = null;
  function flush() { clearTimeout(saveT); saveT = null; try { localStorage.setItem(KEY, JSON.stringify(S, (k, v) => k === '_rows' ? undefined : v)); localStorage.setItem(KEYD, JSON.stringify(N)); } catch (e) { /* quota */ } }
  function save() { clearTimeout(saveT); saveT = setTimeout(flush, 150); }
  window.addEventListener('pagehide', () => { if (saveT && !resetting) flush(); });
  let resetting = false;
  const set = id => S.settings[id];

  // ------------------------------------------------------------------ tabs & layout
  const uid = p => p + (++S.seq);
  function newFilesTab(loc, extra = {}) {
    const id = uid('t');
    S.tabs[id] = { id, kind: 'files', loc, view: set('defaultView'), sort: { key: 'name', dir: 1 }, filter: '', recursive: set('recursiveDefault'),
      expanded: [], focus: null, sel: [], anchor: null, hist: [], fut: [], zoom: {}, trashDrive: 'my', ...extra };
    return id;
  }
  function auxTab(kind) { const ex = Object.values(S.tabs).find(t => t.kind === kind); if (ex) return ex.id; const id = uid('t'); S.tabs[id] = { id, kind }; return id; }
  const group = (tabs, active) => ({ t: 'group', id: uid('g'), tabs, active: active || tabs[0] });
  const split = (dir, kids, sizes) => ({ t: 'split', id: uid('s'), dir, kids, sizes: sizes || kids.map(() => 1 / kids.length) });
  function walk(n, fn) { fn(n); if (n.t === 'split') n.kids.forEach(k => walk(k, fn)); }
  function groups() { const out = []; walk(S.layout, n => n.t === 'group' && out.push(n)); return out; }
  const findGroup = id => groups().find(g => g.id === id);
  const groupOfTab = tid => groups().find(g => g.tabs.includes(tid));
  function replaceNode(id, repl) {
    if (S.layout.id === id) { S.layout = repl; return; }
    let found = false;
    const rec = n => { if (found || n.t !== 'split') return; const i = n.kids.findIndex(k => k.id === id); if (i >= 0) { n.kids[i] = repl; found = true; return; } n.kids.forEach(rec); };
    rec(S.layout);
  }
  function norm(n) {
    if (n.t === 'group') { n.tabs = n.tabs.filter(t => S.tabs[t]); if (!n.tabs.includes(n.active)) n.active = n.tabs[0]; return n.tabs.length ? n : null; }
    const kids = [], sizes = [];
    n.kids.forEach((k, i) => {
      const r = norm(k); if (!r) return;
      if (r.t === 'split' && r.dir === n.dir) r.kids.forEach((kk, j) => { kids.push(kk); sizes.push(r.sizes[j] * n.sizes[i]); });
      else { kids.push(r); sizes.push(n.sizes[i]); }
    });
    if (!kids.length) return null; if (kids.length === 1) return kids[0];
    const tot = sizes.reduce((a, b) => a + b, 0); n.kids = kids; n.sizes = sizes.map(s => s / tot); return n;
  }
  function normalize() {
    // drop tabs not in layout
    const used = new Set(); if (S.layout) walk(S.layout, n => n.t === 'group' && n.tabs.forEach(t => used.add(t)));
    Object.keys(S.tabs).forEach(t => { if (!used.has(t)) delete S.tabs[t]; });
    S.layout = S.layout && norm(S.layout);
    if (!S.layout || !Object.values(S.tabs).some(t => t.kind === 'files')) {
      const g = group([newFilesTab('my')]);
      S.layout = S.layout ? split('row', [g, S.layout], [0.7, 0.3]) : g;
    }
    if (!findGroup(S.activeGroup)) S.activeGroup = groups().find(g => S.tabs[g.active].kind === 'files')?.id || groups()[0].id;
    if (!S.tabs[S.lastFilesTab] || S.tabs[S.lastFilesTab].kind !== 'files') S.lastFilesTab = Object.values(S.tabs).find(t => t.kind === 'files').id;
  }
  function detachTab(tid) { const g = groupOfTab(tid); if (g) { g.tabs = g.tabs.filter(t => t !== tid); if (g.active === tid) g.active = g.tabs[0]; } }
  function dockTab(tid, targetGid, zone, ratio = 0.5) {
    const tg = findGroup(targetGid); if (!tg) return;
    detachTab(tid);
    if (zone === 'center') { tg.tabs.push(tid); tg.active = tid; S.activeGroup = tg.id; }
    else {
      const ng = group([tid]); const dir = zone === 'left' || zone === 'right' ? 'row' : 'col'; const before = zone === 'left' || zone === 'top';
      replaceNode(tg.id, split(dir, before ? [ng, tg] : [tg, ng], before ? [ratio, 1 - ratio] : [1 - ratio, ratio]));
      S.activeGroup = ng.id;
    }
    normalize();
  }
  function dockRoot(tid, side, ratio) {
    detachTab(tid); const g = group([tid]);
    const dir = side === 'bottom' ? 'col' : 'row';
    S.layout = side === 'left' ? split(dir, [g, S.layout], [ratio, 1 - ratio]) : split(dir, [S.layout, g], [1 - ratio, ratio]);
    normalize();
  }
  const activeTab = () => { const g = findGroup(S.activeGroup); return g && S.tabs[g.active]; };
  function ft() { const a = activeTab(); if (a && a.kind === 'files') return a; return S.tabs[S.lastFilesTab]; }
  function filesGroups() { return groups().filter(g => S.tabs[g.active].kind === 'files'); }
  function otherFilesTab(tab) {
    const gs = filesGroups(); const g = groupOfTab(tab.id); const i = gs.indexOf(g);
    const o = gs.filter(x => x !== g); if (!o.length) return null;
    return S.tabs[(gs[(i + 1) % gs.length] === g ? o[0] : gs[(i + 1) % gs.length]).active];
  }

  // ------------------------------------------------------------------ presets
  const PRESETS = {
    simple: { label: 'Simple', settings: { toolbar: 'simple', hideSingleTab: true, statusBar: false, sideTree: false, a11y: false, alwaysCheckbox: false, textLabels: false, reduceMotion: false, announceVisible: false, colModBy: false },
      layout: () => group([newFilesTab('my', { view: 'list' })]) },
    pro: { label: 'Pro', settings: { toolbar: 'full', hideSingleTab: false, statusBar: true, sideTree: true, a11y: false, alwaysCheckbox: false, textLabels: false, reduceMotion: false, announceVisible: false, colModBy: true },
      layout: () => {
        const a = newFilesTab('tdng', { view: 'list' }), a2 = newFilesTab('vacances', { view: 'thumbs' }), b = newFilesTab('admin', { view: 'tree', expanded: ['factures'] });
        const d = auxTab('details'), p = auxTab('preview');
        return split('row', [group([a, a2]), group([b]), split('col', [group([d]), group([p])], [0.56, 0.44])], [0.39, 0.33, 0.28]);
      } },
    accessible: { label: 'Accessible', settings: { toolbar: 'full', hideSingleTab: true, statusBar: true, sideTree: false, a11y: true, alwaysCheckbox: true, textLabels: true, reduceMotion: true, announceVisible: true, colModBy: false },
      layout: () => group([newFilesTab('my', { view: 'list', zoom: { list: 1.25 } })]) },
  };
  function presetOptions() { return [...Object.entries(PRESETS).map(([k, p]) => [k, p.label]), ...S.customPresets.map((p, i) => ['c' + i, p.name + ' (perso)'])]; }
  function applyPreset(key, silent) {
    S.tabs = {}; S.layout = null;
    if (key.startsWith('c')) {
      const p = S.customPresets[+key.slice(1)]; if (!p) return;
      Object.assign(S.settings, p.settings); S.tabs = JSON.parse(JSON.stringify(p.tabs)); S.layout = JSON.parse(JSON.stringify(p.layout));
    } else {
      Object.assign(S.settings, PRESETS[key].settings); S.layout = PRESETS[key].layout();
    }
    S.settings.preset = key; S.activeGroup = null; S.lastFilesTab = null; normalize();
    if (!silent) { renderAll(); toast(`Disposition « ${presetOptions().find(o => o[0] === key)[1]} »`); announce('Disposition appliquée'); }
  }
  function saveCustomPreset(name) {
    const keys = ['toolbar', 'hideSingleTab', 'statusBar', 'sideTree', 'a11y', 'alwaysCheckbox', 'textLabels', 'reduceMotion', 'announceVisible', 'colModBy', 'colModified', 'colSize', 'colShare'];
    S.customPresets.push({ name, settings: Object.fromEntries(keys.map(k => [k, S.settings[k]])), tabs: JSON.parse(JSON.stringify(S.tabs)), layout: JSON.parse(JSON.stringify(S.layout)) });
    S.settings.preset = 'c' + (S.customPresets.length - 1); renderAll(); toast(`Disposition « ${name} » enregistrée`);
  }

  // ------------------------------------------------------------------ listing
  const collator = () => new Intl.Collator('fr', { numeric: set('naturalSort'), sensitivity: 'base' });
  function matcher(q) {
    q = (q || '').trim(); if (!q) return null;
    const cs = set('caseSensitive');
    const norm = s => cs ? Array.from(s).map(c => c.normalize('NFD')[0]).join('') : fold(s);
    if (/^\.[\w]+$/.test(q)) { const e = q.slice(1).toLowerCase(); return n => n.ext.startsWith(e) ? { i: n.name.length - n.ext.length, len: e.length } : null; }
    if (q.includes('*')) {
      const re = new RegExp('^' + norm(q).split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      return n => re.test(norm(n.name)) ? {} : null;
    }
    const nq = norm(q);
    return n => { const i = norm(n.name).indexOf(nq); return i < 0 ? null : { i, len: q.length }; };
  }
  function sortList(list, tab) {
    const c = collator(), { key, dir } = tab.sort;
    const v = n => key === 'mtime' ? n.mtime : key === 'size' ? (isFolder(n) ? kids(n.id).length * 1e3 : n.size) : key === 'type' ? typeOf(n).label : key === 'deleted' ? (n.trashed ? n.trashed.at : 0) : null;
    return list.slice().sort((a, b) => {
      if (set('foldersFirst') && isFolder(a) !== isFolder(b)) return isFolder(a) ? -1 : 1;
      let r = 0;
      if (key !== 'name') { const va = v(a), vb = v(b); r = typeof va === 'string' ? c.compare(va, vb) : va - vb; }
      if (!r) r = c.compare(a.name, b.name);
      return r * dir;
    });
  }
  function baseItems(tab) {
    switch (tab.loc) {
      case 'v:recent': return all().filter(n => !isFolder(n) && alive(n) && rootOf(n).id !== 'shared').sort((a, b) => b.mtime - a.mtime).slice(0, 25);
      case 'v:fav': return all().filter(n => n.fav && alive(n));
      case 'v:sharedout': return all().filter(n => n.shared && n.owner === ME && alive(n));
      case 'v:trash': return all().filter(n => n.trashed && !ancestorTrashed(n) && rootOf(n).id === tab.trashDrive);
      default: return N[tab.loc] ? kids(tab.loc) : [];
    }
  }
  // rows: [{n, level, path, m}] — m = match range for highlighting
  function rows(tab) {
    if (tab._rows) return tab._rows;
    const m = matcher(tab.filter);
    const recursive = m && tab.recursive && !isVirtual(tab.loc);
    let out;
    if (tab.view === 'tree' && !recursive && !isVirtual(tab.loc)) {
      out = [];
      const rec = (list, lvl) => {
        const mine = [];
        sortList(list, tab).forEach(n => {
          const mm = m ? m(n) : true;
          const sub = isFolder(n) && tab.expanded.includes(n.id) ? rec(kids(n.id), lvl + 1) : [];
          if (mm || sub.length) { mine.push({ n, level: lvl, m: mm === true ? null : mm }); mine.push(...sub); }
        });
        return mine;
      };
      out = rec(baseItems(tab), 0);
    } else {
      let items = recursive ? descendants(tab.loc) : baseItems(tab);
      const list = [];
      (tab.loc === 'v:recent' ? items : sortList(items, tab)).forEach(n => { const mm = m ? m(n) : true; if (mm) list.push({ n, level: 0, m: mm === true ? null : mm }); });
      out = list;
    }
    const showPath = recursive || isVirtual(tab.loc);
    out.forEach(r => { r.path = showPath ? (r.n.trashed ? pathStr(r.n.parent) : ancestors(r.n.parent).slice(recursive ? ancestors(tab.loc).length : 0).map(a => a.name).join(' › ')) : ''; });
    tab._rows = out;
    return out;
  }
  const invalidate = () => Object.values(S.tabs).forEach(t => { delete t._rows; });
  function ensureFocus(tab) {
    const r = rows(tab);
    if (!r.some(x => x.n.id === tab.focus)) tab.focus = r[0] ? r[0].n.id : null;
    tab.sel = tab.sel.filter(id => r.some(x => x.n.id === id));
  }
  const targets = tab => tab.sel.length ? tab.sel.map(id => N[id]).filter(Boolean) : (tab.focus && N[tab.focus] ? [N[tab.focus]] : []);
  const zoomOf = tab => tab.zoom[tab.view] || set('zoomDefault');

  // ------------------------------------------------------------------ commands
  const CMDS = [];
  function cmd(id, group, label, keys, run, o = {}) { CMDS.push({ id, group, label, keys, run, ...o }); }
  const L = 'list', G = 'global';
  // Navigation
  cmd('nav.up', 'Navigation', 'Élément précédent', ['Up'], () => moveFocus(-1, 'v'), { scope: L, hidden: true });
  cmd('nav.down', 'Navigation', 'Élément suivant', ['Down'], () => moveFocus(1, 'v'), { scope: L, hidden: true });
  cmd('nav.left', 'Navigation', 'Gauche (replier, dossier parent en colonnes)', ['Left'], () => horiz(-1), { scope: L, hidden: true });
  cmd('nav.right', 'Navigation', 'Droite (déplier, entrer en colonnes)', ['Right'], () => horiz(1), { scope: L, hidden: true });
  cmd('nav.home', 'Navigation', 'Premier élément', ['Home'], () => moveFocus(-1e6), { scope: L });
  cmd('nav.end', 'Navigation', 'Dernier élément', ['End'], () => moveFocus(1e6), { scope: L });
  cmd('nav.pgup', 'Navigation', 'Page précédente', ['PageUp'], () => moveFocus(-10), { scope: L });
  cmd('nav.pgdn', 'Navigation', 'Page suivante', ['PageDown'], () => moveFocus(10), { scope: L });
  cmd('nav.open', 'Navigation', 'Ouvrir (action par défaut)', ['Enter'], () => openTargets(false), { scope: L, icon: 'open' });
  cmd('nav.openAlt', 'Navigation', 'Ouvrir avec l\'autre mode (visionneuse ↔ éditeur)', ['Shift+Enter'], () => openTargets(true), { scope: L });
  cmd('nav.parent', 'Navigation', 'Dossier parent', ['Backspace', 'Alt+Up'], () => goParent(ft()), { scope: L, icon: 'up' });
  cmd('nav.back', 'Navigation', 'Précédent', ['Alt+Left'], () => goHist(ft(), -1), { scope: G, icon: 'back' });
  cmd('nav.fwd', 'Navigation', 'Suivant', ['Alt+Right'], () => goHist(ft(), 1), { scope: G, icon: 'fwd' });
  cmd('nav.editPath', 'Navigation', 'Modifier le chemin (fil d\'Ariane)', ['Ctrl+L'], () => editPath(ft()), { scope: G });
  cmd('nav.filter', 'Navigation', 'Filtrer le dossier', ['Ctrl+F'], () => focusFilter(ft()), { scope: G, icon: 'dw-filter' });
  cmd('nav.toggleRec', 'Navigation', 'Filtre : inclure les sous-dossiers', ['Alt+R'], () => { const t = ft(); t.recursive = !t.recursive; invalidate(); renderAll(); announce(t.recursive ? 'Filtre étendu aux sous-dossiers' : 'Filtre limité au dossier'); }, { scope: G });
  cmd('nav.goto', 'Navigation', 'Aller au dossier…', ['Ctrl+G'], (arg) => { const f = resolveFolder(arg); if (f) navigate(ft(), f.id); else toast('Dossier introuvable : ' + arg); }, { scope: G, alias: 'cd', arg: { prompt: 'Chemin ou nom du dossier', options: () => folderOptions() } });
  cmd('nav.my', 'Navigation', 'Aller à Mon Drive', [], () => navigate(ft(), 'my'), { scope: G, icon: 'dw-home' });
  cmd('nav.recent', 'Navigation', 'Aller aux Récents', [], () => navigate(ft(), 'v:recent'), { scope: G, icon: 'dw-clock' });
  cmd('nav.fav', 'Navigation', 'Aller aux Favoris', [], () => navigate(ft(), 'v:fav'), { scope: G, icon: 'dw-star' });
  cmd('nav.shared', 'Navigation', 'Aller à Partagés avec moi', [], () => navigate(ft(), 'shared'), { scope: G, icon: 'users' });
  cmd('nav.trash', 'Navigation', 'Aller à la corbeille', [], () => navigate(ft(), 'v:trash'), { scope: G, icon: 'trash' });
  // Selection
  cmd('sel.toggle', 'Sélection', 'Sélectionner / désélectionner l\'élément', ['Ctrl+Space'], () => toggleSel(ft()), { scope: L });
  cmd('sel.range', 'Sélection', 'Sélectionner la plage depuis l\'ancre', ['Shift+Space'], () => rangeSel(ft()), { scope: L });
  cmd('sel.extUp', 'Sélection', 'Étendre la sélection vers le haut', ['Shift+Up'], () => moveFocus(-1, 'v', true), { scope: L });
  cmd('sel.extDown', 'Sélection', 'Étendre la sélection vers le bas', ['Shift+Down'], () => moveFocus(1, 'v', true), { scope: L });
  cmd('sel.all', 'Sélection', 'Tout sélectionner', ['Ctrl+A'], () => { const t = ft(); t.implicitSel = false; t.sel = rows(t).map(r => r.n.id); refresh(t); announce(`${t.sel.length} éléments sélectionnés`); }, { scope: L });
  cmd('sel.none', 'Sélection', 'Vider le filtre, puis la sélection', ['Esc'], () => escape(ft()), { scope: L });
  cmd('sel.invert', 'Sélection', 'Inverser la sélection', [], () => { const t = ft(); t.sel = rows(t).map(r => r.n.id).filter(id => !t.sel.includes(id)); refresh(t); }, { scope: G });
  cmd('sel.pattern', 'Sélection', 'Sélectionner par motif…', [], (arg) => { const t = ft(); const m = matcher(arg); if (!m) return; t.sel = rows(t).filter(r => m(r.n)).map(r => r.n.id); refresh(t); toast(`${plural(t.sel.length, 'élément sélectionné', 'éléments sélectionnés')} (« ${arg} »)`); }, { scope: G, alias: 'select', arg: { prompt: 'Motif : *.pdf, .jpg, facture…' } });
  // Files
  cmd('file.preview', 'Fichiers', 'Aperçu rapide (visionneuse)', ['Space'], () => { const t = ft(); const n = N[t.focus]; if (n) previewItem(t, n); }, { scope: L, icon: 'eye' });
  cmd('file.menu', 'Fichiers', 'Menu contextuel', ['ContextMenu', 'Shift+F10'], () => contextMenuKeyboard(), { scope: L });
  cmd('file.rename', 'Fichiers', 'Renommer', ['F2'], (arg) => { const t = ft(); const n = targets(t)[0]; if (!n) return; if (arg) renameNode(n, arg); else startRename(t, n.id); }, { scope: L, alias: 'rename', icon: 'edit', arg: { prompt: 'Nouveau nom (vide : renommer dans la liste)', optional: true } });
  cmd('file.trash', 'Fichiers', 'Mettre à la corbeille', ['Delete'], () => { const t = ft(); t.loc === 'v:trash' ? destroy(targets(t)) : trashItems(targets(t)); }, { scope: L, alias: 'rm', icon: 'trash' });
  cmd('file.destroy', 'Fichiers', 'Supprimer définitivement', ['Shift+Delete'], () => destroy(targets(ft())), { scope: L });
  cmd('file.copy', 'Fichiers', 'Copier', ['Ctrl+C'], () => clip('copy'), { scope: L, icon: 'dw-copy' });
  cmd('file.cut', 'Fichiers', 'Couper', ['Ctrl+X'], () => clip('cut'), { scope: L, icon: 'dw-cut' });
  cmd('file.paste', 'Fichiers', 'Coller', ['Ctrl+V'], () => paste(ft()), { scope: L, icon: 'dw-paste' });
  cmd('file.undo', 'Fichiers', 'Annuler la dernière action', ['Ctrl+Z'], () => undo(), { scope: L, icon: 'undo' });
  cmd('file.newFolder', 'Fichiers', 'Nouveau dossier', ['Ctrl+Shift+N', 'Alt+N'], (arg) => newFolder(ft(), arg), { scope: G, alias: 'mkdir', icon: 'dw-newfolder', arg: { prompt: 'Nom du dossier (vide : le nommer dans la liste)', optional: true } });
  cmd('file.fav', 'Fichiers', 'Ajouter aux favoris / retirer', ['Ctrl+D'], () => toggleFav(targets(ft())), { scope: L, icon: 'dw-star' });
  cmd('file.share', 'Fichiers', 'Partager…', ['Ctrl+Shift+S'], () => { const n = targets(ft())[0] || N[ft().loc]; n && shareDialog(n); }, { scope: G, icon: 'share' });
  cmd('file.link', 'Fichiers', 'Copier le lien', [], () => { const n = targets(ft())[0]; n && copyLink(n); }, { scope: G, icon: 'dw-link' });
  cmd('file.download', 'Fichiers', 'Télécharger', [], () => { const ts = targets(ft()); ts.length && toast(`Téléchargement de ${ts.length > 1 ? plural(ts.length, 'élément') + ' (archive ZIP)' : '« ' + ts[0].name + ' »'} (simulé)`); }, { scope: G, icon: 'download' });
  cmd('file.moveTo', 'Fichiers', 'Déplacer vers…', [], (arg) => { const f = resolveFolder(arg); f ? moveItems(targets(ft()), f.id, false) : toast('Dossier introuvable'); }, { scope: G, alias: 'mv', icon: 'dw-move', arg: { prompt: 'Dossier de destination', options: () => folderOptions() } });
  cmd('file.copyTo', 'Fichiers', 'Copier vers…', [], (arg) => { const f = resolveFolder(arg); f ? moveItems(targets(ft()), f.id, true) : toast('Dossier introuvable'); }, { scope: G, alias: 'cp', icon: 'dw-copy', arg: { prompt: 'Dossier de destination', options: () => folderOptions() } });
  cmd('file.toOther', 'Fichiers', 'Copier vers l\'autre panneau', ['F5'], () => toOther(true), { scope: L });
  cmd('file.moveOther', 'Fichiers', 'Déplacer vers l\'autre panneau', ['F6'], () => toOther(false), { scope: L });
  cmd('file.upload', 'Fichiers', 'Téléverser des fichiers…', ['Ctrl+U'], () => upload(ft()), { scope: G, icon: 'dw-upload' });
  cmd('file.versions', 'Fichiers', 'Versions du fichier', ['Ctrl+H'], () => showDetails('versions'), { scope: G, icon: 'history' });
  cmd('file.details', 'Fichiers', 'Panneau Détails', ['Alt+Enter'], () => togglePanel('details'), { scope: G, icon: 'info' });
  cmd('trash.restore', 'Corbeille', 'Restaurer', [], () => restore(targets(ft())), { scope: G, icon: 'dw-restore' });
  cmd('trash.restoreTo', 'Corbeille', 'Restaurer vers…', [], (arg) => { const f = resolveFolder(arg); if (f) restore(targets(ft()), f.id); }, { scope: G, arg: { prompt: 'Dossier de destination', options: () => folderOptions() } });
  cmd('trash.empty', 'Corbeille', 'Vider la corbeille', [], () => emptyTrash(), { scope: G });
  // View
  const VIEWS = [['list', 'Liste', 'dw-list'], ['tree', 'Arborescence', 'dw-tree'], ['icons', 'Icônes', 'dw-icons'], ['thumbs', 'Vignettes', 'dw-thumbs'], ['columns', 'Colonnes', 'dw-columns']];
  VIEWS.forEach(([v, l, i], k) => cmd('view.' + v, 'Affichage', 'Affichage : ' + l, ['Ctrl+' + (k + 1)], () => setView(ft(), v), { scope: G, icon: i }));
  cmd('view.mode', 'Affichage', 'Mode d\'affichage…', [], (arg) => { const v = VIEWS.find(x => fold(x[1]).startsWith(fold(arg)) || x[0] === arg); v && setView(ft(), v[0]); }, { scope: G, alias: 'view', arg: { prompt: 'Mode', options: () => VIEWS.map(v => [v[1], v[1]]) } });
  cmd('view.zoomIn', 'Affichage', 'Agrandir', ['Ctrl+=', 'Ctrl++'], () => zoom(ft(), 0.1), { scope: G });
  cmd('view.zoomOut', 'Affichage', 'Réduire', ['Ctrl+-'], () => zoom(ft(), -0.1), { scope: G });
  cmd('view.zoomReset', 'Affichage', 'Taille par défaut', ['Ctrl+0'], () => zoom(ft(), 0), { scope: G });
  const SORTS = [['name', 'Nom'], ['mtime', 'Date de modification'], ['size', 'Taille'], ['type', 'Type']];
  cmd('view.sort', 'Affichage', 'Trier par…', [], (arg) => { const s = SORTS.find(x => fold(x[1]).startsWith(fold(arg)) || x[0] === arg); s && setSort(ft(), s[0]); }, { scope: G, alias: 'sort', icon: 'dw-sort', arg: { prompt: 'Critère', options: () => SORTS.map(s => [s[1], s[1]]) } });
  cmd('view.foldersFirst', 'Affichage', 'Dossiers en premier (activer / désactiver)', [], () => setSetting('foldersFirst', !set('foldersFirst')), { scope: G });
  cmd('view.filterSet', 'Affichage', 'Filtrer…', [], (arg) => { const t = ft(); t.filter = arg || ''; invalidate(); renderAll(); }, { scope: G, alias: 'filter', arg: { prompt: 'Texte, .ext ou motif avec *' } });
  cmd('view.sidebar', 'Affichage', 'Barre latérale', ['Ctrl+B'], () => { S.sidebar = !S.sidebar; renderAll(); }, { scope: G, icon: 'sidebar' });
  cmd('view.preset', 'Affichage', 'Changer de disposition…', [], (arg) => { const o = presetOptions().find(x => fold(x[1]).startsWith(fold(arg)) || x[0] === arg); o && applyPreset(o[0]); }, { scope: G, alias: 'layout', icon: 'layers', arg: { prompt: 'Disposition', options: () => presetOptions().map(o => [o[1], o[1]]) } });
  cmd('view.savePreset', 'Affichage', 'Enregistrer la disposition actuelle…', [], (arg) => arg && saveCustomPreset(arg), { scope: G, alias: 'save-layout', arg: { prompt: 'Nom de la disposition' } });
  // Panels
  cmd('pane.splitRight', 'Panneaux', 'Diviser à droite (deux panneaux côte à côte)', ['Ctrl+\\', 'Alt+Shift+V'], () => splitActive('right'), { scope: G, icon: 'dw-split-r' });
  cmd('pane.splitDown', 'Panneaux', 'Diviser en bas', ['Ctrl+Alt+\\', 'Alt+Shift+H'], () => splitActive('bottom'), { scope: G, icon: 'dw-split-d' });
  cmd('pane.next', 'Panneaux', 'Panneau suivant', ['Alt+Shift+Right'], () => cyclePane(1), { scope: G });
  cmd('pane.prev', 'Panneaux', 'Panneau précédent', ['Alt+Shift+Left'], () => cyclePane(-1), { scope: G });
  cmd('pane.sync', 'Panneaux', 'Aligner l\'autre panneau sur ce dossier', [], () => { const t = ft(), o = otherFilesTab(t); if (o) { navigate(o, t.loc); } }, { scope: G });
  cmd('pane.preview', 'Panneaux', 'Panneau Aperçu', ['Alt+P'], () => togglePanel('preview'), { scope: G, icon: 'eye' });
  cmd('tab.new', 'Panneaux', 'Nouvel onglet', ['Alt+T'], () => newTab(), { scope: G, icon: 'plus' });
  cmd('tab.close', 'Panneaux', 'Fermer l\'onglet', ['Alt+W'], () => closeTab(activeTab()?.id), { scope: G });
  cmd('tab.next', 'Panneaux', 'Onglet suivant', ['Alt+PageDown'], () => cycleTab(1), { scope: G });
  cmd('tab.prev', 'Panneaux', 'Onglet précédent', ['Alt+PageUp'], () => cycleTab(-1), { scope: G });
  // Tools
  cmd('tool.palette', 'Outils', 'Palette de commandes', ['Ctrl+P'], () => openPalette(''), { scope: G, icon: 'dw-cmd' });
  cmd('tool.settings', 'Outils', 'Configuration', ['Ctrl+Shift+P', 'Ctrl+,'], () => openSettings(), { scope: G, icon: 'gear' });
  cmd('tool.help', 'Outils', 'Raccourcis clavier (voir et modifier)', ['?'], () => openHelp(), { scope: G, icon: 'dw-keyboard' });
  cmd('tool.ai', 'Outils', 'Assistant IA', ['Ctrl+I'], () => togglePanel('ai'), { scope: G, icon: 'sparkle' });
  cmd('tool.ask', 'Outils', 'Demander à l\'assistant…', [], (arg) => askAI(arg), { scope: G, alias: 'ask', icon: 'sparkle', arg: { prompt: 'Votre question' } });
  cmd('tool.a11y', 'Outils', 'Mode accessible (activer / désactiver)', [], () => setSetting('a11y', !set('a11y')), { scope: G, icon: 'dw-a11y' });
  const CMD = Object.fromEntries(CMDS.map(c => [c.id, c]));
  const keysOf = id => S.keymap[id] || CMD[id].keys;
  function comboMap() { const m = {}; CMDS.forEach(c => keysOf(c.id).forEach(k => { m[k] = c.id; })); return m; }
  let COMBOS = {};
  const KEYNAMES = { Space: 'Espace', Enter: 'Entrée', Esc: 'Échap', Backspace: 'Retour arr.', Delete: 'Suppr', Up: '↑', Down: '↓', Left: '←', Right: '→', PageUp: 'Pg préc.', PageDown: 'Pg suiv.', Home: 'Début', End: 'Fin', ContextMenu: 'Menu', Shift: 'Maj' };
  const showCombo = c => c.split(/\+(?!$)/).map(p => KEYNAMES[p] || p).join('+');
  const kbd = c => `<kbd>${esc(showCombo(c))}</kbd>`;
  const keyLabel = id => { const k = keysOf(id)[0]; return k ? showCombo(k) : ''; };
  function run(id, arg) {
    const c = CMD[id]; if (!c) return;
    S.recentCmds = [id, ...S.recentCmds.filter(x => x !== id)].slice(0, 6);
    c.run(arg);
    save();
  }

  // ------------------------------------------------------------------ actions: focus & selection
  function gridCols(tab) {
    const el = document.getElementById('ls-' + tab.id); if (!el || !/icons|thumbs/.test(tab.view)) return 1;
    const cards = el.querySelectorAll('.dw-card'); if (cards.length < 2) return 1;
    const top = cards[0].offsetTop; let c = 0; for (const x of cards) { if (x.offsetTop !== top) break; c++; } return c;
  }
  function moveFocus(delta, axis, extend) {
    const t = ft(); const r = rows(t); if (!r.length) return;
    if (axis === 'v' && /icons|thumbs/.test(t.view)) delta *= gridCols(t);
    const i = Math.max(0, r.findIndex(x => x.n.id === t.focus));
    const j = clamp(i + delta, 0, r.length - 1);
    t.focus = r[j].n.id;
    if (extend) { t.implicitSel = false; if (!t.anchor) t.anchor = r[i].n.id; const a = r.findIndex(x => x.n.id === t.anchor); const [lo, hi] = a < j ? [a, j] : [j, a]; t.sel = r.slice(lo, hi + 1).map(x => x.n.id); }
    else if (set('arrowsSelect') || t.implicitSel) { t.sel = [t.focus]; t.anchor = t.focus; }
    else if (!t.sel.length) t.anchor = t.focus;
    refresh(t);
    const n = N[t.focus]; announce(`${n.name}, ${isFolder(n) ? 'dossier' : typeOf(n).label}${t.sel.includes(n.id) ? ', sélectionné' : ''}, ${j + 1} sur ${r.length}`);
  }
  function horiz(d) {
    const t = ft(); const n = N[t.focus];
    if (/icons|thumbs/.test(t.view)) return moveFocus(d);
    if (t.view === 'columns') {
      if (d < 0) goParent(t); else if (n && isFolder(n)) navigate(t, n.id);
      return;
    }
    if (t.view === 'tree' && n) {
      const r = rows(t), row = r.find(x => x.n.id === n.id);
      if (d > 0 && isFolder(n)) {
        if (!t.expanded.includes(n.id)) { t.expanded.push(n.id); invalidate(); refresh(t); announce(`${n.name} déplié`); }
        else { const i = r.indexOf(row); if (r[i + 1] && r[i + 1].level > row.level) { t.focus = r[i + 1].n.id; refresh(t); } }
      } else if (d < 0) {
        if (isFolder(n) && t.expanded.includes(n.id)) { t.expanded = t.expanded.filter(x => x !== n.id); invalidate(); refresh(t); announce(`${n.name} replié`); }
        else if (row.level > 0) { t.focus = n.parent; refresh(t); }
      }
    }
  }
  function toggleSel(t) {
    if (!t.focus) return; if (t.implicitSel) { t.implicitSel = false; t.sel = []; }
    t.sel = t.sel.includes(t.focus) ? t.sel.filter(x => x !== t.focus) : [...t.sel, t.focus];
    t.anchor = t.focus; refresh(t);
    announce(`${N[t.focus].name} ${t.sel.includes(t.focus) ? 'sélectionné' : 'désélectionné'}, ${plural(t.sel.length, 'élément sélectionné', 'éléments sélectionnés')}`);
  }
  function rangeSel(t) {
    t.implicitSel = false;
    const r = rows(t); const a = r.findIndex(x => x.n.id === (t.anchor || t.focus)), b = r.findIndex(x => x.n.id === t.focus);
    if (a < 0 || b < 0) return; const [lo, hi] = a < b ? [a, b] : [b, a];
    t.sel = Array.from(new Set([...t.sel, ...r.slice(lo, hi + 1).map(x => x.n.id)])); refresh(t);
    announce(`${plural(t.sel.length, 'élément sélectionné', 'éléments sélectionnés')}`);
  }
  function escape(t) {
    if (UI.renaming) return;
    if (t.filter) { t.filter = ''; invalidate(); renderAll(); announce('Filtre vidé'); return; }
    if (t.sel.length) { t.sel = []; t.implicitSel = false; refresh(t); announce('Sélection vidée'); }
  }

  // ------------------------------------------------------------------ actions: navigation
  function navigate(t, loc, { focus = null, push = true } = {}) {
    if (!t) return;
    if (push && t.loc !== loc) { t.hist.push(t.loc); t.fut = []; }
    t.loc = loc; t.filter = ''; t.sel = []; t.implicitSel = false; t.anchor = null; t.focus = focus;
    if (loc === 'v:trash') t.sort = { key: 'deleted', dir: -1 }; else if (t.sort.key === 'deleted') t.sort = { key: 'name', dir: 1 };
    invalidate(); ensureFocus(t);
    S.lastFilesTab = t.id; const g = groupOfTab(t.id); if (g) { g.active = t.id; S.activeGroup = g.id; }
    renderAll();
    announce(`${locName(loc)}, ${plural(rows(t).length, 'élément')}`);
  }
  function goParent(t) { const n = N[t.loc]; if (n && n.parent) navigate(t, n.parent, { focus: n.id }); }
  function goHist(t, d) {
    if (d < 0 && t.hist.length) { const from = t.loc; t.fut.push(from); navigate(t, t.hist.pop(), { push: false, focus: N[from] && N[from].parent ? from : null }); }
    if (d > 0 && t.fut.length) { const from = t.loc; t.hist.push(from); navigate(t, t.fut.pop(), { push: false }); }
  }
  function folderOptions() { return allFolders().map(f => [pathStr(f.id), pathStr(f.id)]).sort((a, b) => a[0].localeCompare(b[0], 'fr')); }
  function resolveFolder(q) {
    if (!q) return null; const fq = fold(q.replace(/\/+$/, ''));
    const fs = allFolders();
    return fs.find(f => fold(pathStr(f.id)) === fq) || fs.find(f => fold(f.name) === fq) || fs.find(f => fold(pathStr(f.id)).endsWith(fq)) || fs.find(f => fold(pathStr(f.id)).includes(fq));
  }
  function openTargets(alt) {
    const t = ft(); const ts = targets(t); if (!ts.length) return;
    const n = N[t.focus] || ts[0];
    if (t.loc === 'v:trash') { if (!isFolder(n)) previewItem(t, n); else toast('Restaurez le dossier pour l\'ouvrir'); return; }
    openItem(t, n, alt);
  }
  function defaultMode(n) {
    const ty = typeOf(n); if (!ty.view && !ty.edit) return 'download';
    if (['docx', 'xlsx', 'pptx'].includes(n.ext)) return set('openOffice');
    if (['md', 'txt'].includes(n.ext)) return set('openText');
    return ty.view ? 'viewer' : 'editor';
  }
  function openItem(t, n, alt) {
    if (isFolder(n)) return navigate(t, n.id);
    let m = defaultMode(n);
    if (alt) { const ty = typeOf(n); const o = m === 'editor' ? 'viewer' : 'editor'; if ((o === 'editor' && !ty.edit) || (o === 'viewer' && !ty.view)) return toast(o === 'editor' ? 'Pas d\'éditeur pour ce type de fichier' : 'Pas de visionneuse pour ce type de fichier'); m = o; }
    if (m === 'editor') openEditor(n); else if (m === 'viewer') previewItem(t, n); else run('file.download');
  }

  // ------------------------------------------------------------------ actions: files
  const undoStack = [];
  function pushUndo(label, fn) { undoStack.push({ label, fn }); return undoStack.length - 1; }
  function undo() {
    const u = undoStack.pop(); if (!u) return toast('Rien à annuler');
    u.fn(); invalidate(); renderAll(); toast('Annulé : ' + u.label); announce('Annulé : ' + u.label);
  }
  function done(label, undoFn, msg) {
    const i = pushUndo(label, undoFn);
    invalidate(); renderAll(); save();
    toast(msg || label, { action: { label: 'Annuler', run: () => { if (undoStack[i] && undoStack.length - 1 === i) undo(); else { undoStack.splice(i, 1)[0]?.fn(); invalidate(); renderAll(); } } } });
    announce(`${msg || label}. Ctrl+Z pour annuler.`);
  }
  function renameNode(n, name) {
    name = name.trim(); if (!name || name === n.name) return;
    if (/[/\\]/.test(name)) return toast('Un nom ne peut pas contenir / ou \\');
    if (kids(n.parent).some(k => k.id !== n.id && k.name.toLowerCase() === name.toLowerCase())) return toast(`« ${name} » existe déjà dans ce dossier`);
    const old = n.name; n.name = name; if (!isFolder(n)) n.ext = name.includes('.') ? name.split('.').pop().toLowerCase() : n.ext; logAct(n, `a renommé « ${old} » en « ${name} »`);
    done('Renommage', () => { n.name = old; n.ext = isFolder(n) ? '' : old.split('.').pop().toLowerCase(); }, `« ${old} » renommé en « ${name} »`);
  }
  function startRename(t, id) {
    UI.renaming = { tab: t.id, id }; t.focus = id; refresh(t);
    const inp = $(`#ls-${t.id} .dw-rename`); if (!inp) { UI.renaming = null; return; }
    const n = N[id]; inp.focus();
    const dot = isFolder(n) ? -1 : n.name.lastIndexOf('.'); inp.setSelectionRange(0, dot > 0 ? dot : n.name.length);
    const finish = ok => { if (!UI.renaming) return; UI.renaming = null; if (ok) renameNode(n, inp.value); refresh(t); focusList(t); };
    inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(true); } if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
    inp.addEventListener('blur', () => finish(true));
  }
  function newFolder(t, name) {
    if (!canWrite(t.loc)) return toast('Impossible de créer un dossier ici');
    const n = newNode(t.loc, name || 'Nouveau dossier', 'folder');
    invalidate(); t.focus = n.id; t.sel = [n.id];
    pushUndo('Nouveau dossier', () => { delete N[n.id]; });
    renderAll(); save();
    if (!name) startRename(t, n.id); else toast(`Dossier « ${n.name} » créé`);
  }
  function newDoc(t, ext, label) {
    if (!canWrite(t.loc)) return toast('Impossible de créer un fichier ici');
    const n = newNode(t.loc, `${label}.${ext}`, 'file'); invalidate(); t.focus = n.id; t.sel = [n.id];
    pushUndo('Nouveau fichier', () => { delete N[n.id]; }); renderAll(); save(); startRename(t, n.id);
  }
  function upload(t) {
    if (!canWrite(t.loc)) return toast('Ouvrez un dossier pour y téléverser');
    const n = newNode(t.loc, `Scan ${new Date(now()).toISOString().slice(0, 10)}.pdf`, 'file', { size: 412000 });
    done('Téléversement', () => { delete N[n.id]; }, `« ${n.name} » téléversé (simulé)`);
  }
  function trashItems(ns) {
    ns = ns.filter(n => !n.root); if (!ns.length) return;
    if (ns.some(n => rootOf(n).id === 'shared')) return toast('Les éléments partagés avec vous ne peuvent pas être supprimés (retirez-les de la liste)');
    ns.forEach(n => { n.trashed = { at: now(), by: ME }; });
    done('Mise à la corbeille', () => ns.forEach(n => { n.trashed = null; }), ns.length > 1 ? `${ns.length} éléments mis à la corbeille` : `« ${ns[0].name} » mis à la corbeille`);
  }
  function destroy(ns) {
    if (!ns.length) return;
    const go = () => { ns.forEach(n => { descendants(n.id).forEach(d => delete N[d.id]); delete N[n.id]; }); invalidate(); renderAll(); save(); toast(`${plural(ns.length, 'élément supprimé', 'éléments supprimés')} définitivement`); announce('Suppression définitive effectuée'); };
    if (!set('confirmDestroy')) return go();
    dialog({ title: 'Supprimer définitivement ?', body: `<p>${ns.length > 1 ? `Les ${ns.length} éléments sélectionnés seront supprimés` : `« ${esc(ns[0].name)} » sera supprimé`} <b>définitivement</b>, avec leurs versions. Cette action ne peut pas être annulée.</p>`,
      buttons: [{ label: 'Annuler' }, { label: 'Supprimer définitivement', danger: true, run: go }] });
  }
  function restore(ns, dest) {
    if (!ns.length) return;
    const notes = [], prev = ns.map(n => ({ n, parent: n.parent, trashed: n.trashed, name: n.name }));
    const restoredAnc = [];
    ns.forEach(n => {
      n.trashed = null;
      if (dest) { n.parent = dest; n.name = uniqueName(dest, n.name, n.id); }
      else ancestors(n.parent).forEach(a => { if (a.trashed) { restoredAnc.push({ a, t: a.trashed }); a.trashed = null; notes.push(a.name); } });
      logAct(n, 'a restauré depuis la corbeille');
    });
    done('Restauration', () => { prev.forEach(p => Object.assign(p.n, { parent: p.parent, trashed: p.trashed, name: p.name })); restoredAnc.forEach(x => { x.a.trashed = x.t; }); },
      `${ns.length > 1 ? plural(ns.length, 'élément restauré', 'éléments restaurés') : `« ${ns[0].name} » restauré`}${dest ? ' dans ' + N[dest].name : ' à son emplacement d\'origine'}${notes.length ? ` (dossier « ${notes.join(', ')} » restauré aussi)` : ''}`);
  }
  function emptyTrash() {
    const t = ft(); const items = all().filter(n => n.trashed && !ancestorTrashed(n) && rootOf(n).id === t.trashDrive);
    if (!items.length) return toast('La corbeille est vide');
    destroy(items);
  }
  function conflictDialog(names, dest, cb) {
    const list = names.slice(0, 6).map(x => `<li>${esc(x)}</li>`).join('') + (names.length > 6 ? `<li class="muted">… et ${names.length - 6} autres</li>` : '');
    const go = c => () => { setTimeout(() => cb(c), 0); };
    dialog({ title: `${names.length > 1 ? names.length + ' éléments existent' : 'Un élément existe'} déjà dans « ${N[dest].name} »`,
      body: `<ul class="dw-clist">${list}</ul><p class="small muted">« Remplacer » met l'élément existant dans la corbeille (récupérable). Le choix s'applique à tous les conflits.</p>`,
      buttons: [{ label: 'Annuler' }, { label: 'Ignorer ceux-ci', run: go('skip') }, { label: 'Garder les deux', run: go('keep') }, { label: 'Remplacer', primary: true, run: go('replace') }] });
  }
  const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
  function accessEffects(ns, dest) {
    const out = []; const dRoot = rootOf(N[dest]);
    if (ns.some(n => rootOf(n).id !== dRoot.id)) out.push(dRoot.id.startsWith('team-') ? `Les membres du drive d'équipe « ${dRoot.name} » y auront accès.` : `Les éléments quittent leur drive : seules les personnes qui ont accès à « ${N[dest].name} » les verront.`);
    const sh = ancestors(dest).find(a => a.shared && a.shared.members.length);
    if (sh && ns.some(n => !ancestors(n.parent).includes(sh))) out.push(`« ${sh.name} » est partagé avec ${sh.shared.members.join(', ')} : ${sh.shared.members.length > 1 ? 'ces personnes y auront' : 'cette personne y aura'} accès.`);
    const left = new Set(); ns.forEach(n => ancestors(n.parent).forEach(a => { if (a.shared && a.shared.members.length && !ancestors(dest).includes(a)) left.add(a); }));
    left.forEach(a => out.push(`Ils sortent de « ${a.name} » : ${a.shared.members.join(', ')} n'y ${a.shared.members.length > 1 ? 'auront' : 'aura'} plus accès.`));
    return out;
  }
  function moveItems(ns, dest, copy, opts = {}) {
    ns = ns.filter(n => n && !n.root); if (!ns.length) return;
    if (!canWrite(dest)) return toast('Impossible de déposer ici');
    if (!copy && ns.some(n => n.id === dest || isAncestor(n.id, dest))) return toast('Impossible de déplacer un dossier dans lui-même');
    if (!copy) { ns = ns.filter(n => n.parent !== dest); if (!ns.length) return; }
    const what = ns.length > 1 ? plural(ns.length, 'élément') : `« ${ns[0].name} »`;
    if (!copy && !opts.confirmed) {
      const fx = accessEffects(ns, dest);
      if (fx.length) return dialog({ title: `Déplacer ${what} vers « ${N[dest].name} » ?`, body: `<p>Ce déplacement change qui a accès :</p><ul>${fx.map(x => `<li>${esc(x)}</li>`).join('')}</ul><p class="small muted">Pour laisser l'original en place, copiez plutôt (Ctrl en glissant, ou Ctrl+C puis Ctrl+V).</p>`,
        buttons: [{ label: 'Annuler' }, { label: 'Copier plutôt', run: () => { setTimeout(() => moveItems(ns, dest, true, opts), 0); } }, { label: 'Déplacer', primary: true, run: () => { setTimeout(() => moveItems(ns, dest, false, { ...opts, confirmed: true }), 0); } }] });
    }
    const clashOf = n => kids(dest).find(k => k.id !== n.id && sameName(k.name, n.name));
    if (!opts.conflict) {
      const clash = ns.filter(n => clashOf(n));
      if (clash.length) return conflictDialog(clash.map(n => n.name), dest, c => moveItems(ns, dest, copy, { ...opts, confirmed: true, conflict: c }));
    }
    if (opts.conflict === 'skip') { ns = ns.filter(n => !clashOf(n)); if (!ns.length) return toast('Rien à faire : tous les éléments existaient déjà'); }
    const replaced = [];
    const topName = n => { const ex = clashOf(n); if (!ex) return uniqueName(dest, n.name, n.id); if (opts.conflict === 'replace') { ex.trashed = { at: now(), by: ME }; replaced.push(ex); return n.name; } return uniqueName(dest, n.name, n.id); };
    const replMsg = () => replaced.length ? ` (${replaced.length} remplacé${replaced.length > 1 ? 's' : ''} : ${replaced.length > 1 ? 'les anciens sont' : "l'ancien est"} dans la corbeille)` : '';
    if (copy) {
      const created = [];
      const clone = (n, parent, top) => { const c = { ...JSON.parse(JSON.stringify(n)), id: 'x' + (++seqN) + Math.random().toString(36).slice(2, 6), parent, name: top ? topName(n) : n.name, mtime: now(), fav: false, shared: null, log: [], ai: false }; N[c.id] = c; created.push(c.id); if (isFolder(n)) kids(n.id).forEach(k => clone(k, c.id, false)); };
      ns.forEach(n => clone(n, dest, true));
      done('Copie', () => { created.forEach(id => delete N[id]); replaced.forEach(x => { x.trashed = null; }); }, `${ns.length > 1 ? plural(ns.length, 'élément copié', 'éléments copiés') : `« ${ns[0].name} » copié`} dans ${N[dest].name}${replMsg()}`);
    } else {
      const prev = ns.map(n => ({ n, parent: n.parent, name: n.name }));
      ns.forEach(n => { const nm = topName(n); n.parent = dest; n.name = nm; logAct(n, `a déplacé vers ${N[dest].name}`); });
      if (S.clip && S.clip.mode === 'cut' && ns.every(n => S.clip.ids.includes(n.id))) S.clip = null;
      done('Déplacement', () => { prev.forEach(p => { p.n.parent = p.parent; p.n.name = p.name; }); replaced.forEach(x => { x.trashed = null; }); }, `${ns.length > 1 ? plural(ns.length, 'élément déplacé', 'éléments déplacés') : `« ${ns[0].name} » déplacé`} vers ${N[dest].name}${replMsg()}`);
    }
  }
  // Uploads (drop from the desktop, pasted files): entries = [{ name, size, kind, kids }]
  function uploadEntries(dest, entries, opts = {}) {
    if (!dest || !canWrite(dest)) return toast('Ouvrez un dossier où vous pouvez écrire pour y téléverser');
    if (!entries.length) return;
    const clashOf = e => kids(dest).find(k => sameName(k.name, e.name));
    if (!opts.conflict) { const clash = entries.filter(clashOf); if (clash.length) return conflictDialog(clash.map(e => e.name), dest, c => uploadEntries(dest, entries, { conflict: c })); }
    let list = opts.conflict === 'skip' ? entries.filter(e => !clashOf(e)) : entries;
    if (!list.length) return toast('Rien à téléverser : tous les éléments existaient déjà');
    const replaced = [];
    if (opts.conflict === 'replace') list.forEach(e => { const ex = clashOf(e); if (ex) { ex.trashed = { at: now(), by: ME }; replaced.push(ex); } });
    const created = []; let nfiles = 0;
    const mk = (parent, e) => { const size = e.size || 1000; const n = newNode(parent, e.name, e.kind, e.kind === 'file' ? { size, versions: [{ id: 'v0', at: now(), by: ME, label: null, src: 0, size }] } : {}); if (e.kind === 'file') { nfiles++; if (!n.name.includes('.')) n.ext = 'txt'; } created.push(n.id); (e.kids || []).forEach(k => mk(n.id, k)); return n; };
    const tops = list.map(e => mk(dest, e));
    const t = ft(); if (t && t.loc === dest) { t.sel = tops.map(n => n.id); t.focus = tops[0].id; t.implicitSel = false; }
    done('Téléversement', () => { created.forEach(id => delete N[id]); replaced.forEach(x => { x.trashed = null; }); },
      `${list.length > 1 ? plural(list.length, 'élément téléversé', 'éléments téléversés') : `« ${list[0].name} » téléversé`}${nfiles > list.length ? ` (${plural(nfiles, 'fichier')})` : ''} dans ${N[dest].name}${replaced.length ? ` (${replaced.length} remplacé${replaced.length > 1 ? 's' : ''}, dans la corbeille)` : ''} · simulé`);
  }
  async function readDrop(dt) {
    const entries = Array.from(dt.items || []).filter(i => i.kind === 'file').map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const files = Array.from(dt.files || []);
    if (!entries.length) return files.map(f => ({ name: f.name, size: f.size, kind: 'file' }));
    const conv = async (en, depth) => {
      if (en.isFile) { const f = await new Promise(r => en.file(r, () => r(null))); return { name: en.name, size: f ? f.size : 0, kind: 'file' }; }
      const reader = en.createReader(); let got = [];
      if (depth < 5) for (;;) { const batch = await new Promise(r => reader.readEntries(r, () => r([]))); if (!batch.length || got.length > 300) break; got = got.concat(batch); }
      return { name: en.name, kind: 'folder', kids: await Promise.all(got.map(x => conv(x, depth + 1))) };
    };
    return Promise.all(entries.map(e => conv(e, 0)));
  }
  function clip(mode) { const ts = targets(ft()); if (!ts.length) return; S.clip = { mode, ids: ts.map(n => n.id) }; renderAll(); toast(`${plural(ts.length, 'élément')} ${mode === 'copy' ? 'copié' + (ts.length > 1 ? 's' : '') : 'coupé' + (ts.length > 1 ? 's' : '')} : Ctrl+V pour coller (${ts.length > 1 ? 'les liens sont aussi copiés' : 'le lien est aussi copié'} pour les autres applications)`); announce(`${plural(ts.length, 'élément')} dans le presse-papiers`); }
  const linkOf = n => `https://ben-drive.twake.app/#/${encodeURI(pathStr(n.id))}`;
  function paste(t) {
    if (!S.clip) return toast('Le presse-papiers est vide');
    const dest = t.focus && isFolder(N[t.focus]) && t.sel.length === 1 && t.sel[0] === t.focus ? t.focus : t.loc;
    const ns = S.clip.ids.map(id => N[id]).filter(Boolean); if (!ns.length) { S.clip = null; renderAll(); return toast('Les éléments du presse-papiers n\'existent plus'); }
    moveItems(ns, dest, S.clip.mode === 'copy');
  }
  function toOther(copy) { const t = ft(); const o = otherFilesTab(t); if (!o) return toast('Ouvrez un second panneau (Ctrl+\\) pour copier ou déplacer vers lui'); moveItems(targets(t), o.loc, copy); }
  function toggleFav(ns) { if (!ns.length) return; const v = !ns[0].fav; ns.forEach(n => { n.fav = v; }); invalidate(); renderAll(); save(); toast(v ? `Ajouté aux favoris` : 'Retiré des favoris'); announce(v ? 'Ajouté aux favoris' : 'Retiré des favoris'); }
  function copyLink(n) { const url = `https://ben-drive.twake.app/#/${encodeURI(pathStr(n.id))}`; try { navigator.clipboard.writeText(url); } catch (e) { /* ignore */ } toast('Lien copié : ' + url); }
  function setView(t, v) { t.view = v; invalidate(); ensureFocus(t); renderAll(); announce('Affichage ' + VIEWS.find(x => x[0] === v)[1]); }
  function setSort(t, key) { if (t.sort.key === key) t.sort.dir *= -1; else t.sort = { key, dir: key === 'mtime' || key === 'size' ? -1 : 1 }; invalidate(); renderAll(); announce(`Tri par ${SORTS.find(s => s[0] === key)?.[1] || key}, ${t.sort.dir > 0 ? 'croissant' : 'décroissant'}`); }
  function zoom(t, d) { const z = d === 0 ? set('zoomDefault') : clamp(+(zoomOf(t) + d).toFixed(2), 0.6, 2); t.zoom[t.view] = z; refresh(t); renderToolbarZoom(t); toast(`Zoom ${Math.round(z * 100)} %`, { short: true }); }
  function setSetting(id, v) {
    if (id === 'preset') return applyPreset(v);
    S.settings[id] = v; COMBOS = comboMap(); invalidate(); renderAll(); save();
  }

  // ------------------------------------------------------------------ panels
  function togglePanel(kind) {
    if (kind === 'ai' && !set('aiEnabled')) return toast('L\'assistant est désactivé dans la configuration');
    const ex = Object.values(S.tabs).find(t => t.kind === kind);
    if (ex) {
      const g = groupOfTab(ex.id);
      if (g && g.active !== ex.id) { g.active = ex.id; S.activeGroup = g.id; renderAll(); return; }
      detachTab(ex.id); delete S.tabs[ex.id]; normalize(); renderAll(); focusList(ft()); return;
    }
    const id = auxTab(kind);
    if (kind === 'ai') {
      const pos = set('aiPosition');
      if (pos === 'tab') { const g = findGroup(S.activeGroup); g.tabs.push(id); g.active = id; }
      else dockRoot(id, pos, pos === 'bottom' ? 0.35 : 0.27);
      renderAll(); setTimeout(() => $('.dw-ai-in')?.focus(), 30); return;
    }
    const fg = groupOfTab(ft().id);
    const other = Object.values(S.tabs).find(t => (t.kind === 'details' || t.kind === 'preview') && t.id !== id && groupOfTab(t.id));
    if (other) dockTab(id, groupOfTab(other.id).id, 'bottom');
    else dockTab(id, fg.id, 'right', 0.3);
    S.activeGroup = fg.id; renderAll();
  }
  function showDetails(sub) {
    S.detailsTab = sub;
    if (!Object.values(S.tabs).some(t => t.kind === 'details')) togglePanel('details');
    else { const d = Object.values(S.tabs).find(t => t.kind === 'details'); const g = groupOfTab(d.id); g.active = d.id; renderAll(); }
  }
  function splitActive(side) {
    const t = ft(); const g = groupOfTab(t.id);
    const nt = newFilesTab(t.loc, { view: t.view });
    dockTab(nt, g.id, side); S.lastFilesTab = nt; renderAll(); focusList(S.tabs[nt]);
    announce(side === 'right' ? 'Panneau ouvert à droite' : 'Panneau ouvert en bas');
  }
  function cyclePane(d) {
    const gs = groups(); const i = gs.findIndex(g => g.id === S.activeGroup);
    const g = gs[(i + d + gs.length) % gs.length]; S.activeGroup = g.id; if (S.tabs[g.active].kind === 'files') S.lastFilesTab = g.active;
    renderAll(); const t = S.tabs[g.active];
    if (t.kind === 'files') focusList(t); else $(`[data-group="${g.id}"] .dw-tabbody button, [data-group="${g.id}"] .dw-tabbody textarea`)?.focus();
    announce('Panneau ' + tabTitle(t));
  }
  function newTab() { const g = findGroup(S.activeGroup); const t = ft(); const id = newFilesTab(t ? t.loc : 'my', { view: t ? t.view : set('defaultView') }); g.tabs.push(id); g.active = id; S.lastFilesTab = id; renderAll(); focusList(S.tabs[id]); }
  function closeTab(tid) {
    if (!tid) return; const t = S.tabs[tid];
    if (t.kind === 'files' && Object.values(S.tabs).filter(x => x.kind === 'files').length === 1) return toast('Le dernier onglet de dossiers ne peut pas être fermé');
    detachTab(tid); delete S.tabs[tid]; normalize(); renderAll(); focusList(ft());
  }
  function cycleTab(d) { const g = findGroup(S.activeGroup); const i = g.tabs.indexOf(g.active); g.active = g.tabs[(i + d + g.tabs.length) % g.tabs.length]; if (S.tabs[g.active].kind === 'files') S.lastFilesTab = g.active; renderAll(); focusList(ft()); }
  function activateTabN(n) { const g = findGroup(S.activeGroup); if (g.tabs[n]) { g.active = g.tabs[n]; if (S.tabs[g.active].kind === 'files') S.lastFilesTab = g.active; renderAll(); focusList(ft()); } }
  function tabTitle(t) { return t.kind === 'files' ? locName(t.loc) : { details: 'Détails', preview: 'Aperçu', ai: 'Assistant' }[t.kind]; }
  function tabIcon(t) { return t.kind === 'files' ? (isVirtual(t.loc) ? VLOC[t.loc][1] : t.loc === 'my' ? 'dw-home' : t.loc.startsWith('team-') ? 'users' : 'folder') : { details: 'info', preview: 'eye', ai: 'sparkle' }[t.kind]; }

  // ------------------------------------------------------------------ runtime UI state
  const UI = { menus: [], modal: null, renaming: null, capture: null, typeBuf: '', typeT: null, announces: [] };

  // ================================================================== RENDER
  const root = document.getElementById('dw');
  function renderAll() {
    invalidate();
    Object.values(S.tabs).forEach(t => t.kind === 'files' && ensureFocus(t));
    const keep = captureFocus(), scrolls = {};
    $$('.dw-listwrap', root).forEach(el => { scrolls[el.id] = [el.scrollTop, el.scrollLeft]; });
    const st = S.settings;
    root.className = 'dw' + (S.sidebar ? '' : ' noside') + (st.a11y ? ' a11y cbx labels' : '') + (st.alwaysCheckbox ? ' cbx' : '') + (st.textLabels ? ' labels' : '') +
      (st.contrast ? ' hc' : '') + (st.reduceMotion || st.a11y ? ' rm' : '') + (groups().length > 1 ? ' multi' : '');
    $('#dw-head').innerHTML = renderHead();
    $('#dw-side').innerHTML = renderSide();
    $('#dw-ws').innerHTML = renderNode(S.layout);
    renderStatus();
    Object.entries(scrolls).forEach(([id, [y, x]]) => { const el = document.getElementById(id); if (el) { el.scrollTop = y; el.scrollLeft = x; } });
    Object.values(S.tabs).forEach(t => t.kind === 'files' && scrollFocus(t));
    restoreFocus(keep);
    updateHash(); save();
  }
  function refresh(t) {
    // re-render only the list area of a files tab (+ panels that follow it, + status)
    if (!t) return; delete t._rows; ensureFocus(t);
    const lw = document.getElementById('lw-' + t.id);
    if (lw) { const y = lw.scrollTop; const had = document.activeElement && document.activeElement.closest && document.activeElement.closest('#lw-' + t.id); lw.innerHTML = renderView(t); lw.scrollTop = y; const sb = document.getElementById('sb-' + t.id); if (sb) sb.outerHTML = renderSelbar(t); const fc = document.getElementById('fc-' + t.id); if (fc) fc.textContent = filterCount(t); if (had && !UI.renaming) focusList(t); scrollFocus(t); }
    S.lastFilesTab = t.id;
    renderAux(); renderStatus(); save();
  }
  // update selection/focus classes in place (keeps the DOM nodes, so a drag can start from them)
  function softRefresh(t) {
    const ls = document.getElementById('ls-' + t.id); if (!ls) return refresh(t);
    $$('[data-id]', ls).forEach(el => {
      const id = el.dataset.id;
      const on = t.sel.includes(id); el.classList.toggle('sel', on); el.classList.toggle('focus', t.focus === id);
      if (el.hasAttribute('aria-selected')) el.setAttribute('aria-selected', on);
      const cb = el.querySelector('[data-cb]'); if (cb) cb.checked = on;
    });
    if (t.focus) ls.setAttribute('aria-activedescendant', `r-${t.id}-${t.focus}`);
    const sb = document.getElementById('sb-' + t.id); if (sb) sb.outerHTML = renderSelbar(t);
    S.lastFilesTab = t.id; renderAux(); renderStatus(); save();
  }
  function renderAux() {
    Object.values(S.tabs).forEach(t => {
      if (t.kind !== 'details' && t.kind !== 'preview') return;
      const el = document.getElementById('aux-' + t.id); if (!el) return;
      const y = el.querySelector('.dw-aux-b')?.scrollTop || 0;
      el.outerHTML = t.kind === 'details' ? renderDetails(t) : renderPreview(t);
      const b = document.querySelector(`#aux-${t.id} .dw-aux-b`); if (b) b.scrollTop = y;
    });
    const ctx = $('.dw-ai-ctx'); if (ctx) ctx.innerHTML = aiCtxHTML();
  }
  function captureFocus() {
    const a = document.activeElement;
    if (!a || a === document.body || !root.contains(a)) return { kind: 'list' };
    if (a.classList.contains('dw-filter-in')) return { kind: 'filter', tab: a.dataset.tab, pos: a.selectionStart };
    if (a.classList.contains('dw-ai-in')) return { kind: 'sel', sel: '.dw-ai-in' };
    if (a.closest('.dw-view')) return { kind: 'list' };
    if (a.id) return { kind: 'id', id: a.id };
    if (a.dataset && a.dataset.act) return { kind: 'sel', sel: `[data-act="${a.dataset.act}"]` + (a.dataset.v ? `[data-v="${a.dataset.v}"]` : '') };
    return { kind: 'list' };
  }
  function restoreFocus(k) {
    if (UI.modal || UI.menus.length) return;
    if (k.kind === 'filter') { const el = $(`.dw-filter-in[data-tab="${k.tab}"]`); if (el) { el.focus(); el.setSelectionRange(k.pos, k.pos); return; } }
    if (k.kind === 'id') { const el = document.getElementById(k.id); if (el) return el.focus(); }
    if (k.kind === 'sel') { const el = $(k.sel, root); if (el) return el.focus(); }
    focusList(ft());
  }
  function deferFocus(t) { setTimeout(() => { const a = document.activeElement; if (!UI.modal && !UI.menus.length && !UI.renaming && (!a || a === document.body || !document.contains(a))) focusList(t); }, 0); }
  function focusList(t) { if (!t) return; const el = document.getElementById('ls-' + t.id); if (el) el.focus({ preventScroll: true }); }
  function scrollInto(el, box, pad = 0) {
    if (!el || !box) return; const b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.top < b.top + pad) box.scrollTop -= b.top + pad - r.top; else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
  }
  function scrollFocus(t) {
    const el = document.getElementById(`r-${t.id}-${t.focus}`); if (!el) return;
    const col = el.closest('.dw-col');
    if (col) { scrollInto(el, col); const cols = col.closest('.dw-cols'); if (cols) { const a = col.getBoundingClientRect(), c = cols.getBoundingClientRect(); if (a.right > c.right) cols.scrollLeft += a.right - c.right + 290; } return; }
    const lw = document.getElementById('lw-' + t.id); const head = lw && lw.querySelector('.dw-hrow');
    scrollInto(el, lw, head ? head.offsetHeight : 0);
  }

  // ---------------- header
  function renderHead() {
    const preset = presetOptions().find(o => o[0] === set('preset'));
    return `<button class="ib" data-act="sidebar" title="Barre latérale (${keyLabel('view.sidebar')})" aria-label="Afficher ou masquer la barre latérale" aria-pressed="${S.sidebar}">${ico('sidebar')}</button>
      <span class="dw-brand"><span class="logo">${ico('logo')}</span><b>Twake</b> Drive</span>
      <button class="dw-omni" data-act="palette" aria-label="Palette de commandes">${ico('search')}<span>Rechercher une commande, un dossier… ou <b>?</b> pour l'assistant</span>${kbd(keysOf('tool.palette')[0] || '')}</button>
      <span class="grow"></span>
      <button class="dw-hbtn" data-act="preset-menu" aria-haspopup="menu">${ico('layers')}<span>Disposition : <b>${esc(preset ? preset[1] : '?')}</b></span>${ico('chev-d')}</button>
      ${set('aiEnabled') ? `<button class="dw-hbtn ai ${Object.values(S.tabs).some(t => t.kind === 'ai') ? 'on' : ''}" data-act="ai" title="Assistant IA (${keyLabel('tool.ai')})">${ico('sparkle')}<span>Assistant</span></button>` : ''}
      <button class="ib" data-act="settings" title="Configuration (${keyLabel('tool.settings')})" aria-label="Configuration">${ico('gear')}<span class="lbl">Configuration</span></button>
      <button class="ib" data-act="help" title="Raccourcis clavier (?)" aria-label="Raccourcis clavier">${ico('dw-keyboard')}<span class="lbl">Raccourcis</span></button>
      <span class="avatar av-ben" title="Ben">B</span>`;
  }

  // ---------------- sidebar
  function renderSide() {
    const t = ft(); const cur = t ? t.loc : null; const curRoot = t && N[t.loc] ? rootOf(N[t.loc]).id : null;
    const item = (loc, label, icon, extra = '', lvl = 0, twisty = '') => {
      const on = cur === loc;
      return `<div class="dw-si${on ? ' on' : ''}${lvl ? ' sub' : ''}" style="--lvl:${lvl}" data-drop="${canWrite(loc) ? loc : ''}">${twisty}<button data-nav="${loc}" ${on ? 'aria-current="page"' : ''}>${ico(icon)}<span>${esc(label)}</span>${extra}</button></div>`;
    };
    const tree = (pid, lvl) => kids(pid).filter(isFolder).sort((a, b) => collator().compare(a.name, b.name)).map(f => {
      const hasKids = kids(f.id).some(isFolder), open = S.sideExpanded.includes(f.id);
      const tw = `<button class="tw" data-sidetw="${f.id}" tabindex="-1" aria-label="${open ? 'Replier' : 'Déplier'}" ${hasKids ? '' : 'style="visibility:hidden"'}>${ico(open ? 'chev-d' : 'chev')}</button>`;
      return item(f.id, f.name, 'folder', '', lvl, tw) + (open ? tree(f.id, lvl + 1) : '');
    }).join('');
    const favs = all().filter(n => n.fav && isFolder(n) && alive(n));
    const trashN = all().filter(n => n.trashed && !ancestorTrashed(n)).length;
    return `<button class="dw-new" data-act="new-menu" aria-haspopup="menu">${ico('plus')}<span>Nouveau</span></button>
      <nav class="dw-nav" aria-label="Emplacements">
        ${item('my', 'Mon Drive', 'dw-home', curRoot === 'my' && cur !== 'my' ? '<i class="dot"></i>' : '')}
        ${set('sideTree') ? `<div class="dw-stree">${tree('my', 1)}</div>` : ''}
        ${item('v:recent', 'Récents', 'dw-clock')}
        ${item('v:fav', 'Favoris', 'dw-star')}
        ${favs.map(f => item(f.id, f.name, 'folder', '', 1)).join('')}
        <div class="dw-sh">Partages</div>
        ${item('shared', 'Partagés avec moi', 'users')}
        ${item('v:sharedout', 'Partagés par moi', 'share')}
        <div class="dw-sh">Drives d'équipe</div>
        ${item('team-produit', 'Équipe Produit', 'users')}
        ${item('team-direction', 'Direction', 'users')}
        <div class="dw-sh"></div>
        ${item('v:trash', 'Corbeille', 'trash', trashN ? `<span class="cnt">${trashN}</span>` : '')}
      </nav>
      <div class="grow"></div>
      <div class="dw-quota"><div class="progress"><i style="width:38%"></i></div><span>38,2 Go utilisés sur 100 Go</span></div>`;
  }

  // ---------------- layout
  function renderNode(n) {
    if (n.t === 'group') return renderGroup(n);
    return `<div class="dw-split dir-${n.dir}" data-split="${n.id}">${n.kids.map((k, i) => (i ? `<div class="dw-gutter dir-${n.dir}" data-gsplit="${n.id}" data-i="${i}" role="separator" aria-orientation="${n.dir === 'row' ? 'vertical' : 'horizontal'}"></div>` : '') +
      `<div class="dw-cell" style="flex:${n.sizes[i]} 1 0">${renderNode(k)}</div>`).join('')}</div>`;
  }
  function renderGroup(g) {
    const t = S.tabs[g.active];
    const hide = g.tabs.length === 1 && set('hideSingleTab') && t.kind === 'files';
    return `<section class="dw-group${g.id === S.activeGroup ? ' active' : ''}" data-group="${g.id}" aria-label="Panneau ${esc(tabTitle(t))}">
      <div class="dw-tabs${hide ? ' hidden' : ''}" role="tablist">${g.tabs.map(id => { const x = S.tabs[id]; const on = id === g.active;
        return `<div class="dw-tab${on ? ' on' : ''} k-${x.kind}" role="tab" aria-selected="${on}" draggable="true" data-tab="${id}" title="${esc(x.kind === 'files' && N[x.loc] ? pathStr(x.loc) : tabTitle(x))} — glisser pour déplacer">${ico(tabIcon(x))}<span>${esc(tabTitle(x))}</span><button class="x" data-closetab="${id}" aria-label="Fermer l'onglet" tabindex="-1">${ico('x')}</button></div>`; }).join('')}
        <button class="dw-tab-add" data-act="tab-new" title="Nouvel onglet (${keyLabel('tab.new')})" aria-label="Nouvel onglet">${ico('plus')}</button><span class="grow"></span>
        <button class="dw-tab-add" data-act="group-menu" data-g="${g.id}" title="Panneau : diviser, déplacer…" aria-label="Menu du panneau">${ico('more')}</button></div>
      <div class="dw-tabbody">${renderTabBody(t)}</div></section>`;
  }
  function renderTabBody(t) {
    if (t.kind === 'files') return renderFiles(t);
    if (t.kind === 'details') return renderDetails(t);
    if (t.kind === 'preview') return renderPreview(t);
    if (t.kind === 'ai') return renderAI(t);
    return '';
  }

  // ---------------- files tab
  function filterCount(t) { if (!t.filter) return ''; const r = rows(t).length; const tot = t.view === 'tree' || t.recursive ? null : baseItems(t).length; return tot ? `${r} sur ${tot}` : `${r}`; }
  function renderFiles(t) {
    const full = set('toolbar') === 'full';
    const trash = t.loc === 'v:trash';
    const zoomPct = Math.round(zoomOf(t) * 100);
    return `<div class="dw-files" data-tab="${t.id}">
      <div class="dw-tb ${full ? 'full' : 'simple'}">
        ${full ? `<button class="ib" data-act="back" title="Précédent (${keyLabel('nav.back')})" aria-label="Précédent" ${t.hist.length ? '' : 'disabled'}>${ico('back')}</button>
        <button class="ib" data-act="fwd" title="Suivant (${keyLabel('nav.fwd')})" aria-label="Suivant" ${t.fut.length ? '' : 'disabled'}>${ico('fwd')}</button>` : ''}
        <button class="ib" data-act="up" title="Dossier parent (${keyLabel('nav.parent')})" aria-label="Dossier parent" ${N[t.loc] && N[t.loc].parent ? '' : 'disabled'}>${ico('up')}</button>
        <nav class="dw-bc" aria-label="Fil d'Ariane" data-tab="${t.id}">${renderCrumbs(t)}</nav>
        <div class="dw-filter${t.filter ? ' has' : ''}" role="search">${ico('dw-filter')}
          <input class="dw-filter-in" data-tab="${t.id}" value="${esc(t.filter)}" placeholder="Filtrer…" title="Tapez au clavier dans la liste pour filtrer" aria-label="Filtrer le contenu du dossier" aria-describedby="fc-${t.id}" spellcheck="false">
          <span class="fc" id="fc-${t.id}" aria-live="polite">${filterCount(t)}</span>
          <button class="rec${t.recursive ? ' on' : ''}" data-act="rec" aria-pressed="${t.recursive}" title="Inclure les sous-dossiers (${keyLabel('nav.toggleRec')})">${ico('dw-tree')}<span class="lbl2">sous-dossiers</span></button>
          ${t.filter ? `<button class="clr" data-act="clear-filter" aria-label="Vider le filtre">${ico('x')}</button>` : ''}
        </div>
        ${full ? `<div class="dw-seg" role="radiogroup" aria-label="Mode d'affichage">${VIEWS.map(([v, l, i]) => `<button role="radio" aria-checked="${t.view === v}" class="${t.view === v ? 'on' : ''}" data-act="view" data-v="${v}" title="${l} (${keyLabel('view.' + v)})">${ico(i)}<span class="lbl">${l}</span></button>`).join('')}</div>
        <label class="dw-zoom" title="Zoom (Ctrl+= / Ctrl+-)">${ico('search')}<input type="range" min="0.6" max="2" step="0.05" value="${zoomOf(t)}" data-zoom="${t.id}" aria-label="Zoom"><span id="zv-${t.id}">${zoomPct}%</span></label>` :
        `<button class="ib" data-act="view-quick" title="${t.view === 'list' ? 'Vignettes' : 'Liste'}" aria-label="Basculer liste / vignettes">${ico(t.view === 'list' ? 'dw-thumbs' : 'dw-list')}</button>`}
        <button class="ib" data-act="view-menu" title="Affichage, tri, panneaux" aria-haspopup="menu" aria-label="Options d'affichage">${ico('dw-sliders')}<span class="lbl">Affichage</span></button>
      </div>
      ${trash ? renderTrashBar(t) : ''}
      ${renderSelbar(t)}
      ${renderClipbar(t)}
      <div class="dw-listwrap" id="lw-${t.id}" data-drop="${canWrite(t.loc) ? t.loc : ''}">${renderView(t)}</div></div>`;
  }
  function renderToolbarZoom(t) { const z = $(`[data-zoom="${t.id}"]`); if (z) { z.value = zoomOf(t); $('#zv-' + t.id).textContent = Math.round(zoomOf(t) * 100) + '%'; } }
  function renderTrashBar(t) {
    const drives = [['my', 'Mon Drive'], ['team-produit', 'Équipe Produit'], ['team-direction', 'Direction']];
    return `<div class="dw-trashbar"><span class="muted">Corbeille de</span> ${drives.map(([id, l]) => `<button class="chip${t.trashDrive === id ? ' on' : ''}" data-act="trash-drive" data-v="${id}">${l}</button>`).join('')}
      <span class="grow"></span><span class="muted small">${ico('info')} Les éléments sont supprimés définitivement au bout de 30 jours.</span>
      <button class="btn sm danger" data-act="trash-empty">Vider la corbeille</button></div>`;
  }
  function renderSelbar(t) {
    if (!t.sel.length) return `<div id="sb-${t.id}" hidden></div>`;
    const ns = t.sel.map(id => N[id]).filter(Boolean); const size = ns.reduce((a, n) => a + (isFolder(n) ? 0 : n.size), 0);
    const b = (act, icon, label, cls = '') => `<button class="sbb ${cls}" data-act="${act}">${ico(icon)}<span>${label}</span></button>`;
    const acts = t.loc === 'v:trash'
      ? b('restore', 'dw-restore', 'Restaurer') + b('restore-to', 'dw-move', 'Restaurer vers…') + b('destroy', 'trash', 'Supprimer définitivement', 'danger')
      : b('share', 'share', 'Partager') + b('download', 'download', 'Télécharger') + b('move-to', 'dw-move', 'Déplacer vers…') + (ns.length === 1 ? b('rename', 'edit', 'Renommer') : '') + b('trash', 'trash', 'Corbeille', 'danger') + b('ask-ai', 'sparkle', 'Assistant', 'ai');
    return `<div class="dw-selbar" id="sb-${t.id}" role="toolbar" aria-label="Actions sur la sélection"><b>${plural(ns.length, 'sélectionné', 'sélectionnés')}</b>${size ? `<span class="muted">${fmtSize(size)}</span>` : ''}<span class="sep"></span>${acts}<span class="grow"></span><button class="ib" data-act="sel-clear" aria-label="Vider la sélection" title="Vider la sélection (Échap)">${ico('x')}</button></div>`;
  }
  function renderClipbar(t) {
    if (!S.clip || !canWrite(t.loc)) return '';
    const ns = S.clip.ids.map(id => N[id]).filter(Boolean); if (!ns.length) return '';
    const cutm = S.clip.mode === 'cut';
    return `<div class="dw-clipbar" role="status">${ico(cutm ? 'dw-cut' : 'dw-copy')}<span><b>${plural(ns.length, 'élément')}</b> ${cutm ? (ns.length > 1 ? 'coupés' : 'coupé') : (ns.length > 1 ? 'copiés' : 'copié')} : ${esc(ns.slice(0, 3).map(n => n.name).join(', '))}${ns.length > 3 ? '…' : ''}</span><span class="grow"></span>
      <button class="btn sm primary" data-act="paste-here">${ico('dw-paste')}${cutm ? 'Déplacer ici' : 'Coller ici'} <kbd>${esc(keyLabel('file.paste'))}</kbd></button><button class="ib" data-act="clip-clear" aria-label="Vider le presse-papiers" title="Vider le presse-papiers">${ico('x')}</button></div>`;
  }
  function renderCrumbs(t) {
    if (isVirtual(t.loc)) return `<span class="dw-crumb last"><button data-nav="${t.loc}">${ico(VLOC[t.loc][1])}<span>${VLOC[t.loc][0]}</span></button></span><span class="dw-bc-fill" data-act="edit-path" title="Cliquer pour saisir un chemin (Ctrl+L)"></span>`;
    let path = ancestors(t.loc); let hidden = [];
    if (path.length > 4) { hidden = path.slice(1, path.length - 2); path = [path[0], null, ...path.slice(-2)]; }
    return path.map((n, i) => {
      if (!n) return `<span class="dw-crumb"><button data-crumbmore="${hidden.map(h => h.id).join(',')}" aria-label="Dossiers masqués : ${esc(hidden.map(h => h.name).join(', '))}">…</button><span class="cs">${ico('chev')}</span></span>`;
      const last = i === path.length - 1; const hasSub = kids(n.id).some(isFolder);
      const icon = n.root ? (n.id === 'my' ? ico('dw-home') : n.id === 'shared' ? ico('users') : ico('users')) : '';
      return `<span class="dw-crumb${last ? ' last' : ''}" data-drop="${canWrite(n.id) ? n.id : ''}"><button data-nav="${n.id}" ${last ? 'aria-current="location"' : ''}>${icon}<span>${esc(n.name)}</span></button>${hasSub || !last ? `<button class="chev" data-crumbmenu="${n.id}" aria-label="Sous-dossiers de ${esc(n.name)}" aria-haspopup="menu">${ico('chev')}</button>` : ''}</span>`;
    }).join('') + `<span class="dw-bc-fill" data-act="edit-path" title="Cliquer pour saisir un chemin (Ctrl+L)"></span>`;
  }
  // ---------------- views
  function hl(name, m) {
    if (!m || m.i === undefined) return esc(name);
    return esc(name.slice(0, m.i)) + '<mark>' + esc(name.slice(m.i, m.i + m.len)) + '</mark>' + esc(name.slice(m.i + m.len));
  }
  function dispName(n) { return set('showExt') || isFolder(n) ? n.name : n.name.replace(/\.[^.]+$/, ''); }
  function fileIcon(n, cls = '') {
    if (isFolder(n)) return `<span class="fi folder ${cls}${n.shared ? ' shr' : ''}">${ico('folder')}${n.shared ? `<i class="fsh">${ico('users')}</i>` : ''}</span>`;
    const ty = typeOf(n); return `<span class="fi ${ty.fi} ${cls}">${esc(ty.badge || '')}</span>`;
  }
  function badges(n) {
    let b = '';
    if (n.fav) b += `<span class="bd fav" title="Favori">${ico('dw-star-f')}</span>`;
    if (n.shared && n.shared.link) b += `<span class="bd" title="Lien public actif">${ico('dw-link')}</span>`;
    if (n.editing) b += `<span class="bd edit" title="${esc(n.editing)} modifie ce fichier"><i class="avatar av-alice">${n.editing[0]}</i>en cours</span>`;
    if (n.ai) b += `<span class="bd ai" title="Modifié par l'assistant">${ico('sparkle')}IA</span>`;
    if (S.clip && S.clip.mode === 'cut' && S.clip.ids.includes(n.id)) b += `<span class="bd" title="Coupé">${ico('dw-cut')}</span>`;
    return b ? `<span class="bds">${b}</span>` : '';
  }
  function shareText(n) {
    if (!n.shared) return n.owner !== ME ? `<span class="muted">${esc(n.owner)}</span>` : '';
    const m = n.shared.members.length;
    return `<span class="shr-t">${ico(n.shared.link ? 'dw-link' : 'users')}${n.shared.link ? 'Lien' + (m ? ' + ' + m : '') : plural(m, 'personne')}</span>`;
  }
  function renderView(t) {
    const r = rows(t);
    const z = zoomOf(t);
    if (!r.length) {
      const msg = t.filter ? `Aucun élément ne correspond à « ${esc(t.filter)} »${t.recursive ? '' : '. <button class="linkb" data-act="rec">Chercher aussi dans les sous-dossiers</button>'}`
        : t.loc === 'v:trash' ? 'La corbeille est vide.' : t.loc === 'v:fav' ? 'Aucun favori : Ctrl+D sur un élément pour l\'ajouter.' : 'Ce dossier est vide. Déposez des fichiers ici ou utilisez « Nouveau ».';
      return `<div class="dw-view dw-empty" id="ls-${t.id}" tabindex="0" style="--z:${z}">${ico(t.filter ? 'dw-filter' : 'folder', 'xl')}<p>${msg}</p></div>`;
    }
    const act = `aria-activedescendant="r-${t.id}-${t.focus}"`;
    const cls = n => `${t.sel.includes(n.id) ? ' sel' : ''}${t.focus === n.id ? ' focus' : ''}${n.ai ? ' ai' : ''}${S.clip && S.clip.mode === 'cut' && S.clip.ids.includes(n.id) ? ' cut' : ''}`;
    const cb = n => `<span class="cb"><input type="checkbox" tabindex="-1" data-cb="${n.id}" ${t.sel.includes(n.id) ? 'checked' : ''} aria-label="Sélectionner ${esc(n.name)}"></span>`;
    const label = `aria-label="Contenu de ${esc(locName(t.loc))}"`;
    if (t.view === 'icons' || t.view === 'thumbs') {
      return `<div class="dw-view dw-grid ${t.view}" id="ls-${t.id}" role="listbox" aria-multiselectable="true" tabindex="0" ${act} ${label} style="--z:${z}">${r.map(({ n, m, path }) =>
        `<div class="dw-card${cls(n)}" role="option" id="r-${t.id}-${n.id}" data-id="${n.id}" aria-selected="${t.sel.includes(n.id)}" draggable="true" ${isFolder(n) ? `data-drop="${n.id}"` : ''} title="${esc(n.name)}${path ? '\n' + esc(path) : ''}">
          ${cb(n)}<div class="thumb">${t.view === 'thumbs' && !isFolder(n) ? (DD.thumbHTML(n) || fileIcon(n, 'big')) : fileIcon(n, 'big')}</div>
          <div class="cname">${nameOrInput(t, n, m)}</div>${badges(n)}${path ? `<div class="cpath">${esc(path)}</div>` : ''}</div>`).join('')}</div>`;
    }
    if (t.view === 'columns' && !isVirtual(t.loc) && !(t.filter && t.recursive)) return renderColumns(t, r, z);
    // list / tree
    const trash = t.loc === 'v:trash';
    const cols = trash ? [['name', 'Nom'], ['from', 'Emplacement d\'origine'], ['deleted', 'Supprimé'], ['by', 'Par'], ['purge', 'Purge dans']]
      : [['name', 'Nom'], set('colModified') && ['mtime', 'Modifié'], set('colModBy') && ['modBy', 'Par'], set('colSize') && ['size', 'Taille'], set('colShare') && ['share', 'Partage']].filter(Boolean);
    const widths = { name: 'minmax(150px,1fr)', mtime: 'minmax(64px,130px)', modBy: 'minmax(48px,90px)', size: 'minmax(56px,90px)', share: 'minmax(56px,110px)', from: 'minmax(90px,.8fr)', deleted: 'minmax(64px,120px)', by: 'minmax(40px,80px)', purge: 'minmax(56px,90px)' };
    const OPT = ['modBy', 'share', 'by', 'purge'];
    const tpl = `34px ${cols.map(c => widths[c[0]]).join(' ')}`;
    const narrowW = { mtime: 'minmax(56px,88px)', size: 'minmax(50px,78px)', deleted: 'minmax(56px,88px)' };
    const tplN = `30px ${cols.filter(c => !OPT.includes(c[0])).map(c => narrowW[c[0]] || widths[c[0]]).join(' ')}`;
    const opt = k => OPT.includes(k) ? ' opt' : '';
    const sortable = { name: 'name', mtime: 'mtime', size: 'size', deleted: 'deleted' };
    const head = `<div class="dw-row dw-hrow" role="row"><span class="cb" role="columnheader"><input type="checkbox" tabindex="-1" data-cball="${t.id}" ${t.sel.length && t.sel.length === r.length ? 'checked' : ''} aria-label="Tout sélectionner"></span>${cols.map(([k, l]) => {
      const s = sortable[k]; const on = t.sort.key === s;
      return `<span class="c h-${k}${opt(k)}" role="columnheader" ${s ? `aria-sort="${on ? (t.sort.dir > 0 ? 'ascending' : 'descending') : 'none'}"` : ''}>${s ? `<button data-sort="${s}" tabindex="-1">${l}${on ? ico(t.sort.dir > 0 ? 'chev-d' : 'up', 'srt') : ''}</button>` : l}</span>`;
    }).join('')}</div>`;
    const tree = t.view === 'tree';
    const body = r.map(({ n, level, m, path }) => {
      const tw = tree ? (isFolder(n) ? `<button class="tw" data-tw="${n.id}" tabindex="-1" aria-hidden="true">${ico(t.expanded.includes(n.id) ? 'chev-d' : 'chev')}</button>` : '<span class="tw"></span>') : '';
      const renaming = UI.renaming && UI.renaming.tab === t.id && UI.renaming.id === n.id;
      const nameHTML = renaming ? `<input class="dw-rename" value="${esc(n.name)}" aria-label="Nouveau nom">` : `<span class="nmtxt">${hl(dispName(n), m)}</span>`;
      const cells = cols.map(([k]) => {
        if (k === 'name') return `<span class="c nm" role="gridcell" style="padding-left:${level * 20}px">${tw}${fileIcon(n)}<span class="nmw">${nameHTML}${path && !trash ? `<small class="path">${esc(path)}</small>` : ''}</span>${badges(n)}</span>`;
        if (k === 'mtime') return `<span class="c" role="gridcell">${fmtDate(n.mtime)}</span>`;
        if (k === 'modBy') return `<span class="c opt" role="gridcell">${esc(n.modBy === ME ? 'moi' : n.modBy)}</span>`;
        if (k === 'size') return `<span class="c num" role="gridcell">${isFolder(n) ? plural(kids(n.id).length, 'élément') : fmtSize(n.size)}</span>`;
        if (k === 'share') return `<span class="c opt" role="gridcell">${shareText(n)}</span>`;
        if (k === 'from') return `<span class="c" role="gridcell" title="${esc(pathStr(n.parent))}">${esc(path || pathStr(n.parent))}</span>`;
        if (k === 'deleted') return `<span class="c" role="gridcell">${fmtDate(n.trashed.at)}</span>`;
        if (k === 'by') return `<span class="c opt" role="gridcell">${esc(n.trashed.by === ME ? 'moi' : n.trashed.by)}</span>`;
        if (k === 'purge') { const d = Math.max(0, 30 - Math.floor((now() - n.trashed.at) / 864e5)); return `<span class="c opt ${d < 7 ? 'warn' : ''}" role="gridcell">${plural(d, 'jour')}</span>`; }
        return '';
      }).join('');
      return `<div class="dw-row${cls(n)}" role="row" id="r-${t.id}-${n.id}" data-id="${n.id}" aria-selected="${t.sel.includes(n.id)}" ${tree ? `aria-level="${level + 1}" ${isFolder(n) ? `aria-expanded="${t.expanded.includes(n.id)}"` : ''}` : ''} draggable="${!renaming}" ${isFolder(n) && !trash ? `data-drop="${n.id}"` : ''}>${cb(n)}${cells}</div>`;
    }).join('');
    return `<div class="dw-view dw-list" id="ls-${t.id}" role="${tree ? 'treegrid' : 'grid'}" aria-multiselectable="true" aria-rowcount="${r.length + 1}" tabindex="0" ${act} ${label} style="--z:${z};--cols:${tpl};--cols-n:${tplN}">${head}${body}</div>`;
  }
  function nameOrInput(t, n, m) {
    return UI.renaming && UI.renaming.tab === t.id && UI.renaming.id === n.id ? `<input class="dw-rename" value="${esc(n.name)}" aria-label="Nouveau nom">` : `<span class="nmtxt">${hl(dispName(n), m)}</span>`;
  }
  function renderColumns(t, r, z) {
    const path = ancestors(t.loc);
    const col = (folder, list, active, openId) => `<div class="dw-col${active ? ' act' : ''}" data-colfolder="${folder.id}">${list.map(x => {
      const n = x.n || x; const m = x.m;
      const c = active ? `${t.sel.includes(n.id) ? ' sel' : ''}${t.focus === n.id ? ' focus' : ''}${n.ai ? ' ai' : ''}` : (n.id === openId ? ' open' : '');
      return `<div class="dw-ci${c}" ${active ? `role="option" id="r-${t.id}-${n.id}" aria-selected="${t.sel.includes(n.id)}"` : ''} data-id="${n.id}" data-col="${folder.id}" draggable="true" ${isFolder(n) ? `data-drop="${n.id}"` : ''}>${active ? `<span class="cb"><input type="checkbox" tabindex="-1" data-cb="${n.id}" ${t.sel.includes(n.id) ? 'checked' : ''}></span>` : ''}${fileIcon(n)}${active ? nameOrInput(t, n, m) : `<span class="nmtxt">${hl(dispName(n), m)}</span>`}${badges(n)}${isFolder(n) ? `<span class="arr">${ico('chev')}</span>` : ''}</div>`;
    }).join('')}</div>`;
    let html = '';
    path.forEach((p, i) => {
      if (i === path.length - 1) return;
      html += col(p, sortList(kids(p.id), t), false, path[i + 1].id);
    });
    const listCol = `<div class="dw-view dw-colact" id="ls-${t.id}" role="listbox" aria-multiselectable="true" tabindex="0" aria-activedescendant="r-${t.id}-${t.focus}" aria-label="Contenu de ${esc(locName(t.loc))}">${col(N[t.loc], r, true)}</div>`;
    const f = N[t.focus];
    const prev = f ? `<div class="dw-col prev">${isFolder(f) ? `<div class="pv-kids">${sortList(kids(f.id), t).slice(0, 14).map(k => `<div class="dw-ci dim">${fileIcon(k)}<span class="nmtxt">${esc(k.name)}</span></div>`).join('') || '<p class="muted small">Dossier vide</p>'}</div>`
      : `<div class="pv-th">${DD.thumbHTML(f) || fileIcon(f, 'big')}</div><b>${esc(f.name)}</b><p class="muted small">${typeOf(f).label} · ${fmtSize(f.size)}<br>Modifié ${fmtDate(f.mtime, true)} par ${esc(f.modBy === ME ? 'moi' : f.modBy)}</p>`}</div>` : '';
    return `<div class="dw-cols" style="--z:${z}">${html}${listCol}${prev}</div>`;
  }

  // ---------------- details / preview panels
  function auxTarget() {
    const t = S.tabs[S.lastFilesTab]; if (!t) return null;
    const id = set('detailsFollow') ? (t.focus || t.loc) : (t.sel[0] || t.loc);
    return N[id] || null;
  }
  function renderDetails(tab) {
    const n = auxTarget();
    const sub = S.detailsTab;
    const tabs = [['info', 'Infos'], ['versions', 'Versions'], ['activity', 'Activité'], ['share', 'Partage']];
    if (!n) return `<div class="dw-aux" id="aux-${tab.id}"><div class="dw-aux-b muted">Aucun élément.</div></div>`;
    let body = '';
    if (sub === 'info') {
      const loc = n.parent ? `<button class="linkb" data-nav="${n.parent}">${esc(pathStr(n.parent))}</button>` : '—';
      body = `<div class="dw-dthumb">${isFolder(n) ? fileIcon(n, 'big') : (DD.thumbHTML(n) || fileIcon(n, 'big'))}</div>
        <dl class="dw-kv"><dt>Type</dt><dd>${typeOf(n).label}</dd>
        <dt>${isFolder(n) ? 'Contenu' : 'Taille'}</dt><dd>${isFolder(n) ? plural(kids(n.id).length, 'élément') + ' · ' + fmtSize(descendants(n.id).reduce((a, d) => a + (isFolder(d) ? 0 : d.size), 0)) : fmtSize(n.size)}</dd>
        <dt>Emplacement</dt><dd>${loc}</dd>
        <dt>Modifié</dt><dd>${fmtDate(n.mtime, true)} par ${esc(n.modBy === ME ? 'moi' : n.modBy)}</dd>
        <dt>Propriétaire</dt><dd>${esc(n.owner === ME ? 'moi' : n.owner)}</dd>
        <dt>Partage</dt><dd>${n.shared ? shareText(n) : '<span class="muted">Privé</span>'}</dd>
        ${n.trashed ? `<dt>Supprimé</dt><dd>${fmtDate(n.trashed.at, true)} par ${esc(n.trashed.by === ME ? 'moi' : n.trashed.by)}</dd>` : ''}
        <dt>Étiquettes</dt><dd><span class="tagc" style="--c:#2c9e5a">Projet</span> <span class="tagc" style="--c:#e88b0c">À relire</span></dd></dl>
        <div class="dw-dacts">${!isFolder(n) && typeOf(n).view ? `<button class="btn sm" data-act="d-view">${ico('eye')}Visionneuse</button>` : ''}${!isFolder(n) && typeOf(n).edit ? `<button class="btn sm" data-act="d-edit">${ico('edit')}Éditeur</button>` : ''}
          <button class="btn sm" data-act="d-share">${ico('share')}Partager</button><button class="btn sm" data-act="d-fav">${ico(n.fav ? 'dw-star-f' : 'dw-star')}${n.fav ? 'Favori' : 'Ajouter aux favoris'}</button></div>`;
    } else if (sub === 'versions') body = renderVersions(n);
    else if (sub === 'activity') {
      const log = [...(n.log || []), { at: n.mtime, by: n.modBy, text: isFolder(n) ? 'a modifié le contenu' : 'a modifié le fichier' }, ...(n.shared ? [{ at: n.mtime - 5 * 864e5, by: n.owner, text: `a partagé avec ${n.shared.members.join(', ') || 'un lien public'}` }] : []), { at: n.mtime - 20 * 864e5, by: n.owner, text: 'a créé ' + (isFolder(n) ? 'le dossier' : 'le fichier') }];
      body = `<ul class="dw-act">${log.map(l => `<li><span class="avatar av-${l.by === 'Alice' ? 'alice' : l.by === 'Claire' ? 'claire' : 'ben'}">${esc(l.by[0])}</span><div><b>${esc(l.by === ME ? 'Vous' : l.by)}</b> ${esc(l.text)}<br><span class="muted small">${fmtDate(l.at, true)}</span></div></li>`).join('')}</ul>`;
    } else {
      const sh = n.shared;
      body = `<p class="small muted">Propriétaire : ${esc(n.owner === ME ? 'vous' : n.owner)}</p>
        <ul class="dw-members">${(sh ? sh.members : []).map(m => `<li><span class="avatar av-${m === 'Alice' ? 'alice' : 'claire'}">${m[0]}</span>${esc(m)}<span class="grow"></span><span class="muted small">Peut modifier</span></li>`).join('') || '<li class="muted small">Personne d\'autre n\'a accès.</li>'}</ul>
        <p class="small">${sh && sh.link ? `${ico('dw-link')} Lien public actif depuis ${fmtDate(sh.link.since)}${sh.link.expires ? `, expire le ${fmtDate(sh.link.expires)}` : ' · <b class="warnt">sans expiration</b>'}` : `${ico('lock')} Pas de lien public`}</p>
        <button class="btn sm primary" data-act="d-share">${ico('share')}Gérer le partage…</button>`;
    }
    return `<div class="dw-aux" id="aux-${tab.id}"><div class="dw-aux-h">${fileIcon(n)}<b title="${esc(n.name)}">${esc(n.name)}</b></div>
      <div class="dw-subtabs" role="tablist">${tabs.map(([k, l]) => `<button role="tab" aria-selected="${sub === k}" class="${sub === k ? 'on' : ''}" data-dtab="${k}">${l}${k === 'versions' && !isFolder(n) ? ` <span class="cnt">${n.versions.length}</span>` : ''}</button>`).join('')}</div>
      <div class="dw-aux-b">${body}</div></div>`;
  }
  function renderVersions(n) {
    if (isFolder(n)) return '<p class="muted small">Les versions concernent les fichiers. Sélectionnez un fichier.</p>';
    const vs = n.versions; let lastDay = '';
    const items = vs.map((v, i) => {
      const day = dayLabel(v.at); const head = set('groupAutoVersions') && day !== lastDay && i > 0 ? `<div class="dw-vday">${day}</div>` : ''; if (i > 0) lastDay = day;
      return `${head}<div class="dw-ver${i === 0 ? ' cur' : ''}${v.label ? ' named' : ''}" data-ver="${v.id}">
        <div class="vmain"><div class="vt">${i === 0 ? '<span class="pill brand">Version actuelle</span> ' : ''}${v.label ? `<span class="vlabel">${ico('dw-tag')}${esc(v.label)}</span>` : ''}</div>
        <div class="vd">${fmtDate(v.at, true)} · ${esc(v.by === ME ? 'vous' : v.by)} · ${fmtSize(v.size)}${v.note ? `<br><span class="muted small">${esc(v.note)}</span>` : ''}</div></div>
        <button class="ib" data-vact="view" data-ver="${v.id}" title="Consulter cette version (sans la restaurer)" aria-label="Consulter la version du ${fmtDate(v.at, true)}">${ico('eye')}</button>
        <button class="ib" data-vact="menu" data-ver="${v.id}" aria-label="Actions sur la version" aria-haspopup="menu">${ico('more')}</button></div>`;
    }).join('');
    return `<p class="small muted">Consulter une version ne change rien. « Restaurer » crée une nouvelle version actuelle ; l'actuelle reste dans l'historique. Les versions nommées sont conservées.</p>${items}`;
  }
  function renderPreview(tab) {
    const n = auxTarget();
    let body;
    if (!n) body = '<p class="muted">Aucun élément.</p>';
    else if (isFolder(n)) body = `<div class="pv-folder">${fileIcon(n, 'big')}<b>${esc(n.name)}</b><p class="muted small">${plural(kids(n.id).length, 'élément')}</p><div class="pv-grid">${sortList(kids(n.id), { sort: { key: 'name', dir: 1 } }).slice(0, 9).map(k => `<div>${isFolder(k) ? fileIcon(k, 'big') : (DD.thumbHTML(k) || fileIcon(k, 'big'))}<span>${esc(k.name)}</span></div>`).join('')}</div></div>`;
    else body = `<div class="pv-doc">${DD.content(n, srcOf(n))}</div>`;
    return `<div class="dw-aux" id="aux-${tab.id}"><div class="dw-aux-h">${n ? fileIcon(n) : ''}<b>${n ? esc(n.name) : 'Aperçu'}</b><span class="grow"></span>${n && !isFolder(n) ? `<button class="btn sm" data-act="d-view">${ico('eye')}Ouvrir</button>` : ''}</div><div class="dw-aux-b pv">${body}</div></div>`;
  }
  const srcOf = n => (n.versions && n.versions[0] ? n.versions[0].src : 0);

  // ---------------- status bar
  function renderStatus() {
    const st = $('#dw-status'); const t = ft();
    const on = set('statusBar') || set('a11y');
    st.hidden = !on;
    if (on && t) {
      const r = rows(t); const ns = t.sel.map(id => N[id]).filter(Boolean); const size = ns.reduce((a, n) => a + (isFolder(n) ? 0 : n.size), 0);
      st.innerHTML = `<span>${plural(r.length, 'élément')}</span>${ns.length ? `<span><b>${plural(ns.length, 'sélectionné', 'sélectionnés')}</b>${size ? ' (' + fmtSize(size) + ')' : ''}</span>` : ''}${t.filter ? `<span>Filtre « ${esc(t.filter)} »${t.recursive ? ' (sous-dossiers inclus)' : ''}</span>` : ''}
        ${S.clip ? `<span>${ico(S.clip.mode === 'cut' ? 'dw-cut' : 'dw-copy')} ${plural(S.clip.ids.length, 'élément')} dans le presse-papiers</span>` : ''}
        <span class="grow"></span>${t.focus && N[t.focus] ? `<span>Focus : ${esc(N[t.focus].name)}</span>` : ''}<span class="hint">${kbd('?')} raccourcis · ${kbd(keysOf('tool.palette')[0] || '')} commandes · ${kbd(keysOf('tool.ai')[0] || '')} assistant</span>`;
    }
    const an = $('#dw-announce'); an.hidden = !set('announceVisible');
    if (!an.hidden) an.innerHTML = `<b>${ico('volume')} Lecteur d'écran</b> ${UI.announces.slice(-3).map(a => `<span>${esc(a)}</span>`).join('') || '<span class="muted">(les annonces aria-live s\'affichent ici)</span>'}`;
  }
  function announce(msg) {
    const live = $('#dw-live'); live.textContent = ''; setTimeout(() => { live.textContent = msg; }, 20);
    UI.announces.push(msg); if (UI.announces.length > 20) UI.announces.shift();
    if (set('announceVisible')) renderStatus();
  }
  function updateHash() {
    const t = ft(); if (!t) return;
    const h = '#/' + (isVirtual(t.loc) ? t.loc.slice(2) : pathStr(t.loc));
    if (decodeURI(location.hash) !== h) history.replaceState(null, '', encodeURI(h));
  }

  // ================================================================== OVERLAYS
  // ---------------- toasts
  function toast(msg, o = {}) {
    const box = $('#dw-toasts');
    const el = document.createElement('div'); el.className = 'dw-toast'; el.setAttribute('role', 'status');
    el.innerHTML = `<span>${esc(msg)}</span>${o.action ? `<button>${esc(o.action.label)}</button>` : ''}`;
    if (o.action) el.querySelector('button').onclick = () => { o.action.run(); el.remove(); };
    box.appendChild(el); while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => el.remove(), o.short ? 1500 : o.action ? 7000 : 4000);
  }
  // ---------------- menus
  function openMenu(items, pos, opts = {}) {
    if (!opts.sub) closeMenus();
    const el = document.createElement('div'); el.className = 'dw-menu'; el.setAttribute('role', 'menu'); el.tabIndex = -1;
    const m = { items, el, idx: -1, opener: opts.opener || document.activeElement };
    el.innerHTML = items.map((it, i) => it.sep ? '<div class="dw-msep" role="separator"></div>' : it.head ? `<div class="dw-mhead">${esc(it.head)}</div>` :
      `<div class="dw-mi${it.disabled ? ' dis' : ''}${it.danger ? ' danger' : ''}" role="${it.check !== undefined ? 'menuitemcheckbox' : 'menuitem'}" ${it.check !== undefined ? `aria-checked="${!!it.check}"` : ''} data-i="${i}" id="mi-${UI.menus.length}-${i}" ${it.disabled ? 'aria-disabled="true"' : ''}>
        <span class="chk">${it.check ? ico('check') : it.icon ? ico(it.icon) : ''}</span><span class="ml">${esc(it.label)}</span>${it.keys ? `<span class="k">${esc(it.keys)}</span>` : ''}${it.sub ? `<span class="k">${ico('chev')}</span>` : ''}</div>`).join('');
    document.body.appendChild(el);
    const r = el.getBoundingClientRect();
    let x = pos.x, y = pos.y;
    if (x + r.width > innerWidth - 8) x = opts.sub ? pos.x0 - r.width : innerWidth - r.width - 8;
    if (y + r.height > innerHeight - 8) y = Math.max(8, innerHeight - r.height - 8);
    el.style.left = x + 'px'; el.style.top = y + 'px';
    UI.menus.push(m);
    el.addEventListener('mousemove', e => { const it = e.target.closest('.dw-mi'); if (it) hlMenu(m, +it.dataset.i, true); });
    el.addEventListener('click', e => { const it = e.target.closest('.dw-mi'); if (it) activateMenu(m, +it.dataset.i); });
    el.focus();
    if (opts.kbd !== false) hlMenu(m, firstEnabled(items, 0, 1));
    return m;
  }
  const firstEnabled = (items, from, d) => { for (let i = from, k = 0; k < items.length; i = (i + d + items.length) % items.length, k++) if (!items[i].sep && !items[i].head && !items[i].disabled) return i; return -1; };
  function hlMenu(m, i, hover) {
    m.idx = i; $$('.dw-mi', m.el).forEach(x => x.classList.toggle('hl', +x.dataset.i === i));
    m.el.setAttribute('aria-activedescendant', `mi-${UI.menus.indexOf(m)}-${i}`);
    const lvl = UI.menus.indexOf(m);
    if (hover) { while (UI.menus.length > lvl + 1) UI.menus.pop().el.remove(); if (m.items[i] && m.items[i].sub) openSub(m, i, false); }
  }
  function openSub(m, i, kb = true) {
    const row = m.el.querySelector(`[data-i="${i}"]`).getBoundingClientRect();
    const items = typeof m.items[i].sub === 'function' ? m.items[i].sub() : m.items[i].sub;
    const sm = openMenu(items, { x: row.right - 2, y: row.top - 4, x0: row.left }, { sub: true, kbd: kb, opener: m.el });
    if (!kb) m.el.focus();
    return sm;
  }
  function activateMenu(m, i) {
    const it = m.items[i]; if (!it || it.disabled || it.sep || it.head) return;
    if (it.sub) { openSub(m, i); return; }
    closeMenus(); it.run && it.run();
  }
  function closeMenus(restore) {
    const op = UI.menus[0] && UI.menus[0].opener;
    while (UI.menus.length) UI.menus.pop().el.remove();
    if (restore && op && document.contains(op)) op.focus();
  }
  function menuKey(e) {
    const m = UI.menus[UI.menus.length - 1]; const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp') { hlMenu(m, firstEnabled(m.items, m.idx < 0 ? 0 : (m.idx + (k === 'ArrowDown' ? 1 : -1) + m.items.length) % m.items.length, k === 'ArrowDown' ? 1 : -1)); }
    else if (k === 'ArrowRight') { if (m.items[m.idx] && m.items[m.idx].sub) openSub(m, m.idx); }
    else if (k === 'ArrowLeft' || k === 'Escape') { if (UI.menus.length > 1) { UI.menus.pop().el.remove(); UI.menus[UI.menus.length - 1].el.focus(); } else closeMenus(true); }
    else if (k === 'Enter' || k === ' ') activateMenu(m, m.idx);
    else if (k === 'Tab') closeMenus(true);
    else if (k.length === 1) { const i = m.items.findIndex((it, j) => j > m.idx && it.label && !it.disabled && fold(it.label).startsWith(fold(k))); const i2 = i >= 0 ? i : m.items.findIndex(it => it.label && !it.disabled && fold(it.label).startsWith(fold(k))); if (i2 >= 0) hlMenu(m, i2); }
    else return false;
    e.preventDefault(); return true;
  }
  const mi = (id, label, extra = {}) => ({ label: label || CMD[id].label, icon: CMD[id].icon, keys: keyLabel(id), run: () => run(id), ...extra });

  function fileMenu(t, n) {
    const ts = targets(t); const multi = ts.length > 1;
    if (t.loc === 'v:trash') return [mi('trash.restore', multi ? `Restaurer ${ts.length} éléments` : 'Restaurer'), { label: 'Restaurer vers…', icon: 'dw-move', run: () => openPalette('', 'trash.restoreTo') },
      { label: 'Aperçu', icon: 'eye', keys: keyLabel('file.preview'), run: () => previewItem(t, n), disabled: isFolder(n) }, { sep: 1 }, mi('file.destroy', 'Supprimer définitivement', { danger: true })];
    const ty = typeOf(n); const dm = isFolder(n) ? null : defaultMode(n);
    const items = [];
    if (isFolder(n)) {
      items.push({ label: 'Ouvrir', icon: 'open', keys: keyLabel('nav.open'), run: () => navigate(t, n.id) },
        { label: 'Ouvrir dans un nouvel onglet', icon: 'plus', run: () => { const g = groupOfTab(t.id); const id = newFilesTab(n.id, { view: t.view }); g.tabs.push(id); g.active = id; S.lastFilesTab = id; renderAll(); } },
        { label: 'Ouvrir dans l\'autre panneau', icon: 'dw-split-r', run: () => { const o = otherFilesTab(t); if (o) navigate(o, n.id); else { const id = newFilesTab(n.id, { view: t.view }); dockTab(id, groupOfTab(t.id).id, 'right'); renderAll(); } } });
    } else {
      items.push({ label: dm === 'editor' ? 'Ouvrir dans l\'éditeur' : dm === 'viewer' ? 'Ouvrir dans la visionneuse' : 'Télécharger', icon: 'open', keys: keyLabel('nav.open'), run: () => openItem(t, n, false) },
        { label: 'Ouvrir avec', icon: 'dw-open-with', sub: [
          { label: 'Visionneuse', icon: 'eye', keys: keyLabel('file.preview'), disabled: !ty.view, run: () => previewItem(t, n) },
          { label: 'Éditeur Twake Docs', icon: 'edit', disabled: !ty.edit, keys: dm === 'viewer' ? keyLabel('nav.openAlt') : '', run: () => openEditor(n) },
          { sep: 1 }, { label: 'Télécharger', icon: 'download', run: () => run('file.download') }] });
    }
    items.push({ sep: 1 }, mi('file.share'), mi('file.link'), mi('file.fav', ts.every(x => x.fav) ? 'Retirer des favoris' : 'Ajouter aux favoris'), { sep: 1 },
      mi('file.rename', null, { disabled: multi }), { label: 'Déplacer vers…', icon: 'dw-move', run: () => openPalette('', 'file.moveTo') }, { label: 'Copier vers…', icon: 'dw-copy', run: () => openPalette('', 'file.copyTo') },
      mi('file.cut'), mi('file.copy'));
    if (isFolder(n) && S.clip) items.push({ label: 'Coller dans ce dossier', icon: 'dw-paste', run: () => moveItems(S.clip.ids.map(id => N[id]).filter(Boolean), n.id, S.clip.mode === 'copy') });
    items.push({ sep: 1 });
    if (!isFolder(n)) items.push(mi('file.versions', 'Versions…'));
    items.push(mi('file.details', 'Détails'), { label: 'Demander à l\'assistant…', icon: 'sparkle', run: () => askAboutTargets() }, { sep: 1 }, mi('file.trash', null, { danger: true }));
    return items;
  }
  function bgMenu(t) {
    return [mi('file.newFolder'), { label: 'Nouveau document', icon: 'dw-file', sub: newDocItems(t) }, mi('file.upload'), mi('file.paste', null, { disabled: !S.clip }), { sep: 1 },
      { label: 'Affichage', icon: 'dw-sliders', sub: () => viewMenuItems(t) }, mi('sel.all'), { sep: 1 },
      mi('file.share', 'Partager ce dossier…'), mi('file.details', 'Détails du dossier'), { label: 'Demander à l\'assistant…', icon: 'sparkle', run: () => askAboutTargets() }];
  }
  function newDocItems(t) {
    return [{ label: 'Dossier', icon: 'dw-newfolder', keys: keyLabel('file.newFolder'), run: () => newFolder(t) }, { sep: 1 },
      { label: 'Document texte', icon: 'dw-file', run: () => newDoc(t, 'docx', 'Sans titre') }, { label: 'Tableur', icon: 'dw-file', run: () => newDoc(t, 'xlsx', 'Sans titre') },
      { label: 'Présentation', icon: 'dw-file', run: () => newDoc(t, 'pptx', 'Sans titre') }, { label: 'Note', icon: 'dw-file', run: () => newDoc(t, 'md', 'Note') }, { sep: 1 },
      { label: 'Téléverser des fichiers…', icon: 'dw-upload', keys: keyLabel('file.upload'), run: () => upload(t) }, { label: 'Téléverser un dossier…', icon: 'dw-upload', run: () => upload(t) }];
  }
  function viewMenuItems(t) {
    return [{ head: 'Mode d\'affichage' }, ...VIEWS.map(([v, l, i]) => ({ label: l, check: t.view === v, keys: keyLabel('view.' + v), run: () => setView(t, v) })), { sep: 1 },
      { label: 'Trier par', icon: 'dw-sort', sub: () => [...SORTS.map(([k, l]) => ({ label: l, check: t.sort.key === k, run: () => setSort(t, k) })), { sep: 1 },
        { label: 'Croissant', check: t.sort.dir > 0, run: () => { t.sort.dir = 1; invalidate(); renderAll(); } }, { label: 'Décroissant', check: t.sort.dir < 0, run: () => { t.sort.dir = -1; invalidate(); renderAll(); } }] },
      { label: 'Dossiers en premier', check: set('foldersFirst'), run: () => setSetting('foldersFirst', !set('foldersFirst')) },
      { label: 'Le filtre inclut les sous-dossiers', check: t.recursive, keys: keyLabel('nav.toggleRec'), run: () => run('nav.toggleRec') },
      { label: 'Colonnes', sub: () => [['colModified', 'Modifié'], ['colModBy', 'Modifié par'], ['colSize', 'Taille'], ['colShare', 'Partage']].map(([k, l]) => ({ label: l, check: set(k), run: () => setSetting(k, !set(k)) })) },
      { sep: 1 }, mi('view.zoomIn'), mi('view.zoomOut'), mi('view.zoomReset'), { sep: 1 },
      mi('pane.splitRight', 'Diviser à droite'), mi('pane.splitDown', 'Diviser en bas'), mi('tab.new'), { sep: 1 },
      mi('view.sidebar', 'Barre latérale', { check: S.sidebar, icon: null }), mi('file.details', 'Panneau Détails', { check: Object.values(S.tabs).some(x => x.kind === 'details'), icon: null }),
      mi('pane.preview', 'Panneau Aperçu', { check: Object.values(S.tabs).some(x => x.kind === 'preview'), icon: null }), mi('view.statusbar', 'Barre d\'état', { check: set('statusBar'), icon: null, keys: '', run: () => setSetting('statusBar', !set('statusBar')) })];
  }
  CMD['view.statusbar'] = { id: 'view.statusbar', label: 'Barre d\'état', keys: [], run: () => setSetting('statusBar', !set('statusBar')), hidden: true };
  function groupMenu(gid) {
    const g = findGroup(gid); const t = S.tabs[g.active];
    return [mi('tab.new'), mi('pane.splitRight'), mi('pane.splitDown'), { sep: 1 }, { head: 'Placer l\'onglet « ' + tabTitle(t) + ' »' },
      { label: 'Tout à gauche', icon: 'dw-split-r', run: () => placeTab(t.id, 'left') }, { label: 'Tout à droite', icon: 'dw-split-r', run: () => placeTab(t.id, 'right') },
      { label: 'Tout en bas', icon: 'dw-split-d', run: () => placeTab(t.id, 'bottom') }, { label: 'Tout en haut', icon: 'dw-split-d', run: () => placeTab(t.id, 'top') },
      { sep: 1 }, { label: 'Glisser un onglet sur un bord d\'un panneau pour le placer, au centre pour l\'empiler.', disabled: true }, { sep: 1 }, mi('tab.close')];
  }
  function placeTab(tid, side) {
    const t = S.tabs[tid]; detachTab(tid); S.tabs[tid] = t;
    // normalize without deleting the detached tab
    S.layout = norm(S.layout) || group([newFilesTab('my')]);
    const g = group([tid]); const dir = side === 'left' || side === 'right' ? 'row' : 'col';
    S.layout = side === 'left' || side === 'top' ? split(dir, [g, S.layout], [0.3, 0.7]) : split(dir, [S.layout, g], [0.7, 0.3]);
    normalize(); S.activeGroup = g.id; renderAll();
  }
  function presetMenu() {
    return [...presetOptions().map(([k, l]) => ({ label: l, check: set('preset') === k, run: () => applyPreset(k) })), { sep: 1 },
      { label: 'Enregistrer la disposition actuelle…', icon: 'plus', run: () => openPalette('', 'view.savePreset') }, { label: 'Toute la configuration…', icon: 'gear', keys: keyLabel('tool.settings'), run: () => openSettings() }];
  }
  function contextMenuKeyboard() {
    const t = ft(); const el = document.getElementById(`r-${t.id}-${t.focus}`); const n = N[t.focus];
    if (!el || !n) { const lw = document.getElementById('lw-' + t.id).getBoundingClientRect(); return openMenu(bgMenu(t), { x: lw.left + 40, y: lw.top + 40 }); }
    if (!t.sel.includes(n.id)) { t.sel = [n.id]; t.anchor = n.id; refresh(t); }
    const r = document.getElementById(`r-${t.id}-${t.focus}`).getBoundingClientRect();
    openMenu(fileMenu(t, n), { x: r.left + 60, y: r.bottom - 4 });
  }

  // ---------------- modal infrastructure
  function openModal(html, o = {}) {
    closeModal(false);
    const ov = document.createElement('div'); ov.className = 'dw-overlay ' + (o.cls || ''); ov.innerHTML = html;
    root.appendChild(ov);
    UI.modal = { el: ov, onKey: o.onKey, opener: document.activeElement, onClose: o.onClose, type: o.type };
    ov.addEventListener('mousedown', e => { if (e.target === ov && !o.sticky) closeModal(); });
    return ov;
  }
  function closeModal(restore = true) {
    if (!UI.modal) return; const m = UI.modal; UI.modal = null; m.el.remove(); m.onClose && m.onClose();
    if (restore) { if (m.opener && document.contains(m.opener) && m.opener !== document.body) m.opener.focus(); else focusList(ft()); }
  }
  function trapTab(e, box) {
    if (e.key !== 'Tab') return false;
    const f = $$('button:not([disabled]), input, select, textarea, [tabindex="0"]', box).filter(x => x.offsetParent !== null);
    if (!f.length) return false; const i = f.indexOf(document.activeElement);
    const j = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1) : (i === f.length - 1 ? 0 : i + 1);
    f[j].focus(); e.preventDefault(); return true;
  }
  function dialog({ title, body, buttons, onOpen, wide }) {
    const ov = openModal(`<div class="dw-dialog${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="dlg-t"><h2 id="dlg-t">${esc(title)}</h2><div class="dlg-b">${body}</div>
      <div class="dlg-f">${buttons.map((b, i) => `<button class="btn${b.primary ? ' primary' : ''}${b.danger ? ' danger-f' : ''}" data-b="${i}">${esc(b.label)}</button>`).join('')}</div></div>`, {
      onKey: e => { if (e.key === 'Escape') { closeModal(); return true; } if (trapTab(e, ov)) return true; return false; } });
    ov.querySelectorAll('[data-b]').forEach(btn => btn.onclick = () => { const b = buttons[+btn.dataset.b]; const keep = b.run && b.run(ov) === false; if (!keep) closeModal(); });
    onOpen && onOpen(ov);
    const p = ov.querySelector('input, .btn.primary, .btn.danger-f, .btn'); p && p.focus();
    return ov;
  }
  function promptDialog(title, label, value, cb) {
    dialog({ title, body: `<label class="field-label">${esc(label)}</label><input class="input" id="dlg-in" value="${esc(value || '')}">`,
      buttons: [{ label: 'Annuler' }, { label: 'Valider', primary: true, run: ov => cb(ov.querySelector('#dlg-in').value) }],
      onOpen: ov => { const i = ov.querySelector('#dlg-in'); i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); closeModal(); cb(i.value); } }); setTimeout(() => i.select(), 0); } });
  }

  // ---------------- palette
  function fuzzy(q, s) {
    q = fold(q); s = fold(s); if (!q) return 1;
    const i = s.indexOf(q); if (i >= 0) return 100 - i;
    let j = 0, score = 0; for (const c of s) { if (c === q[j]) { j++; score++; } if (j === q.length) return score; }
    return 0;
  }
  function openPalette(initial, forcedCmd) {
    const st = { q: initial || '', idx: 0, arg: forcedCmd ? CMD[forcedCmd] : null, items: [] };
    const ov = openModal(`<div class="dw-pal" role="dialog" aria-modal="true" aria-label="Palette de commandes">
      <div class="pal-in">${ico('dw-cmd')}<span class="pal-arg" hidden></span><input id="pal-q" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-autocomplete="list" autocomplete="off" spellcheck="false"></div>
      <div class="pal-list" id="pal-list" role="listbox"></div>
      <div class="pal-foot"><span>${kbd('Up')}${kbd('Down')} choisir</span><span>${kbd('Enter')} exécuter</span><span>${kbd('Tab')} compléter</span><span><code>/</code> dossier</span><span><code>?</code> assistant</span><span class="muted">lignes de commande : <code>cd</code> <code>mkdir</code> <code>mv</code> <code>cp</code> <code>select</code> <code>filter</code> <code>sort</code> <code>view</code> <code>layout</code></span></div></div>`, { cls: 'top', type: 'palette',
      onKey: e => {
        if (e.key === 'Escape') { if (st.arg && !forcedCmd) { st.arg = null; input.value = ''; upd(); } else closeModal(); return true; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { st.idx = clamp(st.idx + (e.key === 'ArrowDown' ? 1 : -1), 0, st.items.length - 1); paint(); e.preventDefault(); return true; }
        if (e.key === 'Enter') { e.preventDefault(); choose(st.items[st.idx]); return true; }
        if (e.key === 'Tab') { e.preventDefault(); const it = st.items[st.idx]; if (it && it.complete) { input.value = it.complete; upd(); } return true; }
        return false;
      } });
    const input = ov.querySelector('#pal-q'), list = ov.querySelector('#pal-list'), argEl = ov.querySelector('.pal-arg');
    input.value = st.q;
    const upd = () => { st.q = input.value; st.idx = 0; compute(); paint(); };
    function compute() {
      const q = st.q;
      const out = [];
      if (st.arg) {
        argEl.hidden = false; argEl.textContent = st.arg.label.replace(/…$/, '') + ' :'; input.placeholder = st.arg.arg.prompt;
        const opts = st.arg.arg.options ? st.arg.arg.options() : [];
        if (q.trim() || st.arg.arg.optional) out.push({ label: q.trim() ? `${st.arg.label.replace(/…$/, '')} : « ${q.trim()} »` : `${st.arg.label.replace(/…$/, '')}`, icon: st.arg.icon, run: () => run(st.arg.id, q.trim()) });
        opts.map(([v, l]) => ({ v, l, s: fuzzy(q, l) })).filter(o => o.s > 0).sort((a, b) => b.s - a.s).slice(0, 40)
          .forEach(o => out.push({ label: o.l, icon: 'folder', run: () => run(st.arg.id, o.v), complete: o.v }));
        st.items = out; return;
      }
      argEl.hidden = true; input.placeholder = 'Commande, /dossier, ?question, ou cd, mkdir, mv, select…';
      if (q.startsWith('/')) {
        folderOptions().map(([v]) => ({ v, s: fuzzy(q.slice(1), v) })).filter(o => o.s > 0).sort((a, b) => b.s - a.s).slice(0, 40)
          .forEach(o => out.push({ label: o.v, icon: 'folder', group: 'Aller à', run: () => { const f = resolveFolder(o.v); f && navigate(ft(), f.id); }, complete: '/' + o.v }));
      } else if (q.startsWith('?')) {
        out.push({ label: `Demander à l'assistant : « ${q.slice(1).trim() || '…'} »`, icon: 'sparkle', group: 'Assistant', run: () => askAI(q.slice(1).trim()) });
      } else {
        const sp = q.indexOf(' ');
        if (sp > 0) { const alias = q.slice(0, sp).toLowerCase(); const c = CMDS.find(x => x.alias === alias); const a = q.slice(sp + 1);
          if (c) { out.push({ label: `${c.label.replace(/…$/, '')} : « ${a} »`, icon: c.icon, group: 'Ligne de commande', keys: '', run: () => run(c.id, a) });
            if (c.arg && c.arg.options) c.arg.options().map(([v, l]) => ({ v, l, s: fuzzy(a, l) })).filter(o => o.s > 0).sort((x, y) => y.s - x.s).slice(0, 8)
              .forEach(o => out.push({ label: `${alias} ${o.l}`, icon: 'folder', group: 'Ligne de commande', run: () => run(c.id, o.v), complete: `${alias} ${o.v}` })); } }
        const cand = CMDS.filter(c => !c.hidden && CMD[c.id] === c);
        const scored = cand.map(c => ({ c, s: q ? Math.max(fuzzy(q, c.label), fuzzy(q, c.group + ' ' + c.label), c.alias && fold(c.alias).startsWith(fold(q)) ? 200 : 0) : (S.recentCmds.includes(c.id) ? 50 - S.recentCmds.indexOf(c.id) : 1) }))
          .filter(x => x.s > 0).sort((a, b) => b.s - a.s);
        scored.slice(0, 60).forEach(({ c }) => out.push({ label: c.label, icon: c.icon, group: !q && S.recentCmds.includes(c.id) ? 'Récentes' : c.group, keys: keyLabel(c.id), alias: c.alias,
          toArg: c.arg && !c.arg.optional ? c : null, run: () => run(c.id), complete: c.alias ? c.alias + ' ' : null }));
        if (q && !out.length) out.push({ label: `Demander à l'assistant : « ${q} »`, icon: 'sparkle', group: 'Assistant', run: () => askAI(q) });
      }
      st.items = out;
    }
    function paint() {
      let lastG = '';
      list.innerHTML = st.items.map((it, i) => { const g = it.group && it.group !== lastG ? `<div class="pal-g">${esc(it.group)}</div>` : ''; lastG = it.group || lastG;
        return `${g}<div class="pal-i${i === st.idx ? ' on' : ''}" role="option" id="pi-${i}" aria-selected="${i === st.idx}" data-i="${i}">${it.icon ? ico(it.icon) : '<span class="ico"></span>'}<span class="pl">${esc(it.label)}</span>${it.alias ? `<code>${esc(it.alias)}</code>` : ''}${it.keys ? `<span class="pk">${esc(it.keys)}</span>` : ''}</div>`; }).join('') || '<div class="pal-none">Aucune commande</div>';
      input.setAttribute('aria-activedescendant', 'pi-' + st.idx);
      scrollInto(list.querySelector('.pal-i.on'), list);
    }
    function choose(it) {
      if (!it) return;
      if (it.toArg) { st.arg = it.toArg; input.value = ''; upd(); input.focus(); return; }
      closeModal(false); it.run(); restoreAfterCmd();
    }
    list.addEventListener('mousemove', e => { const p = e.target.closest('.pal-i'); if (p && +p.dataset.i !== st.idx) { st.idx = +p.dataset.i; paint(); } });
    list.addEventListener('click', e => { const p = e.target.closest('.pal-i'); if (p) choose(st.items[+p.dataset.i]); });
    input.addEventListener('input', upd);
    upd(); input.focus();
  }
  function restoreAfterCmd() { if (!UI.modal && !UI.menus.length && !UI.renaming) { const a = document.activeElement; if (!a || a === document.body) focusList(ft()); } }

  // ---------------- help (shortcuts)
  function openHelp() {
    let q = '', capture = null;
    const ov = openModal(`<div class="dw-dialog wide tall" role="dialog" aria-modal="true" aria-labelledby="hlp-t">
      <div class="dlg-h"><h2 id="hlp-t">${ico('dw-keyboard')} Raccourcis clavier</h2><input class="input" id="hlp-q" placeholder="Filtrer : action ou touche (ex. « sél », « Ctrl+P »)" aria-label="Filtrer les raccourcis"><button class="ib" data-x aria-label="Fermer">${ico('x')}</button></div>
      <div class="dlg-b hlp" id="hlp-b"></div>
      <div class="dlg-f"><span class="muted small grow">Cliquez sur un raccourci pour le changer, puis tapez la nouvelle combinaison. Profil : <b>Twake</b> (Windows, Finder, Total Commander : plus tard).</span><button class="btn" data-reset-all>Tout rétablir</button><button class="btn primary" data-x>Fermer</button></div></div>`, { type: 'help',
      onKey: e => {
        if (capture) {
          e.preventDefault(); e.stopPropagation();
          if (e.key === 'Escape') { capture = null; paint(); return true; }
          const c = comboOf(e); if (!c) return true;
          if (e.key === 'Backspace' && !e.ctrlKey && !e.altKey) { S.keymap[capture] = []; capture = null; COMBOS = comboMap(); paint(); save(); return true; }
          const owner = COMBOS[c];
          if (owner && owner !== capture) { paint(c, owner); return true; }
          S.keymap[capture] = [c]; capture = null; COMBOS = comboMap(); paint(); save(); return true;
        }
        if (e.key === 'Escape') { closeModal(); return true; }
        return trapTab(e, ov);
      } });
    const body = ov.querySelector('#hlp-b'), qi = ov.querySelector('#hlp-q');
    function paint(conflictCombo, conflictOwner) {
      const groupsOrder = ['Navigation', 'Sélection', 'Fichiers', 'Corbeille', 'Affichage', 'Panneaux', 'Outils'];
      const fq = fold(q);
      body.innerHTML = groupsOrder.map(g => {
        const cs = CMDS.filter(c => c.group === g && CMD[c.id] === c && (!fq || fold(c.label).includes(fq) || keysOf(c.id).some(k => fold(showCombo(k)).includes(fq) || fold(k).includes(fq))));
        if (!cs.length) return '';
        return `<h3>${g}</h3><table>${cs.map(c => {
          const custom = !!S.keymap[c.id]; const cap = capture === c.id;
          return `<tr class="${cap ? 'cap' : ''}"><td>${esc(c.label)}${c.alias ? ` <code>${c.alias}</code>` : ''}</td><td class="keys"><button class="kbtn" data-cap="${c.id}" aria-label="Changer le raccourci de ${esc(c.label)}">${cap ? (conflictCombo ? `<span class="conf">${kbd(conflictCombo)} déjà utilisé par « ${esc(CMD[conflictOwner].label)} »</span>` : '<span class="capt">Tapez la combinaison… (Échap : annuler, Retour arr. : aucun)</span>') : (keysOf(c.id).map(kbd).join(' ') || '<span class="muted">aucun</span>')}</button>
            ${cap && conflictCombo ? `<button class="btn sm" data-steal="${conflictCombo}" data-from="${conflictOwner}" data-to="${c.id}">Remplacer</button>` : ''}${custom ? `<button class="ib" data-reset="${c.id}" title="Rétablir le raccourci par défaut (${esc(c.keys.map(showCombo).join(', ') || 'aucun')})" aria-label="Rétablir">${ico('undo')}</button><span class="mod" title="Modifié">●</span>` : ''}</td></tr>`;
        }).join('')}</table>`;
      }).join('') + (!fq || fold('onglet').includes(fq) ? `<h3>Fixes</h3><table><tr><td>Aller à l'onglet n du panneau</td><td class="keys">${kbd('Alt+1')} … ${kbd('Alt+9')}</td></tr><tr><td>Dans la visionneuse : précédent / suivant / fermer</td><td class="keys">${kbd('Left')} ${kbd('Right')} ${kbd('Esc')}</td></tr></table>` : '');
    }
    body.addEventListener('click', e => {
      const b = e.target.closest('[data-cap]'); if (b) { capture = b.dataset.cap; paint(); return; }
      const r = e.target.closest('[data-reset]'); if (r) { delete S.keymap[r.dataset.reset]; COMBOS = comboMap(); paint(); save(); return; }
      const s = e.target.closest('[data-steal]'); if (s) { const c = s.dataset.steal; S.keymap[s.dataset.from] = keysOf(s.dataset.from).filter(k => k !== c); S.keymap[s.dataset.to] = [c]; capture = null; COMBOS = comboMap(); paint(); save(); toast(`${showCombo(c)} → ${CMD[s.dataset.to].label}`); }
    });
    ov.querySelectorAll('[data-x]').forEach(b => b.onclick = () => closeModal());
    ov.querySelector('[data-reset-all]').onclick = () => { S.keymap = {}; COMBOS = comboMap(); paint(); save(); toast('Raccourcis par défaut rétablis'); };
    qi.addEventListener('input', () => { q = qi.value; paint(); });
    paint(); qi.focus();
  }

  // ---------------- settings
  function openSettings(focusId) {
    let q = '', all = false, cat = 'Affichage';
    const cats = Array.from(new Set(SETTINGS_DEF.map(d => d[1])));
    const ov = openModal(`<div class="dw-dialog wide tall dw-set" role="dialog" aria-modal="true" aria-labelledby="set-t">
      <div class="dlg-h"><h2 id="set-t">${ico('gear')} Configuration</h2><input class="input" id="set-q" placeholder="Filtrer les réglages (ex. « zoom », « assistant », « flèches »)" aria-label="Filtrer les réglages">
        <div class="seg2" role="radiogroup" aria-label="Niveau"><button role="radio" data-lvl="0" class="on" aria-checked="true">Essentiels</button><button role="radio" data-lvl="1" aria-checked="false">Tous les réglages</button></div><button class="ib" data-x aria-label="Fermer">${ico('x')}</button></div>
      <div class="set-wrap"><nav class="set-cats" aria-label="Catégories"></nav><div class="set-list" id="set-list"></div></div></div>`, { type: 'settings',
      onKey: e => { if (e.key === 'Escape') { closeModal(); return true; } return trapTab(e, ov); } });
    const list = ov.querySelector('#set-list'), nav = ov.querySelector('.set-cats'), qi = ov.querySelector('#set-q');
    const mark = (s) => { if (!q) return esc(s); const f = fold(s), i = f.indexOf(fold(q)); return i < 0 ? esc(s) : esc(s.slice(0, i)) + '<mark>' + esc(s.slice(i, i + q.length)) + '</mark>' + esc(s.slice(i + q.length)); };
    function visible(d) { if (q) return fold(d[2] + ' ' + d[3] + ' ' + d[1]).includes(fold(q)); return all || !d[4]; }
    function paint() {
      const shown = SETTINGS_DEF.filter(visible);
      nav.innerHTML = cats.map(c => { const n = shown.filter(d => d[1] === c).length; return `<button class="${!q && c === cat ? 'on' : ''}${n ? '' : ' empty'}" data-cat="${c}">${c}<span>${n}</span></button>`; }).join('');
      const list2 = q ? shown : shown.filter(d => d[1] === cat);
      const hiddenAdv = !q && !all ? SETTINGS_DEF.filter(d => d[1] === cat && d[4]).length : 0;
      list.innerHTML = (q ? `<p class="muted small">${plural(list2.length, 'réglage')} pour « ${esc(q)} »${!all ? ' (réglages avancés inclus)' : ''}</p>` : `<h3>${cat}</h3>`) + list2.map(d => {
        const [id, c, label, desc, adv, type, def, opts] = d; const v = S.settings[id]; const mod = type !== 'button' && JSON.stringify(v) !== JSON.stringify(def);
        let ctl = '';
        if (type === 'bool') ctl = `<button class="switch${v ? ' on' : ''}" role="switch" aria-checked="${!!v}" data-set="${id}" aria-label="${esc(label)}"></button>`;
        else if (type === 'select') { const o = typeof opts === 'function' ? opts() : opts; ctl = `<select data-set="${id}" aria-label="${esc(label)}">${o.map(([k, l]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`; }
        else if (type === 'range') ctl = `<input type="range" min="${opts[0]}" max="${opts[1]}" step="${opts[2]}" value="${v}" data-set="${id}" aria-label="${esc(label)}"><span class="rv">${Math.round(v * 100)} %</span>`;
        else ctl = `<button class="btn sm" data-open-help>${ico('dw-keyboard')} Ouvrir les raccourcis (?)</button>`;
        return `<div class="set-row" id="set-${id}"><div class="set-l"><b>${mark(label)}</b>${adv ? ' <span class="advb">avancé</span>' : ''}${mod ? ' <span class="mod" title="Modifié">●</span>' : ''}${q ? ` <span class="muted small">· ${esc(c)}</span>` : ''}${desc ? `<p>${mark(desc)}</p>` : ''}</div><div class="set-c">${ctl}${mod ? `<button class="ib" data-reset="${id}" title="Rétablir la valeur par défaut" aria-label="Rétablir">${ico('undo')}</button>` : ''}</div></div>`;
      }).join('') + (hiddenAdv ? `<p class="more-adv"><button class="linkb" data-lvl="1">${plural(hiddenAdv, 'réglage avancé masqué', 'réglages avancés masqués')} : afficher tous les réglages</button></p>` : '') + (!list2.length ? '<p class="muted">Aucun réglage ne correspond.</p>' : '');
      $$('.seg2 button', ov).forEach(b => { const on = +b.dataset.lvl === (all ? 1 : 0); b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    }
    ov.addEventListener('click', e => {
      const lv = e.target.closest('[data-lvl]'); if (lv) { all = lv.dataset.lvl === '1'; paint(); return; }
      const c = e.target.closest('[data-cat]'); if (c) { cat = c.dataset.cat; q = ''; qi.value = ''; paint(); return; }
      const sw = e.target.closest('button.switch[data-set]'); if (sw) { const id = sw.dataset.set; setSetting(id, !S.settings[id]); paint(); const el = ov.querySelector(`[data-set="${id}"]`); el && el.focus(); return; }
      const r = e.target.closest('[data-reset]'); if (r) { const d = SETTINGS_DEF.find(x => x[0] === r.dataset.reset); setSetting(d[0], d[6]); paint(); return; }
      if (e.target.closest('[data-open-help]')) { closeModal(false); openHelp(); return; }
      if (e.target.closest('[data-x]')) closeModal();
    });
    ov.addEventListener('change', e => { const s = e.target.closest('select[data-set], input[type=range][data-set]'); if (!s) return; const id = s.dataset.set; const v = s.type === 'range' ? +s.value : s.value; setSetting(id, v); if (id === 'preset') { closeModal(); return; } paint(); });
    ov.addEventListener('input', e => { const s = e.target.closest('input[type=range][data-set]'); if (s) s.nextElementSibling.textContent = Math.round(+s.value * 100) + ' %'; });
    qi.addEventListener('input', () => { q = qi.value; paint(); });
    paint(); qi.focus();
  }

  // ---------------- viewer / version viewer / editor
  function previewItem(t, n) {
    if (isFolder(n)) return navigate(t, n.id);
    const files = rows(t).map(r => r.n).filter(x => !isFolder(x));
    let i = Math.max(0, files.findIndex(x => x.id === n.id));
    const ov = openModal('', { cls: 'full', type: 'viewer', onKey: e => {
      const k = comboOf(e);
      if (e.key === 'Escape' || k === keysOf('file.preview')[0]) { closeModal(); return true; }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { i = clamp(i + (e.key === 'ArrowRight' ? 1 : -1), 0, files.length - 1); t.focus = files[i].id; paint(); refresh(t); return true; }
      if (k === 'Shift+Enter' || k === 'Enter') { const f = files[i]; if (typeOf(f).edit) { closeModal(false); openEditor(f); } return true; }
      if (k === keysOf('file.versions')[0]) { closeModal(); showDetails('versions'); return true; }
      return trapTab(e, ov);
    } });
    function paint() {
      const f = files[i]; const ty = typeOf(f);
      ov.innerHTML = `<div class="dw-viewer" role="dialog" aria-modal="true" aria-label="Visionneuse : ${esc(f.name)}">
        <div class="v-head">${fileIcon(f)}<b>${esc(f.name)}</b><span class="pill">Visionneuse</span><span class="muted small">${i + 1} / ${files.length}</span><span class="grow"></span>
          ${ty.edit ? `<button class="btn sm primary" data-v="edit">${ico('edit')}Ouvrir dans l'éditeur <kbd>${esc(showCombo('Shift+Enter'))}</kbd></button>` : ''}
          <button class="btn sm" data-v="versions">${ico('history')}Versions (${f.versions.length})</button><button class="btn sm" data-v="share">${ico('share')}Partager</button><button class="btn sm" data-v="dl">${ico('download')}</button>
          <button class="ib dark" data-v="close" aria-label="Fermer (Échap)">${ico('x')}</button></div>
        <div class="v-body">${i > 0 ? `<button class="v-nav l" data-v="prev" aria-label="Précédent">${ico('back')}</button>` : ''}<div class="v-doc">${DD.content(f, srcOf(f))}</div>${i < files.length - 1 ? `<button class="v-nav r" data-v="next" aria-label="Suivant">${ico('fwd')}</button>` : ''}</div>
        <div class="v-foot">${kbd('Left')} ${kbd('Right')} fichier précédent / suivant · ${kbd('Space')} ou ${kbd('Esc')} fermer · ${kbd(keysOf('file.versions')[0] || '')} versions</div></div>`;
      ov.querySelector('[data-v="close"]').focus();
    }
    ov.addEventListener('click', e => {
      const b = e.target.closest('[data-v]'); if (!b) return; const f = files[i];
      ({ close: () => closeModal(), prev: () => { i--; t.focus = files[i].id; paint(); refresh(t); }, next: () => { i++; t.focus = files[i].id; paint(); refresh(t); },
        edit: () => { closeModal(false); openEditor(f); }, versions: () => { closeModal(); S.lastFilesTab = t.id; t.focus = f.id; showDetails('versions'); }, share: () => { closeModal(false); shareDialog(f); }, dl: () => toast(`Téléchargement de « ${f.name} » (simulé)`) })[b.dataset.v]?.();
    });
    paint(); announce(`Visionneuse : ${n.name}`);
  }
  function versionViewer(n, vid, compare = false) {
    let vi = Math.max(1, n.versions.findIndex(v => v.id === vid)); let cmp = compare;
    if (n.versions.findIndex(v => v.id === vid) === 0) vi = 0;
    const ov = openModal('', { cls: 'full', type: 'viewer', onKey: e => {
      if (e.key === 'Escape') { closeModal(); return true; }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { vi = clamp(vi + (e.key === 'ArrowRight' ? 1 : -1), 0, n.versions.length - 1); paint(); return true; }
      return trapTab(e, ov);
    } });
    function paint() {
      const v = n.versions[vi], cur = n.versions[0]; const isCur = vi === 0;
      ov.innerHTML = `<div class="dw-viewer ${isCur ? '' : 'version'}" role="dialog" aria-modal="true" aria-label="Version du ${fmtDate(v.at, true)} de ${esc(n.name)}">
        ${isCur ? '' : `<div class="v-banner" role="alert">${ico('history', 'lg')}<div><b>Version du ${fmtDate(v.at, true)}</b> (${esc(v.by === ME ? 'vous' : v.by)})${v.label ? ` · « ${esc(v.label)} »` : ''}<br>Consultation seule : <b>ce n'est pas la version actuelle</b>. Rien n'est modifié tant que vous ne cliquez pas sur « Restaurer cette version ».</div>
          <span class="grow"></span><button class="btn sm primary" data-v="restore">${ico('dw-restore')}Restaurer cette version</button><button class="btn sm" data-v="cmp" aria-pressed="${cmp}">${ico('compare')}${cmp ? 'Masquer la comparaison' : 'Comparer avec l\'actuelle'}</button><button class="btn sm" data-v="cur">Revenir à la version actuelle</button></div>`}
        <div class="v-head">${fileIcon(n)}<b>${esc(n.name)}</b><span class="pill ${isCur ? 'brand' : 'warn'}">${isCur ? 'Version actuelle' : `Version ${n.versions.length - vi} sur ${n.versions.length}`}</span>
          <button class="ib dark" data-v="older" aria-label="Version plus ancienne" ${vi < n.versions.length - 1 ? '' : 'disabled'}>${ico('back')}</button><button class="ib dark" data-v="newer" aria-label="Version plus récente" ${vi > 0 ? '' : 'disabled'}>${ico('fwd')}</button>
          <span class="muted small">← plus ancienne · → plus récente</span><span class="grow"></span><button class="btn sm" data-v="dl">${ico('download')}Télécharger cette version</button><button class="ib dark" data-v="close" aria-label="Fermer (Échap)">${ico('x')}</button></div>
        <div class="v-body ${isCur ? '' : 'wm'}">${cmp && !isCur ? `<div class="v-cmp"><div><div class="v-ch old">Version du ${fmtDate(v.at, true)}</div><div class="v-doc">${DD.content(n, v.src, cur.src)}</div></div><div><div class="v-ch">Version actuelle</div><div class="v-doc">${DD.content(n, cur.src, v.src)}</div></div></div>
          <div class="v-legend"><span class="dw-chg">modifié</span> <span class="dw-ins">ajouté</span> <span class="dw-del">supprimé</span></div>` : `<div class="v-doc">${DD.content(n, v.src)}</div>`}</div></div>`;
      (ov.querySelector('[data-v="restore"]') || ov.querySelector('[data-v="close"]')).focus();
    }
    ov.addEventListener('click', e => {
      const b = e.target.closest('[data-v]'); if (!b) return; const v = n.versions[vi];
      ({ close: () => closeModal(), cmp: () => { cmp = !cmp; paint(); }, cur: () => { vi = 0; cmp = false; paint(); }, older: () => { vi++; paint(); }, newer: () => { vi--; paint(); },
        dl: () => toast(`Téléchargement de la version du ${fmtDate(v.at, true)} (simulé)`), restore: () => { closeModal(); restoreVersion(n, v); } })[b.dataset.v]?.();
    });
    paint(); announce(`Version du ${fmtDate(n.versions[vi].at, true)}, consultation seule`);
  }
  function restoreVersion(n, v) {
    const nv = { id: 'v' + Date.now(), at: now(), by: ME, label: null, src: v.src, size: v.size, note: `Restaurée depuis la version du ${fmtDate(v.at, true)}${v.label ? ' « ' + v.label + ' »' : ''}` };
    n.versions.unshift(nv); n.mtime = now(); n.modBy = ME; logAct(n, `a restauré la version du ${fmtDate(v.at, true)}`);
    done('Restauration de version', () => { n.versions = n.versions.filter(x => x !== nv); }, `Version du ${fmtDate(v.at, true)} restaurée : c'est la nouvelle version actuelle (l'ancienne reste dans l'historique)`);
  }
  function versionMenu(n, vid, anchor) {
    const v = n.versions.find(x => x.id === vid); const i = n.versions.indexOf(v); const r = anchor.getBoundingClientRect();
    openMenu([{ label: 'Consulter', icon: 'eye', run: () => versionViewer(n, vid) },
      { label: 'Comparer avec l\'actuelle', icon: 'compare', disabled: i === 0, run: () => versionViewer(n, vid, true) },
      { label: v.label ? 'Renommer la version…' : 'Nommer la version…', icon: 'dw-tag', run: () => promptDialog('Nommer la version', `Version du ${fmtDate(v.at, true)} (une version nommée est conservée)`, v.label || '', val => { const old = v.label; v.label = val.trim() || null; done('Nom de version', () => { v.label = old; }, v.label ? `Version nommée « ${v.label} »` : 'Nom de version retiré'); }) },
      { label: 'Restaurer cette version', icon: 'dw-restore', disabled: i === 0, run: () => restoreVersion(n, v) },
      { label: 'Télécharger', icon: 'download', run: () => toast('Téléchargement de la version (simulé)') }, { sep: 1 },
      { label: 'Supprimer la version…', icon: 'trash', danger: true, disabled: i === 0, run: () => dialog({ title: 'Supprimer cette version ?', body: `<p>La version du ${fmtDate(v.at, true)}${v.label ? ` « ${esc(v.label)} »` : ''} sera supprimée définitivement. Les autres versions et le fichier ne changent pas.</p>`,
        buttons: [{ label: 'Annuler' }, { label: 'Supprimer la version', danger: true, run: () => { n.versions = n.versions.filter(x => x !== v); invalidate(); renderAll(); save(); toast('Version supprimée'); } }] }) }],
    { x: Math.max(8, r.left - 180), y: r.bottom });
  }
  function openEditor(n) {
    const ov = openModal(`<div class="dw-editor" role="dialog" aria-modal="true" aria-label="Éditeur : ${esc(n.name)}">
      <div class="e-head"><span class="fi ${typeOf(n).fi}">${typeOf(n).badge}</span><b>${esc(n.name)}</b><span class="pill ok">${ico('check')} Enregistré</span><span class="muted small">Twake Docs (OnlyOffice) — éditeur simulé</span><span class="grow"></span>
        ${n.editing ? `<span class="small"><span class="avatar av-alice">A</span> ${esc(n.editing)} est aussi dans le document</span>` : ''}<button class="btn sm" data-e="close">Fermer l'éditeur <kbd>Échap</kbd></button></div>
      <div class="e-tools"><b>Accueil</b><span>Insertion</span><span>Mise en page</span><span>Révision</span><span class="sep"></span><b>B</b><i>I</i><u>S</u><span>Titre 1 ▾</span><span>Arial ▾</span><span>11 ▾</span></div>
      <div class="e-body"><div class="v-doc" contenteditable="true" spellcheck="false">${DD.content(n, srcOf(n))}</div></div></div>`, { cls: 'full', type: 'editor', sticky: true,
      onKey: e => { if (e.key === 'Escape') { finish(); return true; } return false; } });
    const doc = ov.querySelector('[contenteditable]'); const orig = doc.innerHTML;
    function finish() {
      const changed = doc.innerHTML !== orig; closeModal();
      if (changed) { const nv = { id: 'v' + Date.now(), at: now(), by: ME, label: null, src: srcOf(n), size: n.size + 200 }; n.versions.unshift(nv); n.mtime = now(); n.modBy = ME; invalidate(); renderAll(); save(); toast('Modifications enregistrées : nouvelle version créée'); }
    }
    ov.querySelector('[data-e="close"]').onclick = finish;
    doc.focus(); announce(`Éditeur : ${n.name}`);
  }
  function shareDialog(n) {
    const sh = n.shared || { members: [], link: null };
    const people = ['Alice', 'Claire', 'Paul'];
    dialog({ title: `Partager « ${n.name} »`, body: `<label class="field-label">Ajouter des personnes ou des groupes</label><input class="input" id="sh-add" placeholder="Nom, adresse ou équipe" list="sh-people"><datalist id="sh-people">${people.map(p => `<option value="${p}">`).join('')}</datalist>
      <ul class="dw-members" id="sh-list">${sh.members.map(m => `<li><span class="avatar av-${m === 'Alice' ? 'alice' : 'claire'}">${m[0]}</span>${esc(m)}<span class="grow"></span><select><option>Peut modifier</option><option>Peut lire</option></select><button class="ib" data-rm="${m}" aria-label="Retirer ${m}">${ico('x')}</button></li>`).join('')}</ul>
      <div class="sh-link"><button class="switch${sh.link ? ' on' : ''}" role="switch" aria-checked="${!!sh.link}" id="sh-ln" aria-label="Lien de partage"></button><div><b>Lien de partage</b><p class="small muted">Toute personne disposant du lien peut ${isFolder(n) ? 'voir le dossier' : 'voir le fichier'}.</p></div>
        <select id="sh-exp" aria-label="Expiration"><option value="">Sans expiration</option><option value="7">Expire dans 7 jours</option><option value="30" ${sh.link && sh.link.expires ? 'selected' : ''}>Expire dans 30 jours</option></select></div>`,
      buttons: [{ label: 'Copier le lien', run: () => { copyLink(n); return false; } }, { label: 'Annuler' }, { label: 'Enregistrer', primary: true, run: ov => {
        const members = $$('#sh-list li', ov).map(li => li.querySelector('[data-rm]').dataset.rm);
        const add = ov.querySelector('#sh-add').value.trim(); if (add && !members.includes(add)) members.push(add);
        const ln = ov.querySelector('#sh-ln').classList.contains('on'); const exp = ov.querySelector('#sh-exp').value;
        const old = n.shared; n.shared = members.length || ln ? { members, link: ln ? { since: (old && old.link && old.link.since) || now(), expires: exp ? now() + exp * 864e5 : null } : null } : null;
        logAct(n, 'a modifié le partage'); done('Partage', () => { n.shared = old; }, `Partage de « ${n.name} » mis à jour`);
      } }],
      onOpen: ov => { ov.addEventListener('click', e => { const r = e.target.closest('[data-rm]'); if (r) r.closest('li').remove(); const s = e.target.closest('#sh-ln'); if (s) { s.classList.toggle('on'); s.setAttribute('aria-checked', s.classList.contains('on')); } }); } });
  }

  // ---------------- path editing
  function editPath(t) {
    if (!t) return; const nav = $(`.dw-bc[data-tab="${t.id}"]`); if (!nav) return;
    const cur = isVirtual(t.loc) ? '' : pathStr(t.loc) + '/';
    nav.innerHTML = `<div class="dw-pathed"><input class="dw-path" value="${esc(cur)}" aria-label="Chemin du dossier" role="combobox" aria-expanded="true" aria-controls="pth-l" spellcheck="false"><div class="pth-l" id="pth-l" role="listbox"></div></div>`;
    const inp = nav.querySelector('input'), lst = nav.querySelector('.pth-l'); let idx = 0, sug = [];
    const upd = () => {
      const v = fold(inp.value.replace(/\/$/, ''));
      sug = allFolders().map(f => pathStr(f.id)).filter(p => !v || fold(p).startsWith(v) || fold(p).includes(v)).sort((a, b) => (fold(a).startsWith(v) ? 0 : 1) - (fold(b).startsWith(v) ? 0 : 1) || a.length - b.length).slice(0, 8);
      idx = clamp(idx, 0, sug.length - 1);
      lst.innerHTML = sug.map((s, i) => `<div class="pth-i${i === idx ? ' on' : ''}" data-p="${esc(s)}" role="option">${ico('folder')}${esc(s)}</div>`).join('') + `<div class="pth-hint">${kbd('Tab')} compléter · ${kbd('Enter')} ouvrir · ${kbd('Esc')} annuler</div>`;
    };
    const go = p => { const f = resolveFolder(p); cancel(); if (f) navigate(t, f.id); else toast('Dossier introuvable : ' + p); };
    const cancel = () => { inp.onblur = null; nav.innerHTML = renderCrumbs(t); focusList(t); };
    inp.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      else if (e.key === 'Enter') { e.preventDefault(); go(resolveFolder(inp.value) ? inp.value : (sug[idx] || inp.value)); }
      else if (e.key === 'Tab') { e.preventDefault(); if (sug[idx]) { inp.value = sug[idx] + '/'; upd(); } }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); idx += e.key === 'ArrowDown' ? 1 : -1; upd(); }
    });
    inp.addEventListener('input', () => { idx = 0; upd(); });
    lst.addEventListener('mousedown', e => { const p = e.target.closest('[data-p]'); if (p) { e.preventDefault(); go(p.dataset.p); } });
    inp.onblur = () => setTimeout(() => { if (document.activeElement !== inp && nav.querySelector('.dw-path')) cancel(); }, 100);
    upd(); inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
  }
  function focusFilter(t, ch) {
    const inp = $(`.dw-filter-in[data-tab="${t.id}"]`); if (!inp) return;
    inp.focus(); if (ch !== undefined) { inp.value += ch; onFilterInput(inp); } else inp.select();
  }
  function onFilterInput(inp) {
    const t = S.tabs[inp.dataset.tab]; t.filter = inp.value; t.sel = []; delete t._rows; t.focus = null;
    inp.parentElement.classList.toggle('has', !!t.filter);
    refresh(t);
    const fc = document.getElementById('fc-' + t.id); if (fc) fc.textContent = filterCount(t);
    clearTimeout(UI.annT); UI.annT = setTimeout(() => announce(t.filter ? `${plural(rows(t).length, 'élément correspond', 'éléments correspondent')} à « ${t.filter} »` : 'Filtre vidé'), 400);
  }

  // ================================================================== AI
  function aiCtx() {
    const t = ft(); if (!t) return { t: null, folder: null, targets: [] };
    return { t, folder: N[t.loc] || null, targets: t.sel.map(id => N[id]).filter(Boolean), focus: N[t.focus] };
  }
  function aiCtxHTML() {
    const c = aiCtx(); if (!c.t) return '';
    const where = c.folder ? pathStr(c.folder.id) : locName(c.t.loc);
    return `${ico('dw-eye2')}<span>${c.targets.length ? `<b>${plural(c.targets.length, 'élément sélectionné', 'éléments sélectionnés')}</b> dans ` : 'Dossier '}<b>${esc(where)}</b></span>`;
  }
  function renderAI(tab) {
    const msgs = S.ai.msgs;
    if (!msgs.length) msgs.push({ role: 'ai', text: 'Bonjour Ben. Je peux classer, renommer, partager ou retrouver vos fichiers. Je travaille sur ce que vous voyez : le dossier courant ou votre sélection. Je propose, vous validez, et tout reste annulable.' });
    return `<div class="dw-ai" id="aux-${tab.id}">
      <div class="dw-ai-h"><span class="lg agrad">${ico('sparkle')}</span><b>Assistant Twake</b><span class="pill">bêta</span><span class="grow"></span><button class="ib" data-act="ai-reset" title="Nouvelle conversation" aria-label="Nouvelle conversation">${ico('plus')}</button><button class="ib" data-act="ai" title="Fermer (${keyLabel('tool.ai')})" aria-label="Fermer l'assistant">${ico('x')}</button></div>
      <div class="dw-ai-ctx" title="Contexte transmis à l'assistant">${aiCtxHTML()}</div>
      <div class="dw-ai-msgs" id="ai-msgs" aria-live="polite">${msgs.map((m, i) => renderMsg(m, i)).join('')}</div>
      <div class="dw-ai-sugg">${aiSuggestions().map(s => `<button class="chip ai" data-ask="${esc(s)}">${esc(s)}</button>`).join('')}</div>
      <div class="dw-ai-inw"><textarea class="dw-ai-in" rows="2" placeholder="Demandez : « range ce dossier », « qui a accès à… », « renomme les factures »…" aria-label="Message à l'assistant"></textarea><button class="ib send" data-act="ai-send" aria-label="Envoyer">${ico('send')}</button></div></div>`;
  }
  function aiSuggestions() {
    const c = aiCtx(); const out = [];
    const f = c.folder;
    if (f && (f.id === 'factures' || /factur/i.test(f.name))) out.push('Renomme ces factures selon une convention');
    if (f && (f.id === 'vrac' || kids(f.id).filter(k => !isFolder(k)).length >= 6)) out.push('Range ce dossier');
    if (c.targets.length > 1) out.push(`Renomme les ${c.targets.length} éléments sélectionnés`);
    if (c.focus && !isFolder(c.focus) && typeOf(c.focus).view && !/jpg|png/.test(c.focus.ext)) out.push(`Résume « ${c.focus.name} »`);
    out.push('Qui a accès à mes fichiers ?', 'Trouve les doublons');
    if (!out.some(s => s.startsWith('Range'))) out.push('Range le dossier « En vrac »');
    return out.slice(0, 5);
  }
  function renderMsg(m, i) {
    if (m.role === 'user') return `<div class="msg user">${esc(m.text)}</div>`;
    let h = m.text ? `<div class="msg ai">${m.html ? m.text : esc(m.text)}</div>` : '';
    if (m.card) h += renderCard(m.card, i);
    return h;
  }
  function renderCard(c, i) {
    const st = c.state; const tag = st === 'applied' ? '<span class="pill ok">Appliqué</span>' : st === 'cancelled' ? '<span class="pill">Annulé</span>' : st === 'undone' ? '<span class="pill warn">Annulé après coup</span>' : '';
    const dis = st !== 'pending' ? 'disabled' : '';
    let body = '';
    if (c.kind === 'rename') body = `<table class="ai-t">${c.items.map((it, j) => `<tr><td><input type="checkbox" data-cardchk="${i}:${j}" ${it.on ? 'checked' : ''} ${dis} aria-label="Inclure ${esc(it.old)}"></td><td><span class="strike">${esc(it.old)}</span><br>${ico('fwd')} <b>${esc(it.neu)}</b></td></tr>`).join('')}</table>
      ${st === 'pending' ? `<div class="ai-conv">Convention : <select data-cardconv="${i}">${CONVS.map((cv, k) => `<option value="${k}" ${k === c.conv ? 'selected' : ''}>${esc(cv.label)}</option>`).join('')}</select></div>` : ''}`;
    if (c.kind === 'organize') body = `<div class="ai-tree">${c.groups.map((g, j) => `<div class="ai-g"><label><input type="checkbox" data-cardchk="${i}:${j}" ${g.on ? 'checked' : ''} ${dis}> ${ico('folder')} <b>${esc(g.folder)}</b> ${g.exists ? '' : '<span class="newb">nouveau</span>'}</label><ul>${g.files.map(f => `<li>${esc(N[f] ? N[f].name : '?')}</li>`).join('')}</ul></div>`).join('')}${c.keep.length ? `<div class="ai-g muted small">Laissés en place : ${c.keep.map(f => esc(N[f]?.name)).join(', ')}</div>` : ''}</div>`;
    if (c.kind === 'audit') body = `<table class="ai-t audit">${c.rows.map(r => `<tr><td>${r.warn ? `<span class="warnt">${ico('conflict')}</span>` : ico('check')}</td><td><b>${esc(r.name)}</b><br><span class="small muted">${esc(r.desc)}</span></td></tr>`).join('')}</table>
      <div class="ai-recos"><b class="small">Je propose :</b>${c.recos.map((r, j) => `<label><input type="checkbox" data-cardchk="${i}:${j}" ${r.on ? 'checked' : ''} ${dis}> ${esc(r.label)}</label>`).join('')}</div>`;
    if (c.kind === 'dups') body = `<table class="ai-t">${c.pairs.map(p => `<tr><td>${ico('compare')}</td><td><b>${esc(p.name)}</b><br><span class="small muted">${esc(p.a)}<br>${esc(p.b)}</span><br><span class="small">${esc(p.note)}</span></td></tr>`).join('')}</table>`;
    const n = c.kind === 'audit' ? c.recos.filter(r => r.on).length : c.kind === 'rename' ? c.items.filter(x => x.on).length : c.kind === 'organize' ? c.groups.filter(g => g.on).length : 0;
    const acts = c.kind === 'dups' ? `<button class="btn sm primary" data-card="${i}:sbs" ${dis}>${ico('dw-split-r')}Ouvrir côte à côte</button>`
      : `<button class="btn sm primary" data-card="${i}:apply" ${dis || (n ? '' : 'disabled')}>${c.kind === 'organize' ? `Créer et ranger (${n})` : c.kind === 'audit' ? `Appliquer (${n})` : `Renommer (${n})`}</button><button class="btn sm" data-card="${i}:cancel" ${dis}>Ignorer</button>`;
    return `<div class="ai-card ${st}"><h4>${ico(c.icon || 'sparkle')}${esc(c.title)} ${tag}</h4>${c.note ? `<p class="ai-note">${esc(c.note)}</p>` : ''}${body}<div class="acts">${acts}${st === 'applied' && c.kind !== 'dups' ? `<button class="btn sm" data-card="${i}:undo">${ico('undo')}Annuler</button>` : ''}</div></div>`;
  }
  const CONVS = [
    { label: 'AAAA-MM Émetteur - Type', f: (d, who, type, ext) => `${d.slice(0, 7)} ${who} - ${type}.${ext}` },
    { label: 'Émetteur - AAAA-MM - Type', f: (d, who, type, ext) => `${who} - ${d.slice(0, 7)} - ${type}.${ext}` },
    { label: 'Type AAAA-MM-JJ Émetteur', f: (d, who, type, ext) => `${type} ${d} ${who}.${ext}` },
  ];
  const FACT = { 'scan_0012.pdf': ['2026-02-14', 'SNCF', 'Facture'], 'facture edf mars.pdf': ['2026-03-31', 'EDF', 'Facture'], 'Free-2026-04.pdf': ['2026-04-02', 'Free', 'Facture'],
    'IMG_2041.jpg': ['2026-04-19', 'Boulangerie Martin', 'Ticket'], 'facture(1).pdf': ['2026-05-07', 'Leroy Merlin', 'Facture'], 'Facture_Orange_mai.pdf': ['2026-05-03', 'Orange', 'Facture'], 'assurance habitation.pdf': ['2026-01-10', 'MAIF', 'Attestation'] };
  function renameProposal(files, conv) {
    return files.filter(f => !isFolder(f)).map(f => {
      const k = FACT[f.name] || FACT[f.origName];
      const d = k ? k[0] : new Date(f.mtime).toISOString().slice(0, 10);
      const who = k ? k[1] : f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).replace(/\s+/g, ' ').trim();
      const type = k ? k[2] : typeOf(f).label.split(' ')[0];
      return { id: f.id, old: f.name, neu: CONVS[conv].f(d, who, type, f.ext), on: true };
    });
  }
  function askAboutTargets() {
    const c = aiCtx(); const ts = c.targets.length ? c.targets : (c.focus ? [c.focus] : []);
    if (!Object.values(S.tabs).some(t => t.kind === 'ai')) togglePanel('ai');
    setTimeout(() => { const i = $('.dw-ai-in'); if (i) { i.value = ts.length ? (ts.length > 1 ? `À propos des ${ts.length} éléments sélectionnés : ` : `À propos de « ${ts[0].name} » : `) : ''; i.focus(); } }, 40);
  }
  function askAI(q) {
    if (!q) return;
    if (!set('aiEnabled')) return toast('L\'assistant est désactivé');
    if (!Object.values(S.tabs).some(t => t.kind === 'ai')) togglePanel('ai');
    S.ai.msgs.push({ role: 'user', text: q });
    const fq = fold(q); const c = aiCtx();
    let reply;
    const folderFiles = id => kids(id).filter(k => !isFolder(k));
    if (/renomm|nomm|convention/.test(fq)) {
      let files = c.targets.filter(x => !isFolder(x)); let where = 'la sélection';
      if (files.length < 2) { const fid = c.folder && folderFiles(c.folder.id).length ? c.folder.id : 'factures'; files = folderFiles(fid); where = `« ${N[fid].name} »`; }
      const items = renameProposal(files, 0);
      reply = { role: 'ai', text: `J'ai lu ${plural(items.length, 'fichier')} de ${where} pour trouver l'émetteur, la date et le type. Voici ma proposition :`,
        card: { kind: 'rename', icon: 'edit', title: `Renommer ${plural(items.length, 'fichier')}`, note: set('aiReadContent') ? 'D\'après le contenu (date du document, émetteur).' : 'D\'après le nom et la date (lecture du contenu désactivée).', items, conv: 0, state: 'pending' } };
    } else if (/rang|class|tri|organis/.test(fq)) {
      const fid = /vrac/.test(fq) || !c.folder || !folderFiles(c.folder.id).length ? 'vrac' : c.folder.id;
      reply = { role: 'ai', text: `Je propose de ranger « ${N[fid].name} » ainsi. Rien ne bouge tant que vous n'avez pas validé :`, card: organizeProposal(fid) };
    } else if (/acces|partag|qui/.test(fq)) {
      reply = { role: 'ai', text: 'J\'ai passé en revue ce que vous partagez :', card: auditProposal() };
    } else if (/doublon|double|identique/.test(fq)) {
      reply = { role: 'ai', text: 'Deux cas méritent un coup d\'œil :', card: { kind: 'dups', icon: 'compare', title: 'Doublons probables', state: 'pending', pairs: [
        { name: 'Budget 2027.xlsx', a: 'Mon Drive › Projets › Twake Desktop NG', b: 'Direction › Budget', note: 'Même nom, contenus différents à 12 % : la version de Direction est plus récente.' },
        { name: 'logo.png ≈ Logo Twake.png', a: 'Mon Drive › Projets › Site web › assets', b: 'Équipe Produit › Charte graphique', note: 'Images identiques à 98 %.' }] } };
    } else if (/resum/.test(fq) && c.focus && !isFolder(c.focus)) {
      const ps = DD.paragraphs(c.focus);
      reply = { role: 'ai', html: true, text: `<b>${esc(c.focus.name)}</b> en trois points :<ul>${ps.slice(0, 3).map(p => `<li>${esc(p)}</li>`).join('')}</ul><span class="small muted">Source : le fichier lui-même (version actuelle, ${fmtDate(c.focus.mtime, true)}).</span>` };
    } else {
      reply = { role: 'ai', text: 'Dans cette maquette, je sais : renommer selon une convention, ranger un dossier, auditer les partages, trouver les doublons, résumer un fichier. Essayez une suggestion ci-dessous.' };
    }
    S.ai.msgs.push(reply);
    renderAll();
    const box = $('#ai-msgs'); if (box) box.scrollTop = box.scrollHeight;
    if (reply.card && !set('aiConfirm') && reply.card.kind !== 'dups') applyCard(S.ai.msgs.length - 1);
    announce('Réponse de l\'assistant');
  }
  function organizeProposal(fid) {
    const files = kids(fid).filter(k => !isFolder(k));
    const MAP = { 'devis-plombier.pdf': 'Factures et devis', 'facture-garage.pdf': 'Factures et devis', 'scan20261104.pdf': 'Factures et devis', 'CV Ben 2026.pdf': 'Papiers personnels', 'photo-identité.jpg': 'Papiers personnels',
      'contrat-location-voiture.pdf': 'Papiers personnels', 'IMG_8812.jpg': 'Photos', 'présentation-client.pptx': 'Travail', 'budget vacances.xlsx': 'Budget' };
    const byType = f => ({ pdf: 'Documents PDF', jpg: 'Images', png: 'Images', xlsx: 'Tableurs', pptx: 'Présentations', docx: 'Documents', md: 'Notes', txt: 'Notes' }[f.ext] || null);
    const groups = {}; const keep = [];
    files.forEach(f => { const g = fid === 'vrac' ? MAP[f.name] : byType(f); if (g) (groups[g] = groups[g] || []).push(f.id); else keep.push(f.id); });
    return { kind: 'organize', icon: 'folder', title: `Ranger ${plural(files.length - keep.length, 'fichier')} dans ${plural(Object.keys(groups).length, 'dossier')}`, note: fid === 'vrac' ? 'Classement d\'après le contenu (un devis, un CV, une pièce d\'identité…).' : 'Classement par type de fichier.', state: 'pending', fid,
      groups: Object.entries(groups).map(([folder, fs]) => ({ folder, files: fs, on: true, exists: kids(fid).some(k => isFolder(k) && k.name === folder) })), keep };
  }
  function auditProposal() {
    const mine = all().filter(n => n.shared && n.owner === ME && alive(n));
    const rows = mine.map(n => ({ name: pathStr(n.id).replace(/^Mon Drive\//, ''), warn: !!(n.shared.link && !n.shared.link.expires),
      desc: [n.shared.members.length ? `${n.shared.members.join(', ')} (modification)` : '', n.shared.link ? `lien public depuis ${fmtDate(n.shared.link.since)}${n.shared.link.expires ? `, expire le ${fmtDate(n.shared.link.expires)}` : ', sans expiration'}` : ''].filter(Boolean).join(' · ') }));
    const recos = [];
    mine.filter(n => n.shared.link && !n.shared.link.expires).forEach(n => recos.push({ label: `Désactiver le lien public de « ${n.name} » (ouvert 2 fois en 8 mois)`, on: true, id: n.id, op: 'unlink' }));
    mine.filter(n => n.shared.members.includes('Claire')).forEach(n => recos.push({ label: `Retirer Claire de « ${n.name} » (pas d'ouverture depuis 4 mois)`, on: false, id: n.id, op: 'rm:Claire' }));
    return { kind: 'audit', icon: 'shield', title: `${plural(mine.length, 'élément partagé', 'éléments partagés')}, ${plural(rows.filter(r => r.warn).length, 'point', 'points')} d'attention`, state: 'pending', rows, recos };
  }
  function applyCard(i) {
    const m = S.ai.msgs[i]; const c = m.card; if (!c || c.state !== 'pending') return;
    let undoFn, msg;
    if (c.kind === 'rename') {
      const prev = []; c.items.filter(x => x.on && N[x.id]).forEach(x => { const n = N[x.id]; prev.push({ n, name: n.name, ext: n.ext }); n.origName = n.origName || n.name; n.name = uniqueName(n.parent, x.neu, n.id); n.ai = true; logAct(n, 'a renommé (assistant)'); });
      undoFn = () => prev.forEach(p => { p.n.name = p.name; p.n.ext = p.ext; p.n.ai = false; }); msg = `${plural(prev.length, 'fichier renommé', 'fichiers renommés')} par l'assistant`;
    } else if (c.kind === 'organize') {
      const created = [], moved = [];
      c.groups.filter(g => g.on).forEach(g => {
        let f = kids(c.fid).find(k => isFolder(k) && k.name === g.folder);
        if (!f) { f = newNode(c.fid, g.folder, 'folder', { ai: true }); created.push(f.id); }
        g.files.forEach(id => { const n = N[id]; if (n) { moved.push({ n, parent: n.parent }); n.parent = f.id; n.ai = true; } });
      });
      undoFn = () => { moved.forEach(x => { x.n.parent = x.parent; x.n.ai = false; }); created.forEach(id => delete N[id]); };
      msg = `${plural(moved.length, 'fichier rangé', 'fichiers rangés')} dans ${plural(c.groups.filter(g => g.on).length, 'dossier')}`;
      const t = ft(); if (t.loc !== c.fid) navigate(t, c.fid);
    } else if (c.kind === 'audit') {
      const prev = []; c.recos.filter(r => r.on).forEach(r => { const n = N[r.id]; if (!n) return; prev.push({ n, sh: JSON.parse(JSON.stringify(n.shared)) });
        if (r.op === 'unlink') n.shared.link = null; else n.shared.members = n.shared.members.filter(x => x !== r.op.slice(3));
        if (!n.shared.link && !n.shared.members.length) n.shared = null; n.ai = true; logAct(n, 'a modifié le partage (assistant)'); });
      undoFn = () => prev.forEach(p => { p.n.shared = p.sh; p.n.ai = false; }); msg = `${plural(prev.length, 'partage modifié', 'partages modifiés')} par l'assistant`;
    }
    c.state = 'applied';
    done('Action de l\'assistant', () => { undoFn(); c.state = 'undone'; }, msg);
  }

  // ================================================================== EVENTS
  function comboOf(e) {
    if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock'].includes(e.key)) return null;
    let k = e.key;
    const printable = k.length === 1 && k !== ' ';
    if (k === ' ' || e.code === 'Space') k = 'Space';
    else if (k.startsWith('Arrow')) k = k.slice(5);
    else if (k === 'Escape') k = 'Esc';
    else if (/^Digit\d$/.test(e.code) && (e.ctrlKey || e.altKey || e.metaKey) && !'-=+'.includes(k)) k = e.code.slice(5);
    else if (printable) k = k.toUpperCase();
    const parts = [];
    if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey && !(printable && !/^[A-Z0-9]$/.test(k))) parts.push('Shift');
    parts.push(k); return parts.join('+');
  }
  const isText = el => el && (el.tagName === 'INPUT' && !['checkbox', 'range', 'radio', 'button'].includes(el.type) || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
  function listScope() { const a = document.activeElement; return !a || a === document.body || a === root || (a.classList && a.classList.contains('dw-view')) || (a.matches && a.matches('.dw-group, .dw-tabbody, .dw-files')); }

  document.addEventListener('keydown', e => {
    if (!root.isConnected) return;
    if (UI.menus.length) { menuKey(e); return; }
    if (UI.modal) { if (UI.modal.onKey && UI.modal.onKey(e)) { e.preventDefault(); return; } if (UI.modal) return; }
    const combo = comboOf(e); if (!combo) return;
    const a = document.activeElement;
    if (isText(a)) {
      if (a.classList.contains('dw-filter-in')) {
        const t = S.tabs[a.dataset.tab];
        if (e.key === 'Escape') { e.preventDefault(); if (a.value) { a.value = ''; onFilterInput(a); } else focusList(t); return; }
        if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); focusList(t); if (e.key === 'Enter' && rows(t).length === 1) openTargets(false); return; }
      }
      if (a.classList.contains('dw-ai-in') && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const v = a.value.trim(); a.value = ''; askAI(v); return; }
      if (a.classList.contains('dw-ai-in') && e.key === 'Escape') { e.preventDefault(); focusList(ft()); return; }
      const id = COMBOS[combo];
      if (id && CMD[id].scope === G && /^(Ctrl|Alt)\+/.test(combo) && !['Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+Left', 'Ctrl+Right'].includes(combo)) { e.preventDefault(); run(id); }
      return;
    }
    // Alt+1..9: tab n
    if (/^Alt\+[1-9]$/.test(combo)) { e.preventDefault(); activateTabN(+combo.slice(4) - 1); return; }
    const id = COMBOS[combo];
    const inList = listScope();
    if (inList && id && ['file.copy', 'file.cut', 'file.paste'].includes(id) && ['Ctrl+C', 'Ctrl+X', 'Ctrl+V'].includes(combo)) {
      // let the browser fire copy/cut/paste (system clipboard); fall back to the internal clipboard if it doesn't
      UI.clipPending = id; setTimeout(() => { if (UI.clipPending === id) { UI.clipPending = null; run(id); } }, 60); return;
    }
    if (id && (CMD[id].scope === G || inList)) {
      if (!inList && ['Space', 'Enter'].includes(combo) && a && a.tagName === 'BUTTON') return; // let buttons work
      e.preventDefault(); run(id); return;
    }
    // typing → filter or jump
    if (inList && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && e.key !== ' ') {
      const t = ft(); if (!t) return;
      e.preventDefault();
      if (set('typing') === 'filter') focusFilter(t, e.key);
      else { clearTimeout(UI.typeT); UI.typeBuf += fold(e.key); UI.typeT = setTimeout(() => { UI.typeBuf = ''; }, 800); const r = rows(t); const hit = r.find(x => fold(x.n.name).startsWith(UI.typeBuf)); if (hit) { t.focus = hit.n.id; refresh(t); announce(hit.n.name); } }
    }
  });

  // ---- system clipboard
  function onCopyCut(e, mode) {
    if (UI.modal || isText(document.activeElement) || !listScope()) return;
    const ts = targets(ft()); if (!ts.length) return;
    UI.clipPending = null; e.preventDefault();
    const links = ts.map(linkOf);
    e.clipboardData.setData('text/plain', ts.length === 1 ? links[0] : ts.map((n, i) => `${n.name}\t${links[i]}`).join('\n'));
    e.clipboardData.setData('text/uri-list', links.join('\r\n'));
    e.clipboardData.setData('application/x-dw-items', JSON.stringify({ mode, ids: ts.map(n => n.id) }));
    clip(mode);
  }
  document.addEventListener('copy', e => onCopyCut(e, 'copy'));
  document.addEventListener('cut', e => onCopyCut(e, 'cut'));
  document.addEventListener('paste', e => {
    if (UI.modal || isText(document.activeElement) || !listScope()) return;
    UI.clipPending = null; e.preventDefault();
    const t = ft(); const cd = e.clipboardData;
    const files = Array.from((cd && cd.files) || []);
    if (files.length) {
      const stamp = new Date(now()).toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
      return uploadEntries(t.loc, files.map((f, i) => ({ name: /^image\.\w+$/.test(f.name) || !f.name ? `Image collée ${stamp}${i ? ' ' + (i + 1) : ''}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}` : f.name, size: f.size, kind: 'file' })));
    }
    const ext = cd && cd.getData('application/x-dw-items');
    if (ext) { try { const c = JSON.parse(ext); if (c.ids.some(id => N[id])) S.clip = c; } catch (err) { /* ignore */ } }
    if (S.clip) return paste(t);
    const txt = cd && cd.getData('text/plain');
    if (txt && txt.trim()) return uploadEntries(t.loc, [{ name: 'Texte collé.txt', size: txt.length, kind: 'file' }]);
    toast('Le presse-papiers est vide');
  });

  // mouse: activate group on interaction
  root.addEventListener('mousedown', e => {
    const g = e.target.closest('.dw-group'); if (g) activateGroupEl(g);
    // row interactions
    const row = e.target.closest('.dw-row[data-id], .dw-card[data-id], .dw-ci[data-id]');
    if (row && e.button === 0 && !e.target.closest('input, .tw, button')) {
      const t = S.tabs[row.closest('.dw-files').dataset.tab]; const id = row.dataset.id;
      if (row.classList.contains('dw-ci') && row.dataset.col !== t.loc) { // earlier column in Miller view
        e.preventDefault(); const n = N[id]; if (isFolder(n)) navigate(t, n.id); else navigate(t, row.dataset.col, { focus: id }); return;
      }
      if (e.shiftKey) { t.focus = id; t.implicitSel = false; rangeFromAnchor(t); }
      else if (e.ctrlKey || e.metaKey) { t.focus = id; t.implicitSel = false; t.sel = t.sel.includes(id) ? t.sel.filter(x => x !== id) : [...t.sel, id]; t.anchor = id; }
      else { t.focus = id; if (!t.sel.includes(id) || t.sel.length === 1) { t.sel = [id]; t.implicitSel = true; } t.anchor = id; }
      UI.pendingSingle = !e.shiftKey && !e.ctrlKey ? id : null;
      softRefresh(t); deferFocus(t);
      if (set('clickOpen') === 'single' && !e.shiftKey && !e.ctrlKey) { const n = N[id]; setTimeout(() => openItem(t, n, false), 0); }
    } else if (e.button === 0 && e.target.closest('.dw-listwrap') && !e.target.closest('.dw-row, .dw-card, .dw-ci, button, input')) {
      const t = S.tabs[e.target.closest('.dw-files').dataset.tab]; if (t.sel.length) { t.sel = []; t.implicitSel = false; refresh(t); } deferFocus(t);
    }
  });
  function activateGroupEl(g) {
    if (!g || g.dataset.group === S.activeGroup || !findGroup(g.dataset.group)) return;
    S.activeGroup = g.dataset.group; const t = S.tabs[findGroup(S.activeGroup).active];
    $$('.dw-group', root).forEach(x => x.classList.toggle('active', x === g));
    if (t.kind === 'files') { S.lastFilesTab = t.id; $('#dw-side').innerHTML = renderSide(); renderAux(); renderStatus(); updateHash(); }
    save();
  }
  root.addEventListener('focusin', e => { const g = e.target.closest('.dw-group'); if (g) activateGroupEl(g); });
  function rangeFromAnchor(t) { const r = rows(t); const a = r.findIndex(x => x.n.id === (t.anchor || t.focus)), b = r.findIndex(x => x.n.id === t.focus); const [lo, hi] = a < b ? [a, b] : [b, a]; t.sel = r.slice(Math.max(lo, 0), hi + 1).map(x => x.n.id); }
  root.addEventListener('mouseup', e => {
    const row = e.target.closest('.dw-row[data-id], .dw-card[data-id]');
    if (row && UI.pendingSingle === row.dataset.id && e.button === 0) { const t = S.tabs[row.closest('.dw-files').dataset.tab]; if (t.sel.length > 1 && !UI.dragging) { t.sel = [row.dataset.id]; softRefresh(t); } }
    UI.pendingSingle = null;
  });
  root.addEventListener('dblclick', e => {
    const row = e.target.closest('.dw-row[data-id], .dw-card[data-id], .dw-ci[data-id]'); if (!row || e.target.closest('input, button')) return;
    const t = S.tabs[row.closest('.dw-files').dataset.tab]; const n = N[row.dataset.id];
    if (t.loc === 'v:trash') { if (!isFolder(n)) previewItem(t, n); return; }
    if (set('clickOpen') === 'double') openItem(t, n, false);
  });
  root.addEventListener('contextmenu', e => {
    const files = e.target.closest('.dw-files'); if (!files || e.target.closest('input')) return;
    e.preventDefault(); const t = S.tabs[files.dataset.tab];
    const row = e.target.closest('[data-id]');
    if (row && N[row.dataset.id] && e.target.closest('.dw-listwrap')) {
      const id = row.dataset.id; if (!t.sel.includes(id)) { t.sel = [id]; t.anchor = id; } t.focus = id; refresh(t);
      openMenu(fileMenu(t, N[id]), { x: e.clientX, y: e.clientY }, { kbd: false, opener: document.getElementById('ls-' + t.id) });
    } else if (e.target.closest('.dw-listwrap')) openMenu(bgMenu(t), { x: e.clientX, y: e.clientY }, { kbd: false, opener: document.getElementById('ls-' + t.id) });
  });
  document.addEventListener('mousedown', e => { if (UI.menus.length && !e.target.closest('.dw-menu')) closeMenus(); }, true);

  root.addEventListener('click', e => {
    const tgt = e.target;
    const cbx = tgt.closest('[data-cb]'); if (cbx) { const t = S.tabs[cbx.closest('.dw-files').dataset.tab]; const id = cbx.dataset.cb; if (t.implicitSel) { t.sel = []; t.implicitSel = false; } t.sel = cbx.checked ? [...new Set([...t.sel, id])] : t.sel.filter(x => x !== id); t.focus = id; t.anchor = id; refresh(t); return; }
    const cba = tgt.closest('[data-cball]'); if (cba) { const t = S.tabs[cba.dataset.cball]; t.implicitSel = false; t.sel = cba.checked ? rows(t).map(r => r.n.id) : []; refresh(t); return; }
    const tw = tgt.closest('[data-tw]'); if (tw) { const t = S.tabs[tw.closest('.dw-files').dataset.tab]; const id = tw.dataset.tw; t.expanded = t.expanded.includes(id) ? t.expanded.filter(x => x !== id) : [...t.expanded, id]; t.focus = id; invalidate(); refresh(t); return; }
    const stw = tgt.closest('[data-sidetw]'); if (stw) { const id = stw.dataset.sidetw; S.sideExpanded = S.sideExpanded.includes(id) ? S.sideExpanded.filter(x => x !== id) : [...S.sideExpanded, id]; $('#dw-side').innerHTML = renderSide(); save(); return; }
    const nav = tgt.closest('[data-nav]'); if (nav) {
      const files = nav.closest('.dw-files'); const t = files ? S.tabs[files.dataset.tab] : ft();
      if (e.ctrlKey || e.button === 1) { const g = groupOfTab(t.id); const id = newFilesTab(nav.dataset.nav); g.tabs.push(id); g.active = id; renderAll(); return; }
      navigate(t, nav.dataset.nav); return;
    }
    const cm = tgt.closest('[data-crumbmenu]'); if (cm) { const t = S.tabs[cm.closest('.dw-files').dataset.tab]; const subs = kids(cm.dataset.crumbmenu).filter(isFolder).sort((a, b) => collator().compare(a.name, b.name)); const r = cm.getBoundingClientRect();
      openMenu(subs.length ? subs.map(s => ({ label: s.name, icon: 'folder', check: undefined, run: () => navigate(t, s.id) })) : [{ label: 'Aucun sous-dossier', disabled: true }], { x: r.left, y: r.bottom + 2 }, { opener: cm }); return; }
    const more = tgt.closest('[data-crumbmore]'); if (more) { const t = S.tabs[more.closest('.dw-files').dataset.tab]; const r = more.getBoundingClientRect(); openMenu(more.dataset.crumbmore.split(',').map(id => ({ label: N[id].name, icon: 'folder', run: () => navigate(t, id) })), { x: r.left, y: r.bottom + 2 }, { opener: more }); return; }
    const srt = tgt.closest('[data-sort]'); if (srt) { setSort(S.tabs[srt.closest('.dw-files').dataset.tab], srt.dataset.sort); return; }
    const tab = tgt.closest('.dw-tab[data-tab]');
    const ct = tgt.closest('[data-closetab]'); if (ct) { closeTab(ct.dataset.closetab); return; }
    if (tab) { const g = groupOfTab(tab.dataset.tab); g.active = tab.dataset.tab; S.activeGroup = g.id; if (S.tabs[g.active].kind === 'files') S.lastFilesTab = g.active; renderAll(); return; }
    const dt = tgt.closest('[data-dtab]'); if (dt) { S.detailsTab = dt.dataset.dtab; renderAux(); save(); return; }
    const va = tgt.closest('[data-vact]'); if (va) { const n = auxTarget(); if (va.dataset.vact === 'view') versionViewer(n, va.dataset.ver); else versionMenu(n, va.dataset.ver, va); return; }
    const ask = tgt.closest('[data-ask]'); if (ask) { askAI(ask.dataset.ask); return; }
    const card = tgt.closest('[data-card]'); if (card) { const [i, op] = card.dataset.card.split(':'); const c = S.ai.msgs[+i].card;
      if (op === 'apply') applyCard(+i); else if (op === 'cancel') { c.state = 'cancelled'; renderAll(); } else if (op === 'undo') undo();
      else if (op === 'sbs') { const t = ft(); navigate(t, 'tdng'); const id = newFilesTab('team-direction'); S.tabs[id].loc = (all().find(n => n.name === 'Budget' && rootOf(n).id === 'team-direction') || {}).id || 'team-direction'; dockTab(id, groupOfTab(t.id).id, 'right'); c.state = 'applied'; renderAll(); toast('Deux dossiers ouverts côte à côte'); }
      return; }
    const act = tgt.closest('[data-act]'); if (!act) return;
    const t = act.closest('.dw-files') ? S.tabs[act.closest('.dw-files').dataset.tab] : ft();
    const r = act.getBoundingClientRect();
    const A = {
      sidebar: () => run('view.sidebar'), palette: () => openPalette(''), settings: () => openSettings(), help: () => openHelp(), ai: () => togglePanel('ai'),
      'preset-menu': () => openMenu(presetMenu(), { x: r.left, y: r.bottom + 4 }, { opener: act }),
      'new-menu': () => openMenu(newDocItems(ft()), { x: r.left, y: r.bottom + 4 }, { opener: act }),
      'view-menu': () => openMenu(viewMenuItems(t), { x: r.right - 260, y: r.bottom + 4 }, { opener: act }),
      'group-menu': () => openMenu(groupMenu(act.dataset.g), { x: r.right - 260, y: r.bottom + 4 }, { opener: act }),
      'tab-new': () => { S.activeGroup = act.closest('.dw-group').dataset.group; newTab(); },
      back: () => goHist(t, -1), fwd: () => goHist(t, 1), up: () => goParent(t),
      view: () => setView(t, act.dataset.v), 'view-quick': () => setView(t, t.view === 'list' ? 'thumbs' : 'list'),
      rec: () => { t.recursive = !t.recursive; invalidate(); renderAll(); }, 'clear-filter': () => { t.filter = ''; invalidate(); renderAll(); },
      'edit-path': () => editPath(t), 'sel-clear': () => { t.sel = []; refresh(t); },
      share: () => run('file.share'), download: () => run('file.download'), 'move-to': () => openPalette('', 'file.moveTo'), rename: () => run('file.rename'), trash: () => run('file.trash'),
      restore: () => run('trash.restore'), 'restore-to': () => openPalette('', 'trash.restoreTo'), destroy: () => run('file.destroy'), 'ask-ai': () => askAboutTargets(),
      'paste-here': () => paste(t), 'clip-clear': () => { S.clip = null; renderAll(); },
      'trash-drive': () => { t.trashDrive = act.dataset.v; invalidate(); renderAll(); }, 'trash-empty': () => emptyTrash(),
      'd-view': () => { const n = auxTarget(); n && !isFolder(n) && previewItem(S.tabs[S.lastFilesTab], n); }, 'd-edit': () => { const n = auxTarget(); n && openEditor(n); },
      'd-share': () => { const n = auxTarget(); n && shareDialog(n); }, 'd-fav': () => { const n = auxTarget(); n && toggleFav([n]); },
      'ai-send': () => { const i = $('.dw-ai-in'); const v = i.value.trim(); i.value = ''; askAI(v); }, 'ai-reset': () => { S.ai.msgs = []; renderAll(); },
    };
    A[act.dataset.act] && A[act.dataset.act]();
  });
  root.addEventListener('change', e => {
    const ch = e.target.closest('[data-cardchk]'); if (ch) { const [i, j] = ch.dataset.cardchk.split(':').map(Number); const c = S.ai.msgs[i].card; (c.items || c.groups || c.recos)[j].on = ch.checked; renderAll(); return; }
    const cv = e.target.closest('[data-cardconv]'); if (cv) { const i = +cv.dataset.cardconv; const c = S.ai.msgs[i].card; c.conv = +cv.value; const prev = c.items; c.items = renameProposal(prev.map(x => N[x.id]), c.conv).map((x, k) => ({ ...x, on: prev[k].on })); renderAll(); }
  });
  root.addEventListener('input', e => {
    if (e.target.classList.contains('dw-filter-in')) onFilterInput(e.target);
    const z = e.target.closest('[data-zoom]'); if (z) { const t = S.tabs[z.dataset.zoom]; t.zoom[t.view] = +z.value; refresh(t); $('#zv-' + t.id).textContent = Math.round(+z.value * 100) + '%'; }
  });

  // ---- drag & drop: files, tabs, files from the desktop
  const dropInd = document.createElement('div'); dropInd.className = 'dw-dropind'; dropInd.hidden = true; document.body.appendChild(dropInd);
  root.addEventListener('dragstart', e => {
    const tab = e.target.closest('.dw-tab[data-tab]');
    if (tab) { e.dataTransfer.setData('application/x-dw-tab', tab.dataset.tab); e.dataTransfer.effectAllowed = 'move'; UI.dragTab = tab.dataset.tab; return; }
    const row = e.target.closest('[data-id]'); if (!row || !row.closest('.dw-files')) return;
    const t = S.tabs[row.closest('.dw-files').dataset.tab]; const id = row.dataset.id;
    const ids = t.sel.includes(id) ? t.sel.slice() : [id];
    e.dataTransfer.setData('application/x-dw-items', JSON.stringify(ids)); e.dataTransfer.effectAllowed = 'copyMove';
    // to other applications: links; to the desktop (Chrome): a download of the file
    const links = ids.map(x => linkOf(N[x])); e.dataTransfer.setData('text/uri-list', links.join('\r\n')); e.dataTransfer.setData('text/plain', links.join('\n'));
    if (ids.length === 1 && !isFolder(N[id])) e.dataTransfer.setData('DownloadURL', `application/octet-stream:${N[id].name}:data:text/plain;base64,${btoa(unescape(encodeURIComponent('Contenu simulé de « ' + N[id].name + ' » (maquette Twake Drive)\n')))}`);
    UI.dragging = ids;
    const g = document.createElement('div'); g.className = 'dw-dragghost'; g.textContent = ids.length > 1 ? plural(ids.length, 'élément') : N[id].name; document.body.appendChild(g); e.dataTransfer.setDragImage(g, 10, 10); setTimeout(() => g.remove(), 0);
  });
  function endDrag() { UI.dragging = null; UI.dragTab = null; clearDrop(); }
  root.addEventListener('dragend', endDrag);
  function clearDrop() { $$('.drop-hl, .springing', root).forEach(x => x.classList.remove('drop-hl', 'springing')); $$('.dw-dz', root).forEach(x => x.remove()); dropInd.hidden = true; clearTimeout(UI.springT); UI.springEl = null; }
  function zoneOf(g, e) { const r = g.getBoundingClientRect(); const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height; if (x < 0.22) return 'left'; if (x > 0.78) return 'right'; if (y < 0.22) return 'top'; if (y > 0.78) return 'bottom'; return 'center'; }
  function showInd(e, html, bad) { dropInd.hidden = false; dropInd.classList.toggle('bad', !!bad); if (dropInd.innerHTML !== html) dropInd.innerHTML = html; dropInd.style.left = (e.clientX + 16) + 'px'; dropInd.style.top = (e.clientY + 18) + 'px'; }
  // spring-loaded folders and tabs: hovering ~0.9 s during a drag opens them
  function spring(e) {
    const el = e.target.closest('.dw-row[data-drop], .dw-card[data-drop], .dw-ci[data-drop], .dw-tab[data-tab], .dw-si');
    if (el === UI.springEl) return;
    clearTimeout(UI.springT); if (UI.springEl) UI.springEl.classList.remove('springing'); UI.springEl = el; if (!el) return;
    if (el.classList.contains('dw-si') && !el.querySelector('[data-sidetw]')) return;
    el.classList.add('springing');
    UI.springT = setTimeout(() => {
      el.classList.remove('springing'); UI.springEl = null;
      if (el.classList.contains('dw-tab')) { const g = groupOfTab(el.dataset.tab); if (g && g.active !== el.dataset.tab) { g.active = el.dataset.tab; S.activeGroup = g.id; renderAll(); } return; }
      if (el.classList.contains('dw-si')) { const id = el.querySelector('[data-sidetw]').dataset.sidetw; if (!S.sideExpanded.includes(id)) { S.sideExpanded.push(id); $('#dw-side').innerHTML = renderSide(); } return; }
      const files = el.closest('.dw-files'); const id = el.dataset.drop; if (!files || (UI.dragging && UI.dragging.includes(id))) return;
      navigate(S.tabs[files.dataset.tab], id); announce('Dossier ouvert pendant le glisser : ' + N[id].name);
    }, 900);
  }
  root.addEventListener('dragover', e => {
    const types = Array.from(e.dataTransfer.types);
    if (types.includes('application/x-dw-tab')) {
      const g = e.target.closest('.dw-group'); if (!g) return; e.preventDefault();
      const z = zoneOf(g, e); let dz = g.querySelector('.dw-dz'); if (!dz) { dz = document.createElement('div'); dz.className = 'dw-dz'; g.appendChild(dz); }
      $$('.dw-dz', root).forEach(x => { if (x !== dz) x.remove(); });
      const st = { left: 'left:0;top:0;bottom:0;width:50%', right: 'right:0;top:0;bottom:0;width:50%', top: 'left:0;right:0;top:0;height:50%', bottom: 'left:0;right:0;bottom:0;height:50%', center: 'inset:0' }[z];
      dz.setAttribute('style', st); dz.dataset.label = { left: 'À gauche', right: 'À droite', top: 'En haut', bottom: 'En bas', center: 'Empiler en onglet' }[z]; return;
    }
    const items = types.includes('application/x-dw-items'), osFiles = !items && types.includes('Files');
    if (!items && !osFiles) return;
    e.preventDefault(); spring(e);
    const d = e.target.closest('[data-drop]'); $$('.drop-hl', root).forEach(x => { if (x !== d) x.classList.remove('drop-hl'); });
    const dest = d && d.dataset.drop;
    const n = UI.dragging ? UI.dragging.length : 0;
    let bad = !dest;
    if (items && dest && UI.dragging) bad = UI.dragging.includes(dest) || UI.dragging.some(id => isAncestor(id, dest)) || UI.dragging.every(id => N[id] && N[id].parent === dest) && !(e.ctrlKey || e.altKey);
    if (bad) { e.dataTransfer.dropEffect = 'none'; if (e.target.closest('#dw-ws, #dw-side')) showInd(e, osFiles ? 'Déposez dans un dossier où vous pouvez écrire' : (dest ? 'Déjà dans ce dossier' : 'Impossible de déposer ici'), true); else dropInd.hidden = true; return; }
    const copy = osFiles || e.ctrlKey || e.altKey;
    e.dataTransfer.dropEffect = copy ? 'copy' : 'move'; d.classList.add('drop-hl');
    showInd(e, osFiles ? `${ico('dw-upload')} Téléverser dans <b>${esc(N[dest].name)}</b>`
      : `${ico(copy ? 'dw-copy' : 'dw-move')} ${copy ? 'Copier' : 'Déplacer'} ${n > 1 ? plural(n, 'élément') : ''} vers <b>${esc(N[dest].name)}</b>${copy ? '' : ' <span>· Ctrl : copier</span>'}`);
  });
  root.addEventListener('dragleave', e => { if (!e.relatedTarget || !root.contains(e.relatedTarget)) clearDrop(); });
  root.addEventListener('drop', e => {
    const types = Array.from(e.dataTransfer.types); e.preventDefault();
    if (types.includes('application/x-dw-tab')) {
      const tid = e.dataTransfer.getData('application/x-dw-tab'); const g = e.target.closest('.dw-group'); clearDrop(); if (!g || !tid) return;
      const z = zoneOf(g, e); const src = groupOfTab(tid);
      if (src && src.id === g.dataset.group && (z === 'center' || src.tabs.length === 1)) return;
      dockTab(tid, g.dataset.group, z); if (S.tabs[tid].kind === 'files') S.lastFilesTab = tid; renderAll(); announce('Onglet déplacé'); return;
    }
    const d = e.target.closest('[data-drop]'); const dest = d && d.dataset.drop; const copy = e.ctrlKey || e.altKey;
    if (types.includes('application/x-dw-items')) {
      const ids = JSON.parse(e.dataTransfer.getData('application/x-dw-items')); endDrag(); if (!dest) return;
      if (ids.includes(dest) || (!copy && ids.every(id => N[id] && N[id].parent === dest))) return;
      moveItems(ids.map(id => N[id]).filter(Boolean), dest, copy); return;
    }
    if (types.includes('Files')) {
      endDrag(); if (!dest) return toast('Déposez les fichiers dans un dossier où vous pouvez écrire');
      readDrop(e.dataTransfer).then(entries => uploadEntries(dest, entries));
    }
  });
  // dropping files outside the app must not navigate away from the page
  window.addEventListener('dragover', e => { if (!root.contains(e.target)) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; } });
  window.addEventListener('drop', e => { if (!root.contains(e.target)) e.preventDefault(); });
  // ---- splitter resize
  root.addEventListener('mousedown', e => {
    const gut = e.target.closest('[data-gsplit]'); if (!gut) return; e.preventDefault();
    let node; walk(S.layout, n => { if (n.id === gut.dataset.gsplit) node = n; });
    const i = +gut.dataset.i; const cont = gut.parentElement; const rect = cont.getBoundingClientRect(); const row = node.dir === 'row';
    const cells = Array.from(cont.children).filter(c => c.classList.contains('dw-cell'));
    const tot = node.sizes[i - 1] + node.sizes[i];
    const before = node.sizes.slice(0, i - 1).reduce((a, b) => a + b, 0);
    document.body.classList.add(row ? 'dw-resizing-c' : 'dw-resizing-r');
    const mv = ev => { const p = row ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height; const a = clamp(p - before, 0.08, tot - 0.08); node.sizes[i - 1] = a; node.sizes[i] = tot - a; cells[i - 1].style.flex = `${a} 1 0`; cells[i].style.flex = `${tot - a} 1 0`; };
    const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); document.body.classList.remove('dw-resizing-c', 'dw-resizing-r'); save(); };
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
  });

  // ---- mockup strip
  document.getElementById('mk-notes')?.addEventListener('click', () => document.body.classList.toggle('show-notes'));
  document.getElementById('mk-reset')?.addEventListener('click', () => { resetting = true; clearTimeout(saveT); localStorage.removeItem(KEY); localStorage.removeItem(KEYD); history.replaceState(null, '', location.pathname + location.search); location.reload(); });
  window.addEventListener('hashchange', fromHash);
  function fromHash() {
    const h = decodeURI(location.hash.replace(/^#\/?/, '')); if (!h) return; const t = ft();
    const v = Object.keys(VLOC).find(k => k.slice(2) === h);
    if (v) { if (t.loc !== v) navigate(t, v); return; }
    const f = allFolders().find(x => pathStr(x.id) === h); if (f && t.loc !== f.id) navigate(t, f.id);
  }

  // ---- boot
  if (!S || !S.layout || !S.settings) initState();
  S.settings = { ...defaults(), ...S.settings };
  normalize();
  COMBOS = comboMap();
  renderAll();
  fromHash();
  window.DW = { S: () => S, N: () => N, run, reset: () => document.getElementById('mk-reset').click() };
})();
