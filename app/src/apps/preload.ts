// Preload of the Twake Drive window (lot 8). Exposes NOTHING to the page (no bridge, no IPC): it only makes
// `navigator.onLine` true in the page's world, and loads the page again when its editor asks for it. cozy-client refuses
// every request when `navigator.onLine` is false ("No link could handle operation"), and offline the window's requests
// are answered by Twake Desktop NG (applications-pwa.md § 5.4).
import { contextBridge } from 'electron';

contextBridge.executeInMainWorld({
  func: () => { Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true, configurable: true }); },
});

// After a network cut, OnlyOffice may have to open its document again: « Version a été modifiée. La page sera
// rechargée. ». It asks the page around it, but Drive does not listen, and the editor stayed greyed.
window.addEventListener('message', e => {
  if (e.source === window || !location.hash.startsWith('#/onlyoffice/')) return;
  if (typeof e.data === 'string' && e.data.includes('"onOutdatedVersion"')) location.reload();
});
