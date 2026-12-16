// Host page of the editor window (online and local modes). Creates the editor with DocsAPI and reports its events
// to the main process (window.tdOffice, preload). In local mode the fake document server (fake-io.js, inside the
// editor frame) reaches this page through window.tdOfficeHost (same origin).
(async () => {
  'use strict';
  const T = window.tdOffice;
  const info = await T.info();
  const $ = id => document.getElementById(id);
  const COLORS = ['#e17055', '#00a884', '#6c5ce7', '#0984e3', '#d63031', '#fdcb6e', '#00b894'];

  // ------------------------------------------------------------- chrome (title bar strip, banners)
  function renderUi(ui) {
    if (!ui) return;
    $('title').textContent = ui.title || info.title;
    const fi = $('fi'); fi.className = 'fi ' + info.ext; fi.textContent = { docx: 'W', xlsx: 'X', pptx: 'P' }[info.ext] || '';
    const mode = $('mode'); mode.className = 'mode ' + ui.pill.cls; $('mode-text').textContent = ui.pill.text;
    document.body.dataset.mode = ui.pill.cls; document.body.dataset.pill = ui.pill.text;
    $('saved').textContent = ui.saved || '';
    const avs = $('avs'); avs.textContent = '';
    (ui.avatars || []).slice(0, 5).forEach((n, i) => {
      const s = document.createElement('span'); s.textContent = (n || '?').slice(0, 1).toUpperCase(); s.title = n;
      s.style.background = COLORS[i % COLORS.length]; avs.appendChild(s);
    });
    const b = $('banner');
    if (!ui.banner) { b.hidden = true; b.className = ''; } else {
      b.hidden = false; b.className = ui.banner.cls; b.textContent = '';
      const g = document.createElement('span'); g.className = 'grow';
      const bt = document.createElement('b'); bt.textContent = ui.banner.title; g.appendChild(bt);
      g.appendChild(document.createTextNode(ui.banner.text || '')); b.appendChild(g);
      if (ui.banner.small) { const s = document.createElement('span'); s.className = 'small'; s.id = 'banner-small'; s.textContent = ui.banner.small; b.appendChild(s); }
      for (const a of ui.banner.actions || []) {
        const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = a.label; btn.id = 'action-' + a.id;
        if (a.primary) btn.className = 'primary';
        btn.onclick = () => T.action(a.id); b.appendChild(btn);
      }
    }
    $('mode-pop').dataset.text = ui.modeHelp || '';
  }
  renderUi(info.ui);
  T.onUi(renderUi);
  $('credit').textContent = info.credit.label;
  $('notice').textContent = info.credit.notice;
  $('credit').onclick = () => { $('about').hidden = !$('about').hidden; };
  $('about-close').onclick = () => { $('about').hidden = true; };
  $('mode').onclick = () => {
    const p = $('mode-pop');
    p.textContent = '';
    const h = document.createElement('h4'); h.textContent = $('mode-text').textContent; p.appendChild(h);
    const t = document.createElement('p'); t.textContent = p.dataset.text || ''; p.appendChild(t);
    p.hidden = !p.hidden;
  };

  if (info.error) return;

  // ------------------------------------------------------------- editor
  const ev = name => data => T.event(name, data && data.data !== undefined ? data.data : null);
  const editorApi = () => {
    const f = document.querySelector('iframe[name="frameEditor"]');
    const w = f && f.contentWindow;
    return w && ((w.Asc && w.Asc.editor) || w.editor || w.editorCell);
  };

  // Local mode: the document is read from the editor's memory (unsent changes included) and saved by the main process.
  async function save(reason) {
    const bin = editorApi().asc_nativeGetFile();
    return T.save(reason, bin);
  }
  let changeTimer = null;
  window.tdOfficeHost = {
    info,
    docUrl: info.docUrl,
    save,
    log: (event, data) => T.log(event, data),
    // Debounced: every change burst ends with a journal snapshot (crash safety), never more than one per 2 s.
    changed: n => { clearTimeout(changeTimer); changeTimer = setTimeout(() => T.event('changed', n), 1500); },
  };

  if (info.mode === 'online') {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = info.apiUrl; s.onload = resolve; s.onerror = () => reject(new Error('cannot load ' + info.apiUrl));
      document.head.appendChild(s);
    });
  } else {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/web-apps/apps/api/documents/api.js'; s.onload = resolve; s.onerror = () => reject(new Error('cannot load local api.js'));
      document.head.appendChild(s);
    });
  }
  T.log('api-loaded', { version: window.DocsAPI && DocsAPI.DocEditor.version(), mode: info.mode });

  const events = {
    onAppReady: ev('appReady'),
    onDocumentReady: () => { document.body.dataset.ready = '1'; T.event('documentReady', { version: DocsAPI.DocEditor.version() }); },
    onDocumentStateChange: ev('documentStateChange'),
    onError: ev('error'),
    onWarning: ev('warning'),
    onInfo: ev('info'),
    onRequestClose: ev('requestClose'),
    onOutdatedVersion: ev('outdatedVersion'),
    onRequestRefreshFile: ev('requestRefreshFile'),
  };
  const config = info.mode === 'online' ? { ...info.config } : {
    document: {
      fileType: info.ext, key: info.key, title: info.title, url: info.docUrl,
      permissions: { edit: true, download: true, print: true, review: true, comment: true },
    },
    documentType: info.documentType,
    editorConfig: {
      mode: 'edit', lang: 'fr', region: 'fr-FR',
      user: { id: 'local-user', name: info.userName || 'Moi' },
      coEditing: { mode: 'fast', change: false },
      customization: { forcesave: true, compactHeader: true, help: false, feedback: false, chat: false, comments: true, plugins: false, macros: false, uiTheme: 'theme-light' },
    },
  };
  window.docEditor = new DocsAPI.DocEditor('placeholder', { ...config, width: '100%', height: '100%', type: 'desktop', events });
})().catch(e => { try { window.tdOffice.log('host-error', { message: String(e && e.stack || e) }); } catch (x) { /* ignore */ } });
