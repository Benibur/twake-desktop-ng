// Online host page (switch.cjs): the REAL online editor of the platform's Document Server, configured exactly like
// Twake Drive does it (cozy-drive useConfig.js): config from GET /office/:id/open + user name, api.js from the DS.
(async () => {
  const info = await window.otl.info();
  const status = t => { document.getElementById('status').textContent = t; document.body.dataset.status = t; };
  const ev = name => data => {
    window.otl.log('editor:' + name, data && data.data !== undefined ? { data: data.data } : {});
  };
  if (info.banner) document.querySelector('#bar b').textContent = info.banner;
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = info.apiUrl; s.onload = resolve; s.onerror = () => reject(new Error('cannot load ' + info.apiUrl));
    document.head.appendChild(s);
  });
  window.otl.log('api-loaded', { version: DocsAPI.DocEditor.version() });
  window.docEditor = new DocsAPI.DocEditor('placeholder', {
    ...info.config,
    width: '100%',
    height: '100%',
    type: 'desktop',
    events: {
      onAppReady: () => { status('éditeur prêt'); ev('appReady')(); },
      onDocumentReady: () => {
        status('document ouvert'); document.body.dataset.ready = '1';
        window.otl.log('editor:documentReady', { version: DocsAPI.DocEditor.version() });
      },
      onDocumentStateChange: ev('documentStateChange'),
      onError: ev('error'),
      onWarning: ev('warning'),
      onInfo: ev('info'),
      onRequestRefreshFile: ev('requestRefreshFile'),
      onOutdatedVersion: ev('outdatedVersion'),
      onCollaborativeChanges: ev('collaborativeChanges'),
      onRequestClose: ev('requestClose'),
    },
  });
})().catch(e => { window.otl.log('host-error', { message: String(e && e.stack || e) }); });
