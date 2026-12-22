// OnlyOffice part of the editor host page (loaded by the generic web/editor.js from HostInfo.editorScript):
// loads DocsAPI (the platform's api.js online, the cached build's api.js locally) and creates the editor.
// Contract with the generic page: window.tdOfficeEngine = { start(info, host), readDocument() }
//   host.event(name, data)  editor event to the main process (documentReady, info, documentStateChange, error…)
//   host.ready(data)        the document is open (sets body[data-ready], sends documentReady)
//   host.log(event, data)
(() => {
  'use strict';
  const FRAME = 'frameEditor';
  const editorApi = () => {
    const f = document.querySelector('iframe[name="' + FRAME + '"]');
    const w = f && f.contentWindow;
    return w && ((w.Asc && w.Asc.editor) || w.editor || w.editorCell);
  };
  const loadScript = (src, what) => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(what));
    document.head.appendChild(s);
  });

  window.tdOfficeEngine = {
    // Local mode: the document is read from the editor's memory (unsent changes included), internal format.
    readDocument: () => editorApi().asc_nativeGetFile(),

    async start(info, host) {
      if (info.mode === 'online') await loadScript(info.apiUrl, 'cannot load ' + info.apiUrl);
      else await loadScript('/web-apps/apps/api/documents/api.js', 'cannot load local api.js');
      host.log('api-loaded', { version: window.DocsAPI && DocsAPI.DocEditor.version(), mode: info.mode });

      const ev = name => data => host.event(name, data && data.data !== undefined ? data.data : null);
      const events = {
        onAppReady: ev('appReady'),
        onDocumentReady: () => host.ready({ version: DocsAPI.DocEditor.version() }),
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
    },
  };
})();
