// Tray menu model (pure, unit-tested). The main process turns it into an Electron Menu.
// Linux: the menu is the whole tray UI (StatusNotifierItem shows menus only, clicks are unreliable).
// Windows/macOS: the rich panel opens on click; this menu is the right-click fallback.
import type { ActivityEntry, SyncStatus } from '../service/contract';
import { describeActivity, quotaLine, statusView } from './present';
import type { StatusView } from './present';

// 'home': the Home application in its window, « Accueil » of Twake Desktop NG ("Ouvrir Twake", P37); 'main': main
// window ("Synchronisation et activité", P53: sync state, activity, preferences); 'search': the launcher ("Rechercher…", P41);
// 'open-drive': the mount point in the file manager ("Répertoires synchronisés"); 'apps': the Twake space in the
// browser ("Ouvrir Twake web").
export type TrayAction =
  | 'home' | 'main' | 'search' | 'open-drive' | 'apps' | 'activity' | 'conflicts' | 'pause' | 'resume' | 'prefs' | 'quit' | 'panel' | 'restart-service' | 'wizard';

/** Labels shared by the Linux menu, the panel's context menu and the panel (same order everywhere). */
export const LABELS = {
  home: 'Ouvrir Twake',
  // Renamed from « Ouvrir Twake Desktop » (P53, Ben 2026-12-22): it sat next to « Ouvrir Twake ».
  main: 'Synchronisation et activité',
  search: 'Rechercher…',
  prefs: 'Préférences',
  folders: 'Répertoires synchronisés',
  web: 'Ouvrir Twake web',
  // Quit closes the interface only: the sync service keeps running and the Twake Drive folder stays available
  // (ADR 004, Ben 2026-12-15, A.1). Stopping sync is "Mettre en pause" or signing out.
  quit: 'Quitter (la synchronisation continue)',
} as const;

export interface TrayItem {
  label?: string;
  action?: TrayAction;
  enabled?: boolean;
  separator?: boolean;
  submenu?: TrayItem[];
}

export interface TrayInput {
  status: SyncStatus | null;
  connected: boolean;
  activity: ActivityEntry[];
  /** No account configured yet: only offer the wizard and Quit. */
  onboarding?: boolean;
  now?: number;
}

const SEP: TrayItem = { separator: true };

export function stateLine(view: StatusView): string {
  return (view.kind === 'ok' ? '✓ ' : '') + view.title;
}

/** Linux tray menu. Order (Ben, 2026-12-15): state, then the priority actions (main window, preferences,
 *  synchronised folders), then activity and conflicts, then pause, Twake web, quit. Added without reshuffling
 *  (2026-12-22): « Ouvrir Twake » (Home window, P37) before the main window, « Rechercher… » (launcher, P41) right
 *  after it. */
export function buildLinuxMenu(input: TrayInput): TrayItem[] {
  if (input.onboarding) {
    return [
      { label: 'Twake Desktop NG n\'est pas encore configuré', enabled: false },
      SEP,
      { label: 'Connecter mon compte Twake…', action: 'wizard' },
      SEP,
      { label: LABELS.quit, action: 'quit' },
    ];
  }
  const { status, connected } = input;
  const view = statusView(status, connected, [], input.now);
  const items: TrayItem[] = [{ label: stateLine(view), enabled: false }];
  const quota = quotaLine(status);
  if (quota && connected) items.push({ label: quota, enabled: false });
  if (!connected) items.push({ label: 'Relancer le service', action: 'restart-service' });
  items.push(SEP,
    { label: LABELS.home, action: 'home' },
    { label: LABELS.main, action: 'main' },
    { label: LABELS.search, action: 'search' },
    { label: LABELS.prefs, action: 'prefs' },
    { label: LABELS.folders, action: 'open-drive' },
    SEP);
  const recent = input.activity.slice(0, 8).map(e => {
    const row = describeActivity(e, input.now);
    return { label: `${row.name} — ${row.meta.split(' · ')[0]}`, enabled: false };
  });
  items.push({
    label: 'Activité récente',
    submenu: [...(recent.length ? recent : [{ label: 'Aucune activité récente', enabled: false }]), SEP, { label: 'Afficher toute l\'activité…', action: 'activity' }],
  });
  const n = status?.conflicts ?? 0;
  if (n > 0) items.push({ label: n > 1 ? `Résoudre ${n} conflits…` : 'Résoudre 1 conflit…', action: 'conflicts' });
  items.push(SEP);
  if (connected) {
    items.push(status?.paused
      ? { label: 'Reprendre la synchronisation', action: 'resume' }
      : { label: 'Mettre en pause la synchronisation', action: 'pause' });
  }
  items.push({ label: LABELS.web, action: 'apps' }, SEP, { label: LABELS.quit, action: 'quit' });
  return items;
}

/** Right-click menu of the panel mode (Windows/macOS): same order as the Linux menu. */
export function buildPanelContextMenu(input: TrayInput): TrayItem[] {
  if (input.onboarding) return buildLinuxMenu(input);
  const view = statusView(input.status, input.connected, [], input.now);
  return [
    { label: stateLine(view), enabled: false },
    SEP,
    { label: LABELS.home, action: 'home' },
    { label: LABELS.main, action: 'main' },
    { label: LABELS.search, action: 'search' },
    { label: LABELS.prefs, action: 'prefs' },
    { label: LABELS.folders, action: 'open-drive' },
    SEP,
    ...(input.connected ? [input.status?.paused
      ? { label: 'Reprendre la synchronisation', action: 'resume' as const }
      : { label: 'Mettre en pause la synchronisation', action: 'pause' as const }] : []),
    { label: LABELS.web, action: 'apps' },
    SEP,
    { label: LABELS.quit, action: 'quit' },
  ];
}

/** Tooltip of the tray icon. */
export function tooltip(input: TrayInput): string {
  if (input.onboarding) return 'Twake Desktop NG';
  return `Twake Desktop NG — ${statusView(input.status, input.connected, [], input.now).title}`;
}
