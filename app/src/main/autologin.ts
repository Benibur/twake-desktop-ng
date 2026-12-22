// Automatic sign-in of the Twake applications (ADR 025, option A chosen by Ben on 2026-12-22).
// The device token (full scope `*`, OS secret store only, ADR 015) mints a single-use session code
// (`POST /auth/session_code`) right before a Twake application is opened, in our windows (partition
// persist:twake-apps) or in the default browser: `https://<app>/?session_code=…` opens a web session without any
// login page. The code is never logged nor stored: it only goes into the address that is opened.
// Installs made before ADR 025 have a narrower token: no code (the applications fall back to the web session kept
// since the wizard, or to the login page), and a re-authorization is proposed (Preferences, first app window).
import { createSessionCode, hasFullScope, SessionCodeError, withSessionCode } from './oauth';

type Fetch = typeof fetch;

import type { AutoLoginState } from '../shared/ipc';
export type { AutoLoginState };

export interface AutoLoginDeps {
  /** Address of the connected space, null when not connected. */
  instance: () => string | null;
  /** The stored account's access token and scope (OS secret store), null when there is none. */
  loadToken: () => Promise<{ access_token: string; scope?: string } | null>;
  fetch?: Fetch;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Delay before reading the secret store again after a refused token (the service may be refreshing it). */
  retryDelayMs?: number;
}

export class AutoLogin {
  private st: AutoLoginState = 'unknown';
  private listeners = new Set<(s: AutoLoginState) => void>();
  constructor(private readonly d: AutoLoginDeps) {}

  state(): AutoLoginState { return this.st; }

  onChange(cb: (s: AutoLoginState) => void): () => void { this.listeners.add(cb); return () => this.listeners.delete(cb); }

  private set(s: AutoLoginState) {
    if (s === this.st) return;
    this.st = s;
    this.d.log('autologin-state', { state: s });
    for (const cb of this.listeners) cb(s);
  }

  /** Reads the scope of the stored token again (after the wizard, a re-authorization, at start). */
  async refresh(): Promise<AutoLoginState> {
    if (!this.d.instance()) { this.set('unknown'); return this.st; }
    const tok = await this.d.loadToken().catch(() => null);
    // A token saved before `scope` was stored: assumed narrow until a session code proves otherwise.
    this.set(!tok ? 'unknown' : hasFullScope(tok.scope) ? 'full' : 'needs-reauth');
    return this.st;
  }

  /** A fresh session code, or null (no account, narrow token, network or server error: the caller opens the address
   *  as it is). Never throws, never logs the code. */
  async mint(): Promise<string | null> {
    const url = this.d.instance();
    if (!url) return null;
    let tok = await this.d.loadToken().catch(() => null);
    if (!tok) return null;
    if (tok.scope !== undefined && !hasFullScope(tok.scope)) { this.set('needs-reauth'); return null; }
    const f = this.d.fetch ?? fetch;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const code = await createSessionCode(url, tok.access_token, f);
        this.set('full');
        return code;
      } catch (e) {
        const reason = e instanceof SessionCodeError ? e.reason : 'network';
        // An expired access token answers 401 too: the sync service refreshes it and writes it back to the secret
        // store; read it once more before concluding that the token is too narrow.
        if (reason === 'scope' && attempt === 0) {
          await new Promise(r => setTimeout(r, this.d.retryDelayMs ?? 1500));
          const again = await this.d.loadToken().catch(() => null);
          if (again && again.access_token !== tok.access_token) { tok = again; continue; }
        }
        if (reason === 'scope') this.set('needs-reauth');
        this.d.log('session-code-failed', { reason });
        return null;
      }
    }
    return null;
  }

  /** `url` with a fresh session code, or null when none could be made. */
  async signedUrl(url: string): Promise<string | null> {
    const code = await this.mint();
    if (!code) return null;
    this.d.log('session-code', { host: safeHost(url) }); // never the code itself
    return withSessionCode(url, code);
  }
}

function safeHost(u: string): string {
  try { return new URL(u).host; } catch { return ''; }
}
