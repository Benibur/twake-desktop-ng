// App configuration (no secrets) and OAuth secrets (encrypted with Electron safeStorage, i.e. the
// OS keyring: libsecret / gnome-keyring on Linux, Keychain on macOS, DPAPI on Windows).
// Both live in the userData directory, forced to mode 700.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UiConfig } from '../shared/ipc';

export const DEFAULT_CONFIG = (home = os.homedir()): UiConfig => ({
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
    this.data = { ...DEFAULT_CONFIG(), ...stored };
  }

  get(): UiConfig { return structuredClone(this.data); }

  set(patch: Partial<UiConfig>): UiConfig {
    this.data = { ...this.data, ...patch };
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    return this.get();
  }
}

/** Minimal interface of Electron's safeStorage (injected so it can be faked in unit tests). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export interface Secrets {
  client_id: string;
  client_secret: string;
  registration_access_token: string;
  access_token: string;
  refresh_token?: string;
  scope?: string;
}

export class SecretStore {
  readonly file: string;
  constructor(dir: string, private readonly safe: SafeStorageLike) {
    const d = path.join(dir, 'secrets');
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
    this.file = path.join(d, 'account.bin');
  }

  /** Storage backend reported by Electron (e.g. gnome_libsecret, kwallet5, basic_text on Linux). */
  backend(): string {
    if (process.platform !== 'linux') return process.platform === 'darwin' ? 'keychain' : 'dpapi';
    return this.safe.getSelectedStorageBackend?.() ?? 'unknown';
  }

  save(s: Secrets) {
    if (!this.safe.isEncryptionAvailable()) throw new Error('Le coffre de secrets du système n\'est pas disponible.');
    fs.writeFileSync(this.file, this.safe.encryptString(JSON.stringify(s)), { mode: 0o600 });
  }

  load(): Secrets | null {
    try { return JSON.parse(this.safe.decryptString(fs.readFileSync(this.file))); } catch { return null; }
  }

  clear() { fs.rmSync(this.file, { force: true }); }
}
