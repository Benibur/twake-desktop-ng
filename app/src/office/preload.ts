// Preload of the editor window (host page only; the editor frames do not get it). Sandboxed, context-isolated.
import { contextBridge, ipcRenderer } from 'electron';
import { OFFICE_IPC } from './ipc';

contextBridge.exposeInMainWorld('tdOffice', {
  info: () => ipcRenderer.invoke(OFFICE_IPC.info),
  event: (name: string, data: unknown) => ipcRenderer.send(OFFICE_IPC.event, name, data),
  save: (reason: string, bin: string) => ipcRenderer.invoke(OFFICE_IPC.save, reason, bin),
  action: (id: string) => ipcRenderer.invoke(OFFICE_IPC.action, id),
  log: (event: string, data: unknown) => ipcRenderer.send(OFFICE_IPC.log, event, data),
  onUi: (cb: (ui: unknown) => void) => { ipcRenderer.on(OFFICE_IPC.ui, (_e, ui) => cb(ui)); },
});
