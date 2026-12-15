// Preload of the Twake Drive window (lot 8). Exposes NOTHING to the page (no bridge, no IPC): it only makes
// `navigator.onLine` true in the page's world. cozy-client refuses every request when it is false ("No link could
// handle operation"), and offline the window's requests are answered by Twake Desktop NG (applications-pwa.md § 5.4).
import { contextBridge } from 'electron';

contextBridge.executeInMainWorld({
  func: () => { Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true, configurable: true }); },
});
