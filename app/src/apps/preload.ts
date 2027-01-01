// Preload of the Twake Drive window (lot 8). Exposes NOTHING to the page (no bridge, no IPC): it only makes
// `navigator.onLine` true in the page's world, and loads the page again when its editor asks for it. cozy-client refuses
// every request when `navigator.onLine` is false ("No link could handle operation"), and offline the window's requests
// are answered by Twake Desktop NG (applications-pwa.md § 5.4).
import { contextBridge } from 'electron';

contextBridge.executeInMainWorld({
  func: () => { Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true, configurable: true }); },
});

// After a network cut, OnlyOffice may have to open its document again: « Version a été modifiée. La page sera
// rechargée. ». It asks the page around it, but Drive does not listen, and the editor stayed greyed. Only its own frame
// may ask, from its own server: as in the api.js of OnlyOffice, which makes this frame.
window.addEventListener('message', e => {
  if (!location.hash.startsWith('#/onlyoffice/') || typeof e.data !== 'string' || !e.data.includes('"onOutdatedVersion"')) return;
  const editor = document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]');
  if (editor && e.source === editor.contentWindow && e.origin === new URL(editor.src).origin) location.reload();
});
