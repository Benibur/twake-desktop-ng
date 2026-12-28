// OAuth account of the device in the OS secret store, through the sync service binary
// (`twake-sync account save|show|delete`): one implementation of the storage schema, shared with
// the service that reads the tokens and writes the refreshed ones back.
// Schema: core/README.md « Compte et jetons » (Linux: Secret Service item with the attributes
// application=twake-desktop-ng, kind=oauth-account; Windows: Credential Manager, generic
// credential "twake-desktop-ng/account"; macOS: Keychain, generic password with this service name;
// secret = JSON below).
import { execFile } from 'node:child_process';

/** JSON stored in the secret store (snake_case, as read by twake-core `secrets::Account`). */
export interface StoredAccount {
  version?: number;
  instance: string;
  client_id: string;
  client_secret: string;
  registration_access_token: string;
  access_token: string;
  refresh_token?: string;
  scope?: string;
  updated_at?: number;
}

/** Runs the helper binary with `args`, `stdin`; resolves with stdout or rejects. */
export type Runner = (args: string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

export function binaryRunner(bin: string, env: NodeJS.ProcessEnv = process.env): Runner {
  return (args, stdin) => new Promise(resolve => {
    const child = execFile(bin, args, { env, timeout: 30000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.end(stdin ?? '');
  });
}

export class AccountStore {
  private store = 'unknown';
  private readonly run: Runner;

  /** `url`: only the item of this space (`--instance`, ADR 034). On Windows the service holds a single account so far:
   *  its program refuses the option, and reads the item saved without it. */
  constructor(run: Runner, url?: string, platform: NodeJS.Platform = process.platform) {
    this.run = url && platform !== 'win32' ? (args, stdin) => run(['--instance', url, ...args], stdin) : run;
  }

  /** Secret store used (`secret-service`, `credential-manager`), known after the first call. */
  backend(): string { return this.store; }

  async save(a: StoredAccount): Promise<void> {
    const r = await this.run(['account', 'save'], JSON.stringify({ version: 1, ...a, updated_at: Date.now() / 1000 }));
    if (r.code !== 0) throw new Error(`Le coffre de secrets du système n'a pas pu enregistrer le compte : ${lastLine(r.stderr)}`);
    this.store = (JSON.parse(r.stdout) as { store?: string }).store ?? this.store;
  }

  /** The stored account (with its secrets), null when there is none. */
  async load(): Promise<StoredAccount | null> {
    const r = await this.run(['account', 'show', '--secrets']);
    if (r.code === 3) return null; // no account
    if (r.code !== 0) throw new Error(`Coffre de secrets inaccessible : ${lastLine(r.stderr)}`);
    return JSON.parse(r.stdout) as StoredAccount;
  }

  /** Public description (no secret): instance, client_id, can_refresh, store. */
  async describe(): Promise<Record<string, unknown> | null> {
    const r = await this.run(['account', 'show']);
    if (r.code !== 0 && r.code !== 3) return null;
    const v = JSON.parse(r.stdout) as Record<string, unknown>;
    if (typeof v.store === 'string') this.store = v.store;
    return v.account === null ? null : v;
  }

  async clear(): Promise<void> {
    const r = await this.run(['account', 'delete']);
    if (r.code !== 0) throw new Error(`Effacement du compte impossible : ${lastLine(r.stderr)}`);
  }
}

function lastLine(s: string): string {
  return s.trim().split('\n').pop() ?? '';
}
