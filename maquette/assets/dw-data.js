/* Twake Drive web mockup — fake data and fake file contents (no server). */
(function () {
  'use strict';
  const NOW = new Date('2026-12-17T10:00:00').getTime();
  const H = 3600e3, DAY = 24 * H;
  const ago = (days, hours = 0) => NOW - days * DAY - hours * H;

  const TYPES = {
    docx: { fi: 'docx', badge: 'W', label: 'Document texte', view: true, edit: true },
    xlsx: { fi: 'xlsx', badge: 'X', label: 'Tableur', view: true, edit: true },
    pptx: { fi: 'pptx', badge: 'P', label: 'Présentation', view: true, edit: true },
    pdf: { fi: 'pdf', badge: 'PDF', label: 'Document PDF', view: true, edit: false },
    md: { fi: 'md', badge: 'MD', label: 'Note (Markdown)', view: true, edit: true },
    txt: { fi: 'txt', badge: 'TXT', label: 'Texte brut', view: true, edit: true },
    jpg: { fi: 'img', badge: 'JPG', label: 'Image JPEG', view: true, edit: false },
    png: { fi: 'img', badge: 'PNG', label: 'Image PNG', view: true, edit: false },
    zip: { fi: 'zip', badge: 'ZIP', label: 'Archive ZIP', view: false, edit: false },
  };
  const typeOf = n => n.kind === 'folder' ? { fi: 'folder', label: 'Dossier', view: false, edit: false } : (TYPES[n.ext] || TYPES.txt);

  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

  // ---- tree builder ----
  let seq = 0;
  const nodes = {};
  function add(parent, name, opts = {}) {
    const isFolder = Array.isArray(opts.kids);
    const ext = isFolder ? '' : (name.includes('.') ? name.split('.').pop().toLowerCase() : 'txt');
    const id = opts.id || ('n' + (++seq));
    const h = hash(name + id);
    const sizeBy = { docx: 40e3, xlsx: 30e3, pptx: 2.4e6, pdf: 380e3, md: 4e3, txt: 2e3, jpg: 3.1e6, png: 900e3, zip: 24e6 };
    const n = {
      id, name, kind: isFolder ? 'folder' : 'file', ext, parent,
      size: isFolder ? 0 : Math.round((sizeBy[ext] || 1e4) * (0.4 + (h % 1000) / 600)),
      mtime: opts.mtime || ago(h % 90, h % 11),
      owner: opts.owner || (parent && nodes[parent] ? nodes[parent].owner : 'Ben'),
      modBy: opts.modBy || (['Ben', 'Ben', 'Alice', 'Claire', 'Ben', 'Paul'][h % 6]),
      shared: opts.shared || null, fav: !!opts.fav, trashed: opts.trashed || null,
      editing: opts.editing || null, ai: false, versions: opts.versions || null,
    };
    if (opts.root) { n.root = true; n.mtime = ago(400); }
    if (n.owner !== 'Ben' && !opts.modBy) n.modBy = n.owner;
    nodes[id] = n;
    if (isFolder) opts.kids.forEach(k => typeof k === 'string' ? add(id, k) : add(id, k[0], k[1] || {}));
    return id;
  }
  const F = (name, kids, o = {}) => [name, Object.assign({ kids }, o)];
  const f = (name, o = {}) => [name, o];
  const trashed = (days, by = 'Ben') => ({ at: ago(days, 3), by });

  add(null, 'Mon Drive', { id: 'my', root: true, kids: [
    F('Administratif', [
      F('Factures 2026', ['scan_0012.pdf', 'facture edf mars.pdf', 'Free-2026-04.pdf', 'IMG_2041.jpg', 'facture(1).pdf', 'Facture_Orange_mai.pdf', 'assurance habitation.pdf'], { id: 'factures' }),
      F('Contrats', ['Bail appartement.pdf', f('Contrat de travail.pdf', { shared: { members: [], link: { since: ago(245), expires: null } } }), 'Avenant 2026.docx']),
      F('Impôts', ['Avis 2026.pdf', 'Déclaration 2026.pdf']),
      F('Banque', ['Relevé 2026-10.pdf', 'Relevé 2026-11.pdf']),
      f('Budget 2025.xlsx', { trashed: trashed(12) }),
    ], { id: 'admin' }),
    F('Projets', [
      F('Twake Desktop NG', [
        F('Spécifications', [
          f('Cahier des charges.docx', { id: 'cdc', editing: 'Alice', mtime: ago(0, 1), modBy: 'Alice', versions: 'cdc' }),
          'Architecture.md', 'Planning.xlsx',
        ]),
        F('Maquettes', ['Accueil.png', 'Explorateur.png', 'Préférences.png', 'Conflit.png']),
        f('Notes réunion 2026-12-10.md', { mtime: ago(7, 2) }),
        f('Budget 2027.xlsx', { id: 'budget', versions: 'budget', mtime: ago(1, 4) }),
        'Présentation COPIL.pptx',
      ], { id: 'tdng', fav: true, shared: { members: ['Alice', 'Claire'], link: null } }),
      F('Site web', [
        F('assets', ['logo.png', 'hero.jpg', 'favicon.png']),
        F('Textes', ['Accueil.md', 'À propos.md', 'Mentions légales.md']),
        'Devis agence.pdf', 'Arborescence du site.pptx',
      ], { id: 'site', shared: { members: ['Alice'], link: null } }),
      F('Archives 2024', ['Bilan 2024.pdf', 'Projet X.zip', 'Rapport final.docx']),
      F('Ancien site', ['index.md', 'style.txt', 'contact.md'], { trashed: trashed(20) }),
    ], { id: 'projets', fav: true }),
    F('Photos', [
      F('Vacances 2026', Array.from({ length: 12 }, (_, i) => `IMG_${3001 + i}.jpg`).concat([f('IMG_2999.jpg', { trashed: trashed(3) })]),
        { id: 'vacances', shared: { members: [], link: { since: ago(40), expires: ago(-20) } } }),
      F('Famille', ['Noël 2025.jpg', 'Anniversaire Léa.jpg', 'Mariage Paul.jpg']),
      'Écran 2026-11-03.png',
    ], { id: 'photos' }),
    F('Documents', [
      F('En vrac', ['CV Ben 2026.pdf', 'devis-plombier.pdf', 'facture-garage.pdf', 'photo-identité.jpg', 'contrat-location-voiture.pdf',
        'présentation-client.pptx', 'notes.txt', 'scan20261104.pdf', 'budget vacances.xlsx', 'IMG_8812.jpg'], { id: 'vrac' }),
      'Lettre de motivation.docx', 'Recette crêpes.md', 'Liste de courses.txt',
      f('Brouillon lettre.docx', { trashed: trashed(5) }),
      f('Notes vieilles.txt', { trashed: trashed(26) }),
    ], { id: 'docs' }),
    f('Lisez-moi.md', { mtime: ago(60) }),
    'Budget familial.xlsx',
    f('Rapport annuel 2026.docx', { fav: true }),
  ] });

  add(null, 'Équipe Produit', { id: 'team-produit', root: true, owner: 'Alice', kids: [
    F('Roadmap 2027', ['Roadmap.pptx', 'Priorités.xlsx', f('Ancienne roadmap.pptx', { trashed: trashed(8, 'Alice') })]),
    F('Recherche utilisateurs', ['Entretiens.docx', 'Synthèse.pdf']),
    F('Charte graphique', ['Logo Twake.png', 'Couleurs.pdf']),
    F('Comptes rendus', ['CR 2026-12-01.md', 'CR 2026-12-08.md', 'CR 2026-12-15.md']),
  ] });
  add(null, 'Direction', { id: 'team-direction', root: true, owner: 'Claire', kids: [
    F('Budget', ['Budget 2027.xlsx', 'Prévisionnel.xlsx']),
    F("Conseil d'administration", ['PV CA 2026-06.pdf', 'PV CA 2026-11.pdf']),
    F('RH', ['Organigramme.pdf']),
  ] });
  add(null, 'Partagés avec moi', { id: 'shared', root: true, owner: '—', kids: [
    F('Conférence Lyon (Alice)', ['Programme.pdf', 'Slides keynote.pptx'], { owner: 'Alice' }),
    F('Comptabilité 2026', ['Grand livre.xlsx', 'Notes de frais.xlsx'], { owner: 'Claire' }),
    f('Brief agence.docx', { owner: 'Paul' }),
  ] });

  // ---- versions ----
  const V = (back, days, hours, by, label) => ({ id: 'v' + back, at: ago(days, hours), by, label: label || null, src: back });
  const RICH = {
    cdc: [V(0, 0, 1, 'Alice'), V(1, 0, 16, 'Ben'), V(2, 1, 3, 'Alice'), V(3, 4, 20, 'Ben', 'Envoyée au client'), V(4, 6, 18, 'Claire'),
      V(5, 12, 0, 'Ben', 'Validée en COPIL'), V(6, 16, 0, 'Ben'), V(7, 19, 0, 'Ben', 'Première version')],
    budget: [V(0, 1, 4, 'Ben'), V(1, 2, 2, 'Claire', 'Arbitrage DG'), V(2, 2, 5, 'Ben'), V(3, 9, 0, 'Ben')],
  };
  function initialVersions(n) {
    if (n.kind !== 'file') return [];
    if (typeof n.versions === 'string') return RICH[n.versions].map(v => ({ ...v, size: Math.round(n.size * (1 - v.src * 0.04)) }));
    const h = hash(n.name), k = 1 + (h % 3);
    const out = [{ id: 'v0', at: n.mtime, by: n.modBy, label: null, src: 0, size: n.size }];
    for (let i = 1; i < k; i++) out.push({ id: 'v' + i, at: n.mtime - i * (1 + h % 5) * DAY, by: 'Ben', label: null, src: i, size: Math.round(n.size * (1 - i * 0.05)) });
    return out;
  }
  Object.values(nodes).forEach(n => { n.versions = initialVersions(n); });

  // ---- fake contents ----
  const BANK = [
    "L'application donne accès à tout le Drive depuis l'explorateur du système, y compris hors ligne.",
    'Les fichiers sont téléchargés à la demande ; ceux marqués « toujours disponibles » restent sur l\'appareil.',
    'Un conflit ne perd jamais de données : les deux versions sont conservées et l\'utilisateur choisit.',
    'Le budget prévoit trois lots de réalisation, livrés entre février et juin 2027.',
    "L'édition des documents passe par l'éditeur Twake Docs, en local hors ligne et collaboratif en ligne.",
    'Les applications Twake s\'ouvrent dans leur propre fenêtre, comme des logiciels installés.',
    'La recette se fait sur Windows 11, macOS 13 et plus, Ubuntu, Debian et Fedora.',
    'Les données restent hébergées en France, chez un hébergeur souverain.',
    'Chaque étape est validée avant de passer à la suivante, avec une démonstration.',
    'Les retours des utilisateurs pilotes seront intégrés au deuxième lot.',
  ];
  const ALT = [
    'Le budget prévoit deux lots de réalisation, livrés entre mars et septembre 2027.',
    "L'application donne accès au Drive depuis l'explorateur du système (hors ligne : à préciser).",
    'La recette se fait sur Windows 10 et 11 et sur Ubuntu.',
  ];
  function paragraphs(n, back = 0) {
    const h = hash(n.name);
    const count = 5 + (h % 3);
    let ps = Array.from({ length: count }, (_, i) => BANK[(h + i * 3) % BANK.length]);
    if (back > 0) {
      ps = ps.slice(0, Math.max(2, count - Math.floor(back / 2)));
      ps = ps.map((p, i) => ((i + back) % 3 === 0 ? ALT[(i + back) % ALT.length] : p));
    }
    return ps;
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const base = n => n.name.replace(/\.[^.]+$/, '');

  function imageHTML(n, cls = '') {
    const h = hash(n.name), a = h % 360, b = (a + 40 + h % 80) % 360;
    return `<div class="dw-img ${cls}" style="background:linear-gradient(160deg,hsl(${a} 60% 62%),hsl(${b} 55% 38%))">
      <svg viewBox="0 0 100 60" preserveAspectRatio="none"><circle cx="${20 + h % 60}" cy="16" r="7" fill="rgba(255,255,255,.75)"/>
      <path d="M0 60 L${25 + h % 20} ${25 + h % 15} L${50 + h % 10} 45 L${70 + h % 15} ${20 + h % 20} L100 50 L100 60Z" fill="rgba(0,0,0,.28)"/></svg></div>`;
  }
  // Full content for the viewer / preview / version viewer. back = how many versions back (0 = current).
  function content(n, back = 0, diffWith = null) {
    const t = typeOf(n);
    if (n.ext === 'jpg' || n.ext === 'png') return `<div class="dw-c-img">${imageHTML(n)}</div>`;
    if (n.ext === 'zip') return `<div class="dw-c-none">Pas d'aperçu pour les archives.<br>Contenu : 14 fichiers, 24 Mo.</div>`;
    if (n.ext === 'xlsx') {
      const h = hash(n.name), rows = ['Développement', 'Design', 'Recette', 'Hébergement', 'Support', 'Total'];
      const val = (i, j) => Math.round(((h >> (i + j)) % 90 + 10) * (1 + back * 0.07 * ((i + j) % 2 ? 1 : -1))) * 100;
      return `<div class="dw-c-sheet"><table><tr><th></th><th>A</th><th>B</th><th>C</th><th>D</th></tr>
        <tr><th>1</th><td><b>Poste</b></td><td><b>T1</b></td><td><b>T2</b></td><td><b>T3</b></td></tr>
        ${rows.map((r, i) => `<tr><th>${i + 2}</th><td>${r}</td>${[0, 1, 2].map(j => {
          const v = val(i, j), o = diffWith !== null ? Math.round(((h >> (i + j)) % 90 + 10) * (1 + diffWith * 0.07 * ((i + j) % 2 ? 1 : -1))) * 100 : v;
          return `<td class="${v !== o ? 'dw-chg' : ''}">${v.toLocaleString('fr-FR')} €</td>`;
        }).join('')}</tr>`).join('')}</table></div>`;
    }
    if (n.ext === 'pptx') {
      const h = hash(n.name);
      return `<div class="dw-c-slide" style="background:linear-gradient(135deg,hsl(${h % 360} 55% 35%),hsl(${(h + 60) % 360} 50% 22%))"><h1>${esc(base(n))}</h1><p>${esc(BANK[h % BANK.length])}</p><span>1 / ${6 + h % 10}</span></div>`;
    }
    const ps = paragraphs(n, back);
    const other = diffWith !== null ? paragraphs(n, diffWith) : null;
    const body = ps.map((p, i) => {
      let cls = '';
      if (other) cls = other[i] === undefined ? 'dw-ins' : other[i] !== p ? 'dw-chg' : '';
      return `<p class="${cls}">${esc(p)}</p>`;
    }).join('') + (other && other.length > ps.length ? other.slice(ps.length).map(p => `<p class="dw-del">${esc(p)}</p>`).join('') : '');
    const mono = n.ext === 'txt' || n.ext === 'md';
    return `<div class="dw-c-page ${t.fi}${mono ? ' mono' : ''}"><h1>${esc(base(n))}</h1>${body}</div>`;
  }
  function thumbHTML(n) {
    if (n.ext === 'jpg' || n.ext === 'png') return imageHTML(n, 'th');
    if (n.ext === 'pptx') { const h = hash(n.name); return `<div class="dw-th-slide" style="background:linear-gradient(135deg,hsl(${h % 360} 55% 40%),hsl(${(h + 60) % 360} 50% 25%))"><b>${esc(base(n))}</b></div>`; }
    if (n.ext === 'xlsx') return `<div class="dw-th-sheet">${'<i></i>'.repeat(24)}</div>`;
    if (n.ext === 'zip') return '';
    const h = hash(n.name);
    return `<div class="dw-th-page ${typeOf(n).fi}"><b></b>${Array.from({ length: 7 }, (_, i) => `<i style="width:${60 + (h >> i) % 40}%"></i>`).join('')}</div>`;
  }

  window.DWDATA = { NOW, DAY, nodes, typeOf, hash, content, thumbHTML, imageHTML, paragraphs };
})();
