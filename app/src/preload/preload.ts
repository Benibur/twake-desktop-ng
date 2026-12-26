// Preload bridge: the only API the renderers get (window.twake). Sandboxed, context-isolated.
import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc';
import type { RpcReply, TwakeBridge, ViewName } from '../shared/ipc';

const view = (new URLSearchParams(location.search).get('view') ?? 'wizard') as ViewName;

function listen<T>(channel: string, cb: (v: T) => void): () => void {
  const h = (_e: unknown, v: T) => cb(v);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

const bridge: TwakeBridge = {
  view,
  rpc: async (method, params, account) => {
    const r = (await ipcRenderer.invoke(IPC.rpc, method, params, account)) as RpcReply<never>;
    if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.result;
  },
  onEvent: cb => listen(IPC.event, cb),
  onState: cb => listen(IPC.state, cb),
  getState: () => ipcRenderer.invoke(IPC.getState),
  setConfig: patch => ipcRenderer.invoke(IPC.setConfig, patch),
  action: a => ipcRenderer.invoke(IPC.action, a),
  diskInfo: () => ipcRenderer.invoke(IPC.disk),
  netCheck: () => ipcRenderer.invoke(IPC.net),
  apps: () => ipcRenderer.invoke(IPC.apps),
  launcher: {
    onShow: cb => listen(IPC.launcherShow, cb),
    onHidden: cb => listen(IPC.launcherHidden, cb),
    shown: () => ipcRenderer.invoke(IPC.launcherShown),
    hide: () => ipcRenderer.invoke(IPC.launcherHide),
    history: () => ipcRenderer.invoke(IPC.launcherHistory),
    use: (key, info, query) => ipcRenderer.invoke(IPC.launcherUse, key, info, query),
    run: r => ipcRenderer.invoke(IPC.launcherRun, r),
    shortcut: () => ipcRenderer.invoke(IPC.launcherShortcut),
    setShortcut: a => ipcRenderer.invoke(IPC.launcherSetShortcut, a),
    gnome: install => ipcRenderer.invoke(IPC.launcherGnome, install),
    remoteSearch: q => ipcRenderer.invoke(IPC.launcherRemoteSearch, q),
    onShortcut: cb => listen(IPC.launcherShortcutChanged, cb),
  },
  wizard: {
    checkAddress: a => ipcRenderer.invoke(IPC.wizCheck, a),
    startAuth: (url, b, reauth) => ipcRenderer.invoke(IPC.wizStartAuth, url, b, !!reauth),
    setAuthBounds: b => ipcRenderer.invoke(IPC.wizBounds, b),
    cancelAuth: () => ipcRenderer.invoke(IPC.wizCancel),
    systemChecks: () => ipcRenderer.invoke(IPC.wizChecks),
    chooseFolder: c => ipcRenderer.invoke(IPC.wizFolder, c),
    startService: (mp, label) => ipcRenderer.invoke(IPC.wizStartService, mp, label),
    account: () => ipcRenderer.invoke(IPC.wizAccount),
    finish: c => ipcRenderer.invoke(IPC.wizFinish, c),
    onEvent: cb => listen(IPC.wizEvent, cb),
  },
};

contextBridge.exposeInMainWorld('twake', bridge);
