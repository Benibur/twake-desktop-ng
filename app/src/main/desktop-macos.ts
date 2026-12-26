// The app on the macOS desktop (ADR 035): its place among the applications, its menu bar, its icon there and in the Dock,
// and what it tells the user about the Mac.
import { app, dialog, nativeImage, Notification } from 'electron';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { RpcError } from '../service/client';
import { RPC_ERRORS } from '../service/contract';
import type { ActivityEntry } from '../service/contract';
import { TRASH_NOTICE } from '../shared/present';
import type { ViewKind } from '../shared/present';
import { iconPng } from './icons';

/** System Settings, on the list where the user allows « Twake Drive » (Apple documents no address for it). */
export const EXTENSION_SETTINGS = 'x-apple.systempreferences:com.apple.ExtensionsPreferences?extensionPointIdentifier=com.apple.fileprovider-nonui';

/** Run from the disk image or the downloads, the app would register with the system a service and a Finder extension that
 *  leave with it. It moves itself to the Applications folder, or does not run: false when it is about to quit. */
export async function inApplications(log: (event: string, data?: Record<string, unknown>) => void): Promise<boolean> {
  if (app.isInApplicationsFolder()) return true;
  log('not-in-applications', { app: process.execPath });
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: 'question', buttons: ['Déplacer dans Applications', 'Quitter'], defaultId: 0, cancelId: 1,
    message: 'Installer Twake Desktop NG dans le dossier Applications ?',
    detail: 'Votre Twake Drive ne peut apparaître dans le Finder que si l\'application est dans le dossier Applications de ce Mac.',
  });
  // (on success, the app starts again from there)
  try { if (response === 0 && app.moveToApplicationsFolder()) return false; }
  catch (e) {
    log('move-failed', { error: String(e) });
    dialog.showErrorBox('Impossible de déplacer Twake Desktop NG', 'Faites glisser vous-même l\'application dans le dossier Applications, puis ouvrez-la à nouveau.');
  }
  app.quit();
  return false;
}

/** At the first notification of an app, macOS asks the user whether they want them, and does not show the message itself.
 *  Asked ahead, while the user is there, so that no message is lost: Electron does it as soon as it looks at them. */
export function askForNotifications() { Notification.isSupported(); }

/** macOS keeps what a removed account had not sent, or never does (temporary files), in a folder that the Finder does not
 *  show by itself. Asked in `window`: on its own, the question would stop the whole application until the answer. */
export function tellWhatIsLeft(o: { label: string; folder: string; window?: BrowserWindow; open: () => void }) {
  const message = `Des fichiers du compte « ${o.label} » n'existent que sur ce Mac`;
  const detail = `Ils n'ont pas été envoyés à Twake. Vous les trouverez dans ${o.folder.replace(os.homedir(), '~')}.`;
  if (o.window) {
    const w = o.window;
    const ask = () => void dialog.showMessageBox(w, { type: 'info', buttons: ['Ouvrir le dossier', 'Fermer'], defaultId: 0, cancelId: 1, message, detail })
      .then(x => { if (x.response === 0) o.open(); });
    if (w.isVisible()) ask(); else w.once('show', ask);
  } else if (Notification.isSupported()) {
    const n = new Notification({ title: message, body: detail });
    n.on('click', () => o.open());
    n.show();
  }
}

/** The user has emptied the Trash of the Mac, perhaps while the app was not running, and the Finder has said that the files
 *  are gone for good: not those of Twake Drive (ADR 035). Explained once: again at the next start if macOS did not show it. */
export class TrashNotice {
  private tried = false;

  constructor(private readonly o: { given: () => boolean; shown: () => void }) {}

  look(activity: ActivityEntry[], open: () => void) {
    if (this.tried || !activity.some(e => e.kind === 'trash_emptied') || this.o.given() || !Notification.isSupported()) return;
    this.tried = true;
    const n = new Notification({ ...TRASH_NOTICE, icon: nativeImage.createFromBuffer(iconPng(64, 'ok')) });
    n.on('click', open);
    n.on('show', () => this.o.shown());
    n.show();
  }
}

/** A click that opens nothing says why. */
export function cannotOpen(p: string, error: Error) {
  dialog.showErrorBox(`Impossible d'ouvrir « ${path.basename(p) || 'Twake Drive'} »`,
    !(error instanceof RpcError) ? 'Le service de synchronisation ne répond pas.'
      : error.code === RPC_ERRORS.NOT_FOUND ? 'Cet élément n\'est plus dans votre Twake Drive.'
      : error.message === 'not mounted' ? 'Autorisez d\'abord « Twake Drive » dans les Réglages Système.'
      : error.message.includes('-10814') ? 'Aucune application de ce Mac ne sait l\'ouvrir.' // kLSApplicationNotFoundErr
      : error.message);
}

/** The icon of the menu bar: 18 points high, drawn twice as fine for the Retina screens. */
export function menuBarIcon(kind: ViewKind) {
  const image = nativeImage.createFromBuffer(iconPng(18, kind));
  image.addRepresentation({ scaleFactor: 2, width: 36, height: 36, buffer: iconPng(36, kind) });
  return image;
}

/** The menu bar, common to all the windows. `own`: menus of the window that has the focus. Copying and pasting in a text
 *  field goes through « Édition »: without it, ⌘C and ⌘V do nothing. */
export function macMenu(o: { preferences: () => void; own?: MenuItemConstructorOptions[] }): MenuItemConstructorOptions[] {
  const line = { type: 'separator' as const };
  return [
    { label: 'Twake Desktop NG', submenu: [
      { role: 'about', label: 'À propos de Twake Desktop NG' }, line,
      { label: 'Préférences…', accelerator: 'Command+,', click: () => o.preferences() }, line,
      { role: 'services', label: 'Services' }, line,
      { role: 'hide', label: 'Masquer Twake Desktop NG' }, { role: 'hideOthers', label: 'Masquer les autres' }, { role: 'unhide', label: 'Tout afficher' }, line,
      { role: 'quit', label: 'Quitter Twake Desktop NG' },
    ] },
    { label: 'Édition', submenu: [
      { role: 'undo', label: 'Annuler' }, { role: 'redo', label: 'Rétablir' }, line,
      { role: 'cut', label: 'Couper' }, { role: 'copy', label: 'Copier' }, { role: 'paste', label: 'Coller' }, { role: 'selectAll', label: 'Tout sélectionner' },
    ] },
    ...(o.own ?? []),
    { role: 'window', label: 'Fenêtre', submenu: [
      { role: 'close', label: 'Fermer' }, { role: 'minimize', label: 'Placer dans le Dock' }, { role: 'zoom', label: 'Réduire/agrandir' }, line,
      { role: 'front', label: 'Tout ramener au premier plan' },
    ] },
  ];
}

/** Between a window that closes and the next one (end of the wizard): the icon does not blink. */
const LEAVE_MS = 1200;

/** The icon in the Dock is there as long as a window is open: the panel and the launcher do not count, the icon of the
 *  menu bar is enough for them. Counted from their opening to their end, and not on `isVisible()`: for macOS, a window
 *  that others cover is not visible. */
export class DockIcon {
  private readonly open = new Set<object>();
  private shown = false;
  private leaving?: ReturnType<typeof setTimeout>;

  constructor(private readonly dock: { show: () => unknown; hide: () => void }) {}

  follow(w: { once: (event: 'closed', then: () => void) => unknown }) {
    clearTimeout(this.leaving);
    this.open.add(w);
    if (!this.shown) { this.shown = true; void this.dock.show(); }
    w.once('closed', () => {
      this.open.delete(w);
      if (!this.open.size) this.leaving = setTimeout(() => this.leave(), LEAVE_MS);
    });
  }

  /** The app has started: without a window, no icon. */
  settle() { if (!this.open.size) this.leave(); }

  private leave() { this.shown = false; this.dock.hide(); }
}
