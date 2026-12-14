// Host page bridge (main world gets window.otl). The editor iframes do not get it: they reach the host via window.parent.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('otl', {
  info: () => ipcRenderer.invoke('otl:info'),
  save: (key, bin) => ipcRenderer.invoke('otl:save', { key, bin }),
  log: (event, data) => ipcRenderer.send('otl:log', event, data),
  action: (name) => ipcRenderer.invoke('otl:action', name),   // switch.cjs only
});
