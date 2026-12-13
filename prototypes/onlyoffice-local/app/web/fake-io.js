// Fake "document server" for a single local user, injected into each OnlyOffice editor frame before sdkjs loads.
// sdkjs (common/docscoapi.js, DocsCoApi._initSocksJs) opens its connection with `AscCommon.getSocketIO()(options)`,
// and getSocketIO() returns `window.io` when it is a function: we provide a socket.io look-alike that answers the
// coauthoring protocol locally (same messages as server/DocService/sources/DocsCoServer.js, single user):
//   license -> auth (+authChanges) -> documentOpen(Editor.bin) ; getLock ; isSaveLock ; saveChanges ; forceSaveStart ...
// No prebuilt editor file is modified. Inspired by CryptPad's integration (which patches sdkjs instead).
(function () {
  'use strict';
  const host = () => window.parent && window.parent !== window ? window.parent.otlHost : null;
  const log = (event, data) => { try { host().log('fake-io:' + event, data || {}); } catch (e) { console.log('[otl]', event, JSON.stringify(data || {})); } };
  const EDITOR_WORD = 0; // c_oEditorId: Word 0, Spreadsheet 1, Presentation 2

  function Emitter() { this._h = {}; }
  Emitter.prototype.on = function (name, cb) { (this._h[name] = this._h[name] || []).push(cb); return this; };
  Emitter.prototype.off = function () { return this; };
  Emitter.prototype._fire = function (name) {
    const args = Array.prototype.slice.call(arguments, 1);
    (this._h[name] || []).forEach(cb => { try { cb.apply(null, args); } catch (e) { console.error('[otl] handler error', name, e); } });
  };

  // socket.io Manager stand-in (sdkjs touches socket.io.on/opts/reconnection*/set*Token).
  function FakeManager() { Emitter.call(this); this.opts = { transports: ['websocket'] }; }
  FakeManager.prototype = Object.create(Emitter.prototype);
  ['reconnectionAttempts', 'reconnectionDelay', 'reconnectionDelayMax', 'randomizationFactor', 'setOpenToken', 'setSessionToken']
    .forEach(n => { FakeManager.prototype[n] = function () { return this; }; });

  function LocalServer(socket) {
    this.socket = socket;
    this.changesIndex = 0;
    this.changes = [];      // every change received (would be the crash-recovery journal)
    this.locks = {};
    this.user = null;
    this.editorType = EDITOR_WORD;
  }
  LocalServer.prototype.send = function (obj) {
    const s = this.socket;
    setTimeout(() => { if (s.connected) s._fire('message', obj); }, 0); // async, like the network
  };
  LocalServer.prototype.userId = function () { return this.user ? this.user.id + '1' : 'local1'; };
  LocalServer.prototype.onConnect = function () {
    this.send({
      type: 'license',
      license: {
        type: 3 /* LICENSE_RESULT.Success */, light: false, mode: 0, rights: 1 /* Edit */,
        buildVersion: '10.0.0', buildNumber: 169, protectionSupport: true, isAnonymousSupport: true,
        liveViewerSupport: false, branding: false, customization: false, advancedApi: false,
      },
    });
  };
  // Test hooks (scenario "network loss" of the ONLINE editor): drop everything silently, then cut the socket.
  LocalServer.prototype.setBlackhole = function (on) { this.blackhole = !!on; this.dropped = []; log('blackhole', { on: !!on }); };
  LocalServer.prototype.dropConnection = function () {
    log('drop-connection', {});
    this.socket.connected = false;
    this.socket._fire('disconnect', 'transport close');
  };
  LocalServer.prototype.onMessage = function (data) {
    const type = data && data.type;
    if (this.blackhole) { this.dropped.push(type); return; }
    const h = this['on_' + type];
    if (type !== 'cursor' && type !== 'clientLog') log('recv', { type, keys: Object.keys(data || {}).join(',') });
    if (h) h.call(this, data); else log('unhandled', { type });
  };
  LocalServer.prototype.on_auth = function (data) {
    this.user = data.user;
    this.editorType = data.editorType;
    const me = {
      id: this.userId(), idOriginal: data.user.id, username: data.user.username || 'local', indexUser: 1,
      view: false, connectionId: 'local-conn', isCloseCoAuthoring: false, isLiveViewer: false, encrypted: false,
    };
    this.send({ type: 'authChanges', changes: [] });
    this.send({
      type: 'auth', result: 1, sessionId: 'local-session', sessionTimeConnect: Date.now(),
      participants: [me], messages: undefined,
      locks: this.editorType === EDITOR_WORD ? {} : [],
      indexUser: 1, buildVersion: '10.0.0', buildNumber: 169, licenseType: 3,
      settings: { reconnection: { attempts: 50, delay: 2000 }, websocketMaxPayloadSize: 1572864, binaryChanges: false },
    });
    if (data.openCmd) {
      const h = host();
      const urls = { 'Editor.bin': h.docUrl };
      (h.info.media || []).forEach(m => { urls['media/' + m] = h.docUrl.replace(/Editor\.bin$/, 'media/' + encodeURIComponent(m)); });
      this.send({ type: 'documentOpen', data: { type: 'open', status: 'ok', data: urls } });
      log('documentOpen', { urls: Object.keys(urls).length, openCmd: data.openCmd.c });
    }
  };
  LocalServer.prototype.on_authChangesAck = function () {};
  LocalServer.prototype.on_getLock = function (data) {
    const uid = this.userId();
    (data.block || []).forEach(b => { this.locks[(b && b.guid) || b] = { time: Date.now(), user: uid, block: b }; });
    this.send({ type: 'getLock', locks: this.locks });
  };
  LocalServer.prototype.on_isSaveLock = function () { this.send({ type: 'saveLock', saveLock: false }); };
  LocalServer.prototype.on_saveChanges = function (data) {
    let arr = data.changes;
    if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (e) { arr = []; } }
    if (data.deleteIndex != null && data.deleteIndex !== -1) {
      this.changes.length = Math.min(this.changes.length, data.deleteIndex);
    }
    Array.prototype.push.apply(this.changes, arr || []);
    this.changesIndex = this.changes.length;
    if (data.endSaveChanges) {
      if (data.releaseLocks) this.locks = {};
      this.send({ type: 'unSaveLock', index: this.changesIndex, time: Date.now(), syncChangesIndex: this.changesIndex });
    } else {
      this.send({ type: 'savePartChanges', changesIndex: this.changesIndex, syncChangesIndex: this.changesIndex });
    }
    log('changes', { received: (arr || []).length, total: this.changesIndex, end: !!data.endSaveChanges });
  };
  LocalServer.prototype.on_unLockDocument = function (data) {
    if (data.releaseLocks) this.locks = {};
    if (data.isSave) this.send({ type: 'unSaveLock', index: -1, time: -1, syncChangesIndex: -1 });
  };
  LocalServer.prototype.on_getMessages = function () { this.send({ type: 'message', messages: [] }); };
  LocalServer.prototype.on_message = function () {};   // chat
  LocalServer.prototype.on_cursor = function () {};
  LocalServer.prototype.on_clientLog = function () {};
  LocalServer.prototype.on_extendSession = function () {};
  LocalServer.prototype.on_close = function () {};
  LocalServer.prototype.on_openDocument = function (data) { log('openDocument-cmd', { c: data && data.message && data.message.c }); };
  // Save button / Ctrl+S with customization.forcesave: the host reads the document from memory and writes the file.
  LocalServer.prototype.on_forceSaveStart = function () {
    const time = Date.now();
    this.send({ type: 'forceSaveStart', messages: { code: 0, time } });
    Promise.resolve().then(() => host().save('forceSave'))
      .then(() => this.send({ type: 'forceSave', messages: { type: 1 /* Button */, time, success: true } }))
      .catch(e => { log('forceSave-error', { message: String(e) }); this.send({ type: 'forceSave', messages: { type: 1, time, success: false } }); });
  };

  function FakeSocket(options) {
    Emitter.call(this);
    this.io = new FakeManager();
    this.auth = options && options.auth;
    this.connected = false;
    this.server = new LocalServer(this);
    window.__otlServer = this.server;
    setTimeout(() => this.connect(), 0); // socket.io autoConnect
  }
  FakeSocket.prototype = Object.create(Emitter.prototype);
  FakeSocket.prototype.connect = function () {
    if (this.connected) return this;
    this.connected = true;
    log('connect', {});
    this._fire('connect');
    this.server.onConnect();
    return this;
  };
  FakeSocket.prototype.open = FakeSocket.prototype.connect;
  FakeSocket.prototype.disconnect = function () {
    if (!this.connected) return this;
    this.connected = false;
    this._fire('disconnect', 'io client disconnect');
    return this;
  };
  FakeSocket.prototype.close = FakeSocket.prototype.disconnect;
  FakeSocket.prototype.emit = function (name, data) {
    if (name === 'message') this.server.onMessage(data);
    return this;
  };

  window.io = function (options) { log('io()', { path: options && options.path }); return new FakeSocket(options); };
})();
