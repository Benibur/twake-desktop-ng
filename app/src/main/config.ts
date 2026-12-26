// App configuration (no secrets), in the userData directory forced to mode 700. The OAuth secrets
// live in the OS secret store, shared with the sync services (account.ts). Accounts (ADR 034): `accounts`, the
// primary one first; a config.json written before (one `account` at the top) is migrated when read (accounts.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountConfig, UiConfig } from '../shared/ipc';
import { migrateConfig } from './accounts';

export const DEFAULT_CONFIG = (home = os.homedir()): UiConfig => ({
  accounts: [],
  account: null,
  mountPoint: process.platform === 'win32' ? path.join(home, 'Twake Drive') : `${home}/Twake Drive`,
  offlineMode: 'on_demand',
  launchAtLogin: true,
  keepOpenedFiles: true,
  refreshPolicy: 'always',
  minFree: '5G',
  evictAfter: '30',
  uploadLimit: 'none',
  downloadLimit: 'none',
  meteredPolicy: 'upload_only',
  proxy: 'system',
  officeCollaborative: true,
  updateChannel: 'test',
  logLevel: 'normal',
  launcherShortcut: '',
  launcherEnabled: true,
});

export class ConfigStore {
  readonly file: string;
  private data: UiConfig;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    this.file = path.join(dir, 'config.json');
    let stored: Partial<UiConfig> = {};
    try { stored = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    const migrated = !Array.isArray(stored.accounts) && !!stored.account;
    // (the defaults first: an old config without `mountPoint` meant the default folder)
    const base: Partial<UiConfig> = { ...DEFAULT_CONFIG(), ...stored };
    if (!Array.isArray(stored.accounts)) delete base.accounts;
    this.data = { ...DEFAULT_CONFIG(), ...migrateConfig(base as Partial<UiConfig> & Record<string, unknown>) };
    // The per-account fields of the old format stay only inside `accounts`.
    this.data.account = null;
    if (migrated) this.write();
  }

  private write() { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 }); }

  accounts(): AccountConfig[] { return structuredClone(this.data.accounts); }

  /** Adds or replaces (same id) an account; new ones go last. */
  putAccount(a: AccountConfig): AccountConfig[] {
    const i = this.data.accounts.findIndex(x => x.id === a.id);
    if (i >= 0) this.data.accounts[i] = a; else this.data.accounts.push(a);
    this.write();
    return this.accounts();
  }

  patchAccount(id: string, patch: Partial<AccountConfig>): AccountConfig | null {
    const a = this.data.accounts.find(x => x.id === id);
    if (!a) return null;
    Object.assign(a, patch, { id: a.id });
    this.write();
    return structuredClone(a);
  }

  removeAccount(id: string): AccountConfig[] {
    this.data.accounts = this.data.accounts.filter(x => x.id !== id);
    this.write();
    return this.accounts();
  }

  /** Moves an account to position `to` (0 = primary account). */
  moveAccount(id: string, to: number): AccountConfig[] {
    const i = this.data.accounts.findIndex(x => x.id === id);
    if (i < 0) return this.accounts();
    const [a] = this.data.accounts.splice(i, 1);
    this.data.accounts.splice(Math.max(0, Math.min(to, this.data.accounts.length)), 0, a);
    this.write();
    return this.accounts();
  }

  get(): UiConfig { return structuredClone(this.data); }

  /** Global settings. The per-account fields (`account`, `mountPoint`, `offlineMode`, `autoLoginOffered`, `accounts`)
   *  go through the account methods above. */
  set(patch: Partial<UiConfig>): UiConfig {
    const { account: _a, accounts: _l, ...rest } = patch;
    this.data = { ...this.data, ...rest };
    this.write();
    return this.get();
  }
}
