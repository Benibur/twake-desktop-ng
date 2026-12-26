// Several Twake accounts on one computer (ADR 034, docs/specs/multi-compte.md): pure helpers, no Electron.
// One account = one space (`https://ben.twake.app`) with its own service (twake-sync@<id>.service), data and cache
// directories, Twake Drive folder, item in the OS secret store and session partition of its application windows.
// The "historical slot" (`legacy`): the paths of an install made before ADR 034 (~/.local/share/twake-desktop,
// partition persist:twake-apps…). The account of such an install keeps them (nothing is moved); a new account takes
// them when no other account holds them, so that a single account looks exactly as before.
import path from 'node:path';
import type { AccountConfig, UiConfig } from '../shared/ipc';
import { slugOfUrl, spaceHosts } from '../apps/hosts';

/** Same rule as twake-core `secrets::account_id`: host in lowercase, `:port` written `_port`. */
export function accountIdOf(url: string): string {
  const rest = url.includes('://') ? url.split('://')[1] : url;
  const hostPort = rest.split(/[/?#]/)[0];
  const host = hostPort.includes('@') ? hostPort.slice(hostPort.lastIndexOf('@') + 1) : hostPort;
  return host.toLowerCase().replace(/:/g, '_');
}

export function sameSpace(a: string, b: string): boolean { return accountIdOf(a) === accountIdOf(b); }

/** Colours of the accounts (pastille with the initial of the label, Q14): the first free one is given. */
export const ACCOUNT_COLORS = ['#6c5ce7', '#00a884', '#e17055', '#0984e3', '#e84393', '#b8860b', '#2d3436'] as const;

export function pickColor(used: string[]): string {
  return ACCOUNT_COLORS.find(c => !used.includes(c)) ?? ACCOUNT_COLORS[used.length % ACCOUNT_COLORS.length];
}

/** Parts of a host that say nothing about the account (provider domains, technical labels). */
const GENERIC = new Set(['twake', 'cozy', 'app', 'cloud', 'www', 'mycozy', 'works', 'com', 'net', 'org', 'fr', 'io', 'dev', 'tdesk', 'sonadresse', 'linagora-saas']);

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Label proposed by the wizard (Q3): the organisation part of an address of a provider (`bandre.linagora.twake.app`
 *  → « Linagora », four labels or more), else the first label (`perso.example.org` → « Perso »); made unique among
 *  `taken`. */
export function defaultLabel(url: string, taken: string[] = []): string {
  const host = accountIdOf(url).replace(/_\d+$/, '');
  const labels = host.split('.').filter(Boolean);
  const org = labels.length < 4 ? undefined : labels.slice(1, -2).find(l => !GENERIC.has(l) && !/^\d+$/.test(l));
  let base = cap(org ?? labels[0] ?? 'Twake');
  if (taken.some(t => t.toLowerCase() === base.toLowerCase())) base = cap(labels[0] ?? base);
  let label = base;
  for (let n = 2; taken.some(t => t.toLowerCase() === label.toLowerCase()); n++) label = `${base} ${n}`;
  return label;
}

/** A label usable in a folder name (no path separator, no control character). */
export function folderSafe(label: string): string {
  return label.replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || 'Twake';
}

/** The name macOS gives to the folder of an account: after the application and the label, without their spaces. */
const macFolderName = (label: string) => `TwakeDrive-${folderSafe(label).replace(/ /g, '')}`;

/** Twake Drive folder of an account (Q3): `~/Twake Drive` for the first one, `~/Twake Drive - <label>` after. macOS puts it
 *  where it wants: only a guess, until the service tells (`folder` of its status). */
export function defaultMountPoint(home: string, label: string, first: boolean, platform: string = process.platform): string {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  if (platform === 'darwin') return join(home, 'Library', 'CloudStorage', macFolderName(label));
  return join(home, first ? 'Twake Drive' : `Twake Drive - ${folderSafe(label)}`);
}

/** Why `mountPoint` cannot be used next to the other accounts' folders, or null. */
export function folderConflict(mountPoint: string, others: { label: string; mountPoint: string }[]): string | null {
  const norm = (p: string) => path.resolve(p).replace(/\/+$/, '');
  const mp = norm(mountPoint);
  for (const o of others) {
    const op = norm(o.mountPoint);
    if (mp === op) return `Ce dossier est déjà celui du compte « ${o.label} ».`;
    if (mp.startsWith(`${op}/`)) return `Ce dossier est dans celui du compte « ${o.label} ».`;
    if (op.startsWith(`${mp}/`)) return `Ce dossier contient celui du compte « ${o.label} ».`;
  }
  return null;
}

/** macOS names the folder of an account after its label: why `label` cannot be used next to the others', or null. */
export function labelConflict(label: string, others: { label: string }[]): string | null {
  const name = (l: string) => macFolderName(l).normalize('NFC').toLowerCase();
  const same = others.find(o => name(o.label) === name(label));
  return same ? `Ce libellé est trop proche de celui du compte « ${same.label} » : le Finder donnerait le même nom à leurs deux dossiers.` : null;
}

/** Where an account keeps its things (macOS: service-macos.ts `macPaths` for the first ones). */
export interface AccountPaths {
  /** twake-sync --data-dir (database, pending, index, socket). */
  dataDir: string;
  /** twake-sync --cache-dir. */
  cacheDir: string;
  socket: string;
  /** Session partition of its application windows and of the wizard's login page (ADR 025, Q9). */
  partition: string;
  /** Base directory of the application windows' copies (`apps-cache/`) and of the apps list. */
  appsDir: string;
  /** Spawn mode (no systemd): pid and launch files. */
  runDir: string;
  /** Spawn mode: log of the detached service. */
  serviceLog: string;
  /** systemd unit of its service (template instance). */
  unit: string;
  /** Environment file read by the unit (`twake-sync@.service`). */
  envFile: string;
}

export function accountPaths(a: Pick<AccountConfig, 'id' | 'legacy'>, home: string, userData: string, configHome = path.join(home, '.config')): AccountPaths {
  const share = path.join(home, '.local', 'share', 'twake-desktop');
  const cache = path.join(home, '.cache', 'twake-desktop');
  const dataDir = a.legacy ? share : path.join(share, 'accounts', a.id);
  return {
    dataDir,
    cacheDir: a.legacy ? cache : path.join(cache, 'accounts', a.id),
    socket: path.join(dataDir, 'twake-sync.sock'),
    partition: a.legacy ? 'persist:twake-apps' : `persist:twake-apps-${a.id}`,
    appsDir: a.legacy ? userData : path.join(userData, 'accounts', a.id),
    runDir: a.legacy ? path.join(userData, 'run') : path.join(userData, 'run', a.id),
    serviceLog: path.join(userData, 'logs', a.legacy ? 'twake-sync.log' : `twake-sync-${a.id}.log`),
    unit: `twake-sync@${a.id}.service`,
    envFile: path.join(configHome, 'twake-desktop-ng', 'accounts', `${a.id}.env`),
  };
}

/** A new account entry (wizard, after the authorization). */
export function newAccount(o: { url: string; name?: string; clientId?: string; deviceName: string; label?: string; mountPoint?: string }, existing: AccountConfig[], home: string, platform: string = process.platform): AccountConfig {
  const label = o.label?.trim() || defaultLabel(o.url, existing.map(a => a.label));
  return {
    id: accountIdOf(o.url), url: o.url.replace(/\/+$/, ''), name: o.name, clientId: o.clientId, deviceName: o.deviceName,
    label, color: pickColor(existing.map(a => a.color)),
    mountPoint: o.mountPoint ?? defaultMountPoint(home, label, existing.length === 0, platform),
    offlineMode: 'on_demand',
    legacy: !existing.some(a => a.legacy),
  };
}

/** config.json written before ADR 034 (`account`, `mountPoint`, `offlineMode`, `autoLoginOffered` at the top) → one
 *  account in the historical slot. Idempotent: a config that has `accounts` is returned unchanged. */
export function migrateConfig(stored: Partial<UiConfig> & Record<string, unknown>): Partial<UiConfig> {
  if (Array.isArray(stored.accounts)) return stored;
  const acc = stored.account;
  if (!acc) return { ...stored, accounts: [] };
  const first: AccountConfig = {
    id: accountIdOf(acc.url), url: acc.url, name: acc.name, clientId: acc.clientId, deviceName: acc.deviceName,
    label: defaultLabel(acc.url), color: ACCOUNT_COLORS[0],
    mountPoint: (stored.mountPoint as string | undefined) ?? '', offlineMode: stored.offlineMode ?? 'on_demand',
    legacy: true, autoLoginOffered: stored.autoLoginOffered,
  };
  return { ...stored, accounts: [first] };
}

/** The account whose Twake Drive folder holds `p` (deepest folder first), or null. */
export function accountOfPath<T extends { mountPoint: string }>(p: string, accounts: T[]): T | null {
  const abs = path.resolve(p);
  const hits = accounts.filter(a => a.mountPoint && (abs === path.resolve(a.mountPoint) || abs.startsWith(`${path.resolve(a.mountPoint)}${path.sep}`)));
  return hits.sort((x, y) => y.mountPoint.length - x.mountPoint.length)[0] ?? null;
}

/** The account of a Twake address: the space itself or one of its applications (`https://ben-drive.twake.app/`). */
export function accountOfUrl<T extends { url: string }>(u: string, accounts: T[]): T | null {
  return accounts.find(a => { try { return slugOfUrl(spaceHosts(a.url), u) !== null; } catch { return false; } }) ?? null;
}
