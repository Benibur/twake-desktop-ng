// App configuration (no secrets), in the userData directory forced to mode 700. The OAuth secrets
// live in the OS secret store, shared with the sync service (account.ts).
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
    this.data = { ...DEFAULT_CONFIG(), ...stored };
  }

  get(): UiConfig { return structuredClone(this.data); }

  set(patch: Partial<UiConfig>): UiConfig {
    this.data = { ...this.data, ...patch };
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    return this.get();
  }
}
