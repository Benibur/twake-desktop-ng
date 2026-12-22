// Host page of the editor window (online and local modes), engine-agnostic: title bar strip, banners, and the bridge
// to the main process (window.tdOffice, preload). The editor itself is created by the engine's script
// (info.editorScript, e.g. engines/onlyoffice/web/editor-onlyoffice.js), which sets window.tdOfficeEngine =
// { start(info, host), readDocument() }. In local mode the engine's fake document server (inside the editor frame)
// reaches this page through window.tdOfficeHost (same origin).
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

  // ------------------------------------------------------------- editor (the engine's part: info.editorScript)
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = info.editorScript; s.onload = resolve; s.onerror = () => reject(new Error('cannot load ' + info.editorScript));
    document.head.appendChild(s);
  });
  const engine = window.tdOfficeEngine;

  // Local mode: the document is read from the editor's memory (unsent changes included) and saved by the main process.
  async function save(reason) {
    const bin = engine.readDocument();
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

  await engine.start(info, {
    event: (name, data) => T.event(name, data),
    ready: data => { document.body.dataset.ready = '1'; T.event('documentReady', data); },
    log: (event, data) => T.log(event, data),
  });
})().catch(e => { try { window.tdOffice.log('host-error', { message: String(e && e.stack || e) }); } catch (x) { /* ignore */ } });
