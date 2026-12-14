// Host page: creates the OnlyOffice editor (DocsAPI from the prebuilt web-apps) with a local config.
// The fake document server lives inside the editor iframe (fake-io.js) and calls back here through window.parent.otlHost.
(async () => {
  const info = await window.otl.info();
  const status = t => { document.getElementById('status').textContent = t; document.body.dataset.status = t; };
  const ev = name => data => { window.otl.log('editor:' + name, data && data.data !== undefined ? { data: data.data } : {}); };
  const docUrl = `oo://editor/doc/${info.key}/Editor.bin`;
  // Online <-> local switch (switch.cjs): banner text and action buttons set by the main process (also in place).
  window.otlSetBanner = (text, cls, actions) => {
    const bar = document.getElementById('bar');
    bar.querySelector('b').textContent = text;
    bar.className = cls || '';
    bar.querySelectorAll('button').forEach(b => b.remove());
    for (const a of actions || []) {
      const b = document.createElement('button');
      b.textContent = a.label; b.id = 'action-' + a.id;
      b.onclick = () => window.otl.action(a.id);
      bar.insertBefore(b, bar.querySelector('.credit'));
    }
  };
  if (info.banner) window.otlSetBanner(info.banner, info.bannerClass, info.actions);

  const editorApi = () => {
    const w = document.querySelector('iframe[name="frameEditor"]').contentWindow;
    return (w.Asc && w.Asc.editor) || w.editor || w.editorCell;
  };

  // Read the CURRENT document from the editor's memory (unsent changes included) and convert it back to OOXML.
  async function save(reason) {
    const t = Date.now();
    const api = editorApi();
    const bin = api.asc_nativeGetFile();
    const res = await window.otl.save(info.key, bin);
    window.otl.log('save', { reason, ms: Date.now() - t, binChars: bin.length, ...res });
    status(`enregistré : ${res.path.split('/').pop()} (${res.bytes} o)`);
    document.body.dataset.saved = String(Number(document.body.dataset.saved || 0) + 1);
    return res;
  }

  window.otlHost = {
    info,
    docUrl,
    save,
    editorApi,
    log: (event, data) => window.otl.log(event, data),
  };

  window.docEditor = new DocsAPI.DocEditor('placeholder', {
    document: {
      fileType: info.ext,
      key: info.key,
      title: info.title,
      url: docUrl,
      permissions: { edit: true, download: true, print: true, review: true, comment: true },
    },
    documentType: info.documentType,
    editorConfig: {
      mode: 'edit',
      lang: 'fr',
      region: 'fr-FR',
      user: { id: 'local-user', name: info.userName || 'Utilisateur local' },
      coEditing: { mode: 'fast', change: false },
      customization: { forcesave: true, compactHeader: !!info.compactHeader, help: false, feedback: false, chat: false, comments: true, plugins: false, macros: false, uiTheme: 'theme-light' },
    },
    width: '100%',
    height: '100%',
    type: 'desktop',
    events: {
      onAppReady: () => { status('éditeur prêt'); ev('appReady')(); },
      onDocumentReady: () => { status('document ouvert'); document.body.dataset.ready = '1'; ev('documentReady')(); },
      onDocumentStateChange: ev('documentStateChange'),
      onError: ev('error'),
      onWarning: ev('warning'),
      onInfo: ev('info'),
      onRequestSaveAs: ev('requestSaveAs'),
      onDownloadAs: ev('downloadAs'),
    },
  });
})().catch(e => { window.otl.log('host-error', { message: String(e && e.stack || e) }); });
