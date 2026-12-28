// Tray menu model (pure, unit-tested). The main process turns it into an Electron Menu.
// Linux: the menu is the whole tray UI (StatusNotifierItem shows menus only, clicks are unreliable).
// Windows/macOS: the rich panel opens on click; this menu is the right-click fallback.
import type { ActivityEntry, SyncStatus } from '../service/contract';
import { describeActivity, quotaLine, statusView } from './present';
import type { StatusView, ViewKind } from './present';

// 'home': the Home application in its window, « Accueil » of Twake Desktop NG ("Ouvrir Twake", P37); 'main': main
// window ("Synchronisation et activité", P53: sync state, activity, preferences); 'search': the launcher ("Rechercher…", P41);
// 'open-drive': the mount point in the file manager ("Répertoires synchronisés"); 'apps': the Twake space in the
// browser ("Ouvrir Twake web").
export type TrayAction =
  | 'home' | 'main' | 'search' | 'open-drive' | 'apps' | 'activity' | 'conflicts' | 'pause' | 'resume' | 'prefs' | 'quit' | 'panel' | 'restart-service' | 'wizard'
  | 'add-account';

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
  // macOS, when the user does not want the app in the background (ADR 037).
  quitAll: 'Quitter',
  addAccount: 'Ajouter un compte Twake…',
} as const;

export interface TrayItem {
  label?: string;
  action?: TrayAction;
  enabled?: boolean;
  separator?: boolean;
  submenu?: TrayItem[];
  /** Account the action is for (several accounts, ADR 034). */
  account?: string;
}

/** One account in the menu (several accounts, ADR 034). */
export interface TrayAccount {
  id: string;
  label: string;
  /** Name of its Twake Drive folder (« Twake Drive - Linagora »). */
  folder: string;
  status: SyncStatus | null;
  connected: boolean;
  activity: ActivityEntry[];
}

export interface TrayInput {
  status: SyncStatus | null;
  connected: boolean;
  activity: ActivityEntry[];
  /** No account configured yet: only offer the wizard and Quit. */
  onboarding?: boolean;
  now?: number;
  /** Every account, when there are several (ADR 034): one block per account in the menu. */
  accounts?: TrayAccount[];
  /** The synchronization stops with the app. */
  endsWithApp?: boolean;
}

/** Order of importance of a state (the icon of several accounts shows the most important one, Q6). */
const WEIGHT: Record<ViewKind, number> = { error: 7, stopped: 6, conflict: 5, warning: 4, offline: 3, sync: 2, starting: 2, paused: 1, ok: 0 };

/** The account whose state matters most (ties: the first one, i.e. the primary account). */
export function mostImportant<T extends { status: SyncStatus | null; connected: boolean }>(accounts: T[], now?: number): { account: T; view: StatusView } | null {
  let best: { account: T; view: StatusView } | null = null;
  for (const a of accounts) {
    const view = statusView(a.status, a.connected, [], now);
    if (!best || WEIGHT[view.kind] > WEIGHT[best.view.kind]) best = { account: a, view };
  }
  return best;
}

/** Linux menu of several accounts (Q6, maquette « Plusieurs comptes »): the state that matters most, one block per
 *  account (label and state, Ouvrir Twake, its folder, conflicts, pause), then the common entries. */
function buildMultiMenu(input: TrayInput, accounts: TrayAccount[]): TrayItem[] {
  const top = mostImportant(accounts, input.now)!;
  const allOk = top.view.kind === 'ok';
  const items: TrayItem[] = [{ label: allOk ? '✓ Tous vos comptes sont à jour' : `${top.view.title} (${top.account.label})`, enabled: false }];
  for (const a of accounts) {
    const view = statusView(a.status, a.connected, [], input.now);
    items.push(SEP, { label: `${a.label} — ${stateLine(view)}`, enabled: false });
    if (!a.connected) items.push({ label: 'Relancer le service', action: 'restart-service', account: a.id });
    items.push(
      { label: LABELS.home, action: 'home', account: a.id },
      { label: `Ouvrir le dossier « ${a.folder} »`, action: 'open-drive', account: a.id });
    const n = a.status?.conflicts ?? 0;
    if (n > 0) items.push({ label: n > 1 ? `Résoudre ${n} conflits…` : 'Résoudre 1 conflit…', action: 'conflicts', account: a.id });
    if (a.connected) items.push(a.status?.paused ? { label: 'Reprendre', action: 'resume', account: a.id } : { label: 'Mettre en pause', action: 'pause', account: a.id });
  }
  const recent = accounts.flatMap(a => a.activity.slice(0, 8).map(e => ({ e, label: a.label })))
    .sort((x, y) => (y.e.at ?? 0) - (x.e.at ?? 0)).slice(0, 8)
    .map(({ e, label }) => { const row = describeActivity(e, input.now); return { label: `${row.name} — ${label} · ${row.meta.split(' · ')[0]}`, enabled: false }; });
  items.push(SEP,
    { label: LABELS.search, action: 'search' },
    { label: LABELS.main, action: 'main' },
    { label: 'Activité récente', submenu: [...(recent.length ? recent : [{ label: 'Aucune activité récente', enabled: false }]), SEP, { label: 'Afficher toute l\'activité…', action: 'activity' }] },
    { label: LABELS.prefs, action: 'prefs' },
    { label: LABELS.addAccount, action: 'add-account' },
    SEP,
    quit(input));
  return items;
}

const SEP: TrayItem = { separator: true };
const quit = (input: TrayInput): TrayItem => ({ label: input.endsWithApp ? LABELS.quitAll : LABELS.quit, action: 'quit' });

export function stateLine(view: StatusView): string {
  return (view.kind === 'ok' ? '✓ ' : '') + view.title;
}

/** Linux tray menu. Order (Ben, 2026-12-15): state, then the priority actions (main window, preferences,
 *  synchronised folders), then activity and conflicts, then pause, Twake web, quit. Added without reshuffling
 *  (2026-12-22): « Ouvrir Twake » (Home window, P37) before the main window, « Rechercher… » (launcher, P41) right
 *  after it. */
export function buildLinuxMenu(input: TrayInput): TrayItem[] {
  if (!input.onboarding && input.accounts && input.accounts.length > 1) return buildMultiMenu(input, input.accounts);
  if (input.onboarding) {
    return [
      { label: 'Twake Desktop NG n\'est pas encore configuré', enabled: false },
      SEP,
      { label: 'Connecter mon compte Twake…', action: 'wizard' },
      SEP,
      quit(input),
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
  items.push({ label: LABELS.web, action: 'apps' }, SEP, quit(input));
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
    ...(input.accounts && input.accounts.length > 1 ? [{ label: LABELS.addAccount, action: 'add-account' as const }] : []),
    SEP,
    quit(input),
  ];
}

/** Tooltip of the tray icon. */
export function tooltip(input: TrayInput): string {
  if (input.onboarding) return 'Twake Desktop NG';
  if (input.accounts && input.accounts.length > 1) {
    return `Twake Desktop NG — ${input.accounts.map(a => `${a.label} : ${statusView(a.status, a.connected, [], input.now).title}`).join(' · ')}`;
  }
  return `Twake Desktop NG — ${statusView(input.status, input.connected, [], input.now).title}`;
}
