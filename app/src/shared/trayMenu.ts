// Tray menu model (pure, unit-tested). The main process turns it into an Electron Menu.
// Linux: the menu is the whole tray UI (StatusNotifierItem shows menus only, clicks are unreliable).
// Windows/macOS: the rich panel opens on click; this menu is the right-click fallback.
import type { ActivityEntry, SyncStatus } from '../service/contract';
import { describeActivity, quotaLine, statusView } from './present';
import type { StatusView } from './present';

export type TrayAction =
  | 'open-drive' | 'apps' | 'activity' | 'conflicts' | 'pause' | 'resume' | 'prefs' | 'quit' | 'panel' | 'restart-service' | 'wizard';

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

export function buildLinuxMenu(input: TrayInput): TrayItem[] {
  if (input.onboarding) {
    return [
      { label: 'Twake Desktop NG n\'est pas encore configuré', enabled: false },
      SEP,
      { label: 'Connecter mon compte Twake…', action: 'wizard' },
      SEP,
      { label: 'Quitter Twake Desktop NG', action: 'quit' },
    ];
  }
  const { status, connected } = input;
  const view = statusView(status, connected, [], input.now);
  const items: TrayItem[] = [{ label: stateLine(view), enabled: false }];
  const quota = quotaLine(status);
  if (quota && connected) items.push({ label: quota, enabled: false });
  if (!connected) items.push({ label: 'Relancer le service', action: 'restart-service' });
  items.push(SEP, { label: 'Ouvrir Twake Drive', action: 'open-drive' }, { label: 'Applications Twake', action: 'apps' });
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
  items.push({ label: 'Préférences…', action: 'prefs' }, SEP, { label: 'Quitter Twake Desktop NG', action: 'quit' });
  return items;
}

/** Right-click menu of the panel mode (Windows/macOS). */
export function buildPanelContextMenu(input: TrayInput): TrayItem[] {
  if (input.onboarding) return buildLinuxMenu(input);
  const view = statusView(input.status, input.connected, [], input.now);
  return [
    { label: stateLine(view), enabled: false },
    SEP,
    { label: 'Ouvrir le panneau', action: 'panel' },
    { label: 'Préférences…', action: 'prefs' },
    SEP,
    { label: 'Quitter Twake Desktop NG', action: 'quit' },
  ];
}

/** Tooltip of the tray icon. */
export function tooltip(input: TrayInput): string {
  if (input.onboarding) return 'Twake Desktop NG';
  return `Twake Desktop NG — ${statusView(input.status, input.connected, [], input.now).title}`;
}
