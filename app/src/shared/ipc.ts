// Types shared by the main process, the preload bridge and the renderers.
import type { Conflict, MethodName, ParamsOf, ResultOf, ServiceEvent, SyncStatus } from '../service/contract';

// 'main': the main window ("Synchronisation et activité": state, shortcuts, Twake apps, activity), always reopenable.
// 'launcher': the launcher of the global shortcut (frameless, created hidden at start, src/main/launcher.ts).
export type ViewName = 'main' | 'wizard' | 'panel' | 'activity' | 'preferences' | 'conflict' | 'launcher';
export type PrefsTab = 'offline' | 'cache' | 'net' | 'account' | 'launcher' | 'index' | 'adv';

export interface Account {
  url: string;
  name?: string;
  clientId?: string;
  deviceName: string;
}

/** One Twake account of this computer (ADR 034, docs/specs/multi-compte.md), kept in config.json. */
export interface AccountConfig extends Account {
  /** Host of the space in lowercase (`ben.twake.app`): names of its unit, folders and secret store item. */
  id: string;
  /** Short name shown wherever the accounts must be told apart (« Perso », « Linagora »). */
  label: string;
  /** Colour of its pastille (Q14). */
  color: string;
  mountPoint: string;
  offlineMode: 'on_demand' | 'keep_all';
  /** Holds the paths of an install made before ADR 034 (~/.local/share/twake-desktop, partition persist:twake-apps). */
  legacy: boolean;
  /** The re-authorization for the automatic sign-in of the applications was offered once (ADR 025). */
  autoLoginOffered?: boolean;
}

/** What the windows know of each account (no secret). */
export interface AccountView {
  id: string;
  url: string;
  label: string;
  color: string;
  mountPoint: string;
  primary: boolean;
  status: SyncStatus | null;
  connected: boolean;
  conflicts: number;
  autoLogin?: AutoLoginState;
}

export interface UiConfig {
  /** Every account, the primary one first (« Accueil » at start, actions without an account). */
  accounts: AccountConfig[];
  // The four fields below are those of the window's account (state sent to a window; setConfig on them changes
  // that account): the views written for one account keep working unchanged.
  account: Account | null;
  mountPoint: string;
  offlineMode: 'on_demand' | 'keep_all';
  launchAtLogin: boolean;
  keepOpenedFiles: boolean;
  refreshPolicy: 'always' | 'unmetered' | 'manual';
  minFree: string;
  evictAfter: string;
  uploadLimit: string;
  downloadLimit: string;
  meteredPolicy: 'upload_only' | 'suspend' | 'normal';
  proxy: 'system' | 'none' | 'manual';
  officeCollaborative: boolean;
  updateChannel: 'test' | 'stable';
  logLevel: 'normal' | 'debug';
  /** Launcher shortcut (Electron accelerator); '' = default of the OS (src/shared/launcher.ts). */
  launcherShortcut: string;
  launcherEnabled: boolean;
  /** The re-authorization for the automatic sign-in of the applications was offered once (ADR 025). */
  autoLoginOffered?: boolean;
  /** GNOME under Wayland: creating the GNOME custom shortcut of the launcher was offered once (notification, P42). */
  launcherGnomeOffered?: boolean;
  /** macOS: what emptying the Mac's trash does was said once (notification, ADR 037). */
  trashExplained?: boolean;
}

/** Automatic sign-in of the Twake applications (ADR 025): `full` = session codes available; `needs-reauth` = the
 *  device token has the narrower scope of an install made before ADR 025; `unknown` = no account or not known yet. */
export type AutoLoginState = 'full' | 'needs-reauth' | 'unknown';

export interface UiState {
  status: SyncStatus | null;
  connected: boolean;
  conflicts: Conflict[];
  config: UiConfig;
  platform: NodeJS.Platform;
  trayMode: 'menu' | 'panel';
  appVersion: string;
  serviceDescription: string;
  keyringBackend: string;
  hostname: string;
  /** Window arguments (e.g. preferences tab, conflict id, wizard `mode: reauth`). */
  args: Record<string, string>;
  autoLogin?: AutoLoginState;
  /** Every account (ADR 034), the primary one first. */
  accounts?: AccountView[];
  /** The window's account (`id`), 'all' for the merged views of the panel, null before any account. */
  accountId?: string | null;
}

/** A Twake application installed on the user's space (GET /apps/), for the launcher of the main window. */
export interface TwakeApp {
  slug: string; name: string; url: string; icon?: string;
  /** Several accounts (ADR 034, Q15): the accounts that have this application, the primary one first. */
  accounts?: { id: string; label: string; color: string }[];
  /** Hidden by the space (its flags): never sent to the views, known for the title of its window. */
  hidden?: boolean;
}
export interface AppsList { apps: TwakeApp[]; error?: string }

export interface SystemChecks { fuse: boolean; fileManager: string | null; trayHost: boolean }
export interface AddressCheck { ok: boolean; url?: string; name?: string; error?: string }
export interface DiskInfo { path: string; free: number; total: number }
export interface NetCheck { reachable: boolean; latencyMs?: number; host: string }

export type UiAction = (
  | { type: 'open-drive' } | { type: 'apps' } | { type: 'open-twake' }
  | { type: 'open-prefs'; tab?: PrefsTab } | { type: 'open-conflicts'; id?: number } | { type: 'open-activity' }
  | { type: 'close' } | { type: 'restart-service' } | { type: 'open-logs' } | { type: 'diagnostic' }
  | { type: 'open-path'; path: string } | { type: 'open-url'; url: string } | { type: 'logout' } | { type: 'quit' }
  | { type: 'open-main' } | { type: 'open-home' } | { type: 'open-app'; slug: string }
  | { type: 'open-launcher'; source?: 'main' | 'panel' } | { type: 'reauthorize' }
  // macOS: where the user allows the extension that shows the Drive in the Finder.
  | { type: 'open-extension-settings' }
  // Several accounts (ADR 034): the window's account ('all': merged views), the wizard in "add" mode, removal (Q5,
  // Q16: `when: 'sent'` waits for the pending changes), label / colour, order (the first one is the primary account).
  | { type: 'select-account'; id: string } | { type: 'add-account' }
  | { type: 'remove-account'; id: string; when?: 'now' | 'sent' }
  | { type: 'set-account'; id: string; label?: string; color?: string }
  | { type: 'move-account'; id: string; to: number })
  // Target account of the action (default: the window's account, then the primary one).
  & { account?: string };

/** What the launcher asks the main process to open (src/main/launcher.ts). */
export type LauncherRun = (
  | { type: 'open'; kind: 'file' | 'folder'; path: string; localPath?: string | null }
  | { type: 'reveal'; path: string; localPath?: string | null }
  | { type: 'drive-web'; dirId?: string | null }
  | { type: 'app'; slug: string; browser?: boolean }
  | { type: 'command'; id: string }
  | { type: 'new-document'; dir: string; ext: 'docx' | 'xlsx' | 'pptx'; name: string }
) & {
  /** Several accounts (ADR 034): the account of the item (default: the primary one). */
  account?: string;
};

/** How the launcher's global shortcut works in this session (Preferences › Lanceur). */
export interface LauncherShortcut {
  /** global: Electron globalShortcut (Windows, macOS, X11); portal: GlobalShortcuts portal (Wayland); gnome: GNOME
   *  custom shortcut running `--launcher` (Wayland fallback); none. */
  method: 'global' | 'portal' | 'gnome' | 'none';
  /** Accelerator in use (Electron syntax), null when none works. */
  accelerator: string | null;
  ok: boolean;
  /** Keys as shown (the portal may report the trigger chosen by the user). */
  keys: string | null;
  error?: string;
  note?: string;
  /** Command bound by the Wayland fallback. */
  command?: string;
  /** Default accelerator of this session (OS and desktop: Ctrl+Alt+Space under GNOME, P42). */
  defaultAccelerator?: string;
  gnome?: { available: boolean; installed: boolean; accelerator: string | null; free?: string | null; conflicts?: Record<string, string> };
}


/** Page shown in the wizard's embedded authorization view. `email-code`: cozy-stack asks for the 6-digit code sent by
 *  e-mail that confirms the full scope (ADR 025). */
export type WizardStage = 'login' | 'email-code' | 'consent' | 'other';

export type WizardEvent =
  | { type: 'auth-url'; url: string }
  | { type: 'auth-stage'; stage: WizardStage }
  | { type: 'auth-done'; account: Account }
  | { type: 'auth-error'; message: string };

export interface Bounds { x: number; y: number; width: number; height: number }

export type RpcReply<T> = { ok: true; result: T } | { ok: false; error: { code?: number; message: string } };

/** API exposed by the preload script as `window.twake`. */
export interface TwakeBridge {
  view: ViewName;
  /** `account`: the service of that account; default the window's account ('all': merged lists). */
  rpc<M extends MethodName>(method: M, params?: ParamsOf<M>, account?: string): Promise<ResultOf<M>>;
  onEvent(cb: (e: ServiceEvent) => void): () => void;
  onState(cb: (s: Partial<UiState>) => void): () => void;
  getState(): Promise<UiState>;
  setConfig(patch: Partial<UiConfig>): Promise<UiConfig>;
  action(a: UiAction): Promise<unknown>;
  diskInfo(): Promise<DiskInfo>;
  netCheck(): Promise<NetCheck>;
  /** Twake applications of the connected space (launcher of the main window). */
  apps(): Promise<AppsList>;
  launcher: {
    /** The window is being shown (reset, focus the field; `query`: text to start with). */
    onShow(cb: (e: { query: string; source: string }) => void): () => void;
    onHidden(cb: () => void): () => void;
    /** First frame painted after a show: the main process measures the delay. */
    shown(): Promise<number>;
    hide(): Promise<void>;
    history(): Promise<import('./launcher').UsageHistory>;
    use(key: string, info: Omit<import('./launcher').UsageEntry, 'n' | 'last'>, query: string): Promise<import('./launcher').UsageHistory>;
    run(r: LauncherRun): Promise<string | null>;
    shortcut(): Promise<LauncherShortcut>;
    setShortcut(accelerator: string): Promise<LauncherShortcut>;
    gnome(install: boolean): Promise<LauncherShortcut>;
    /** Files the platform finds by their text (`POST /files/search`, ADR 028 F6); null: offline, or no search on
     *  the platform. */
    remoteSearch(q: string): Promise<import('../service/contract').SearchHit[] | null>;
    onShortcut(cb: (s: LauncherShortcut) => void): () => void;
  };
  wizard: {
    checkAddress(address: string): Promise<AddressCheck>;
    /** `reauth`: new authorization of the connected device (same client, full scope, ADR 025). */
    startAuth(url: string, bounds: Bounds, reauth?: boolean): Promise<void>;
    setAuthBounds(bounds: Bounds): Promise<void>;
    cancelAuth(): Promise<void>;
    systemChecks(): Promise<SystemChecks>;
    chooseFolder(current: string): Promise<string | null>;
    /** Installs and starts the sync service on this mount point (before the offline step). */
    startService(mountPoint: string, label?: string): Promise<{ ok: boolean; mode?: string; error?: string }>;
    /** The account being set up (added account: label and folder proposed, the others' to avoid). */
    account(): Promise<WizardAccount | null>;
    finish(choices:{ mountPoint: string; offlineMode: UiConfig['offlineMode']; pinned: string[]; launchAtLogin: boolean }): Promise<void>;
    onEvent(cb: (e: WizardEvent) => void): () => void;
  };
}

/** Account being set up in the wizard (ADR 034, « Libellé et dossier »). */
export interface WizardAccount {
  id: string;
  label: string;
  color: string;
  mountPoint: string;
  /** No other account on this computer. */
  first: boolean;
  others: { label: string; url: string }[];
  proposedLabel: string;
}

export const IPC = {
  rpc: 'tdesk:rpc',
  event: 'tdesk:event',
  state: 'tdesk:state',
  getState: 'tdesk:get-state',
  setConfig: 'tdesk:set-config',
  action: 'tdesk:action',
  disk: 'tdesk:disk',
  net: 'tdesk:net',
  apps: 'tdesk:apps',
  wizCheck: 'tdesk:wiz-check',
  wizStartAuth: 'tdesk:wiz-start-auth',
  wizBounds: 'tdesk:wiz-bounds',
  wizCancel: 'tdesk:wiz-cancel',
  wizChecks: 'tdesk:wiz-checks',
  wizFolder: 'tdesk:wiz-folder',
  wizStartService: 'tdesk:wiz-start-service',
  wizFinish: 'tdesk:wiz-finish',
  wizAccount: 'tdesk:wiz-account',
  wizEvent: 'tdesk:wiz-event',
  launcherShow: 'tdesk:launcher-show',
  launcherHidden: 'tdesk:launcher-hidden',
  launcherShown: 'tdesk:launcher-shown',
  launcherHide: 'tdesk:launcher-hide',
  launcherHistory: 'tdesk:launcher-history',
  launcherUse: 'tdesk:launcher-use',
  launcherRun: 'tdesk:launcher-run',
  launcherShortcut: 'tdesk:launcher-shortcut',
  launcherSetShortcut: 'tdesk:launcher-set-shortcut',
  launcherGnome: 'tdesk:launcher-gnome',
  launcherRemoteSearch: 'tdesk:launcher-remote-search',
  launcherShortcutChanged: 'tdesk:launcher-shortcut-changed',
} as const;
