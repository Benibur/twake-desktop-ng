// The app on the macOS desktop (ADR 035): its menu bar and its icon in the Dock.
import type { MenuItemConstructorOptions } from 'electron';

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
