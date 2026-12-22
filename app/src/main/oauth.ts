// OAuth 2 against a Twake space (cozy-stack): dynamic client registration (client_kind desktop),
// authorization code flow with PKCE (S256), token exchange, refresh and revocation.
// See ~/dev/cozy-stack/docs/auth.md. Pure functions over an injectable fetch (unit-tested).
import crypto from 'node:crypto';
import type { AddressCheck } from '../shared/ipc';

type Fetch = typeof fetch;

export const REDIRECT_URI = 'http://localhost/twake-desktop-ng/oauth/callback';
export const SOFTWARE_ID = 'github.com/Benibur/twake-desktop-ng';
/** Full scope (`*`, ADR 025, option A chosen by Ben on 2026-12-22): besides the sync (files), the quota and the list of
 *  applications, it lets the device mint single-use session codes (`POST /auth/session_code`) so that the Twake
 *  applications open already signed in, in our windows and in the browser. cozy-stack asks the user once to confirm
 *  it with a 6-digit code sent by e-mail (client not certified as "flagship"), on the authorize page itself. */
export const SCOPE = '*';
/** Scope requested before ADR 025 (installs made before 2026-12-22): sync, quota, applications. No session codes. */
export const LEGACY_SCOPE = 'io.cozy.files io.cozy.settings:GET io.cozy.apps:GET';

/** True when a token of this scope can mint session codes (maximal permission set). */
export function hasFullScope(scope: string | undefined | null): boolean {
  return (scope ?? '').trim() === '*';
}

/** "ben.twake.app", "https://ben.twake.app/drive" -> "https://ben.twake.app"; "ben" -> "https://ben.twake.app". */
export function normalizeAddress(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (!s.includes('.') && !s.includes(':') && /^[a-z0-9-]+$/i.test(s)) s = `${s}.twake.app`;
    s = `https://${s}`;
  }
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (!u.hostname || (u.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(u.hostname) && !u.hostname.endsWith('.localhost'))) {
    // Plain HTTP only for local development stacks.
    if (u.protocol === 'http:') return null;
  }
  // Twake apps use flat sub-domains (ben-drive.twake.app): map them back to the space address.
  const m = u.hostname.match(/^([a-z0-9]+)-(drive|home|settings|photos|notes|store|mespapiers|contacts|passwords|mail)\.(.+)$/i);
  if (m) u.hostname = `${m[1]}.${m[3]}`;
  return `${u.protocol}//${u.host}`;
}

/** Checks that a Twake space answers at this address (GET /public/prelogin). */
export async function checkAddress(input: string, fetchImpl: Fetch = fetch): Promise<AddressCheck> {
  const url = normalizeAddress(input);
  const bad = 'Aucun espace Twake ne répond à cette adresse. Vérifiez l\'orthographe ou votre connexion.';
  if (!url) return { ok: false, error: bad };
  try {
    const r = await fetchImpl(`${url}/public/prelogin`, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
    if (!r.ok) return { ok: false, url, error: bad };
    const j = (await r.json()) as { name?: string };
    return { ok: true, url, name: j.name };
  } catch {
    return { ok: false, url, error: bad };
  }
}

export interface OAuthClient { client_id: string; client_secret: string; registration_access_token: string; client_name: string }

export async function registerClient(url: string, deviceName: string, version: string, fetchImpl: Fetch = fetch): Promise<OAuthClient> {
  const r = await fetchImpl(`${url}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      redirect_uris: [REDIRECT_URI],
      client_name: deviceName,
      client_kind: 'desktop',
      software_id: SOFTWARE_ID,
      software_version: version,
      client_uri: 'https://github.com/Benibur/twake-desktop-ng',
    }),
  });
  if (!r.ok) throw new Error(`Enregistrement de l'application refusé (${r.status})`);
  return (await r.json()) as OAuthClient;
}

export interface Pkce { verifier: string; challenge: string }
export function makePkce(): Pkce {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function authorizeUrl(url: string, clientId: string, state: string, challenge: string, scope = SCOPE): string {
  const q = new URLSearchParams({
    client_id: clientId, response_type: 'code', scope, state, redirect_uri: REDIRECT_URI,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  return `${url}/auth/authorize?${q}`;
}

/** Parses the redirect to REDIRECT_URI. Returns null when `target` is not our callback. */
export function parseCallback(target: string, expectedState: string): { code: string } | { error: string } | null {
  if (!target.startsWith(REDIRECT_URI)) return null;
  const u = new URL(target);
  if (u.searchParams.get('state') !== expectedState) return { error: 'Réponse d\'autorisation invalide (state).' };
  const err = u.searchParams.get('error');
  if (err) return { error: err === 'access_denied' ? 'Autorisation refusée.' : `Autorisation refusée (${err}).` };
  const code = u.searchParams.get('code') ?? u.searchParams.get('access_code');
  return code ? { code } : { error: 'Réponse d\'autorisation sans code.' };
}

export interface Tokens { access_token: string; refresh_token?: string; scope?: string; token_type?: string }

async function tokenRequest(url: string, body: Record<string, string>, fetchImpl: Fetch): Promise<Tokens> {
  const r = await fetchImpl(`${url}/auth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
  });
  if (!r.ok) throw new Error(`Échange du code refusé (${r.status})`);
  return (await r.json()) as Tokens;
}

export function exchangeCode(url: string, c: OAuthClient, code: string, verifier: string, fetchImpl: Fetch = fetch) {
  return tokenRequest(url, { grant_type: 'authorization_code', code, client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier }, fetchImpl);
}

export function refreshTokens(url: string, c: { client_id: string; client_secret: string }, refresh: string, fetchImpl: Fetch = fetch) {
  return tokenRequest(url, { grant_type: 'refresh_token', refresh_token: refresh, client_id: c.client_id, client_secret: c.client_secret }, fetchImpl);
}

/** Unregisters the client: the device disappears from the account's connected devices. */
export async function revokeClient(url: string, clientId: string, registrationToken: string, fetchImpl: Fetch = fetch): Promise<void> {
  const r = await fetchImpl(`${url}/auth/register/${encodeURIComponent(clientId)}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${registrationToken}` },
  });
  if (!r.ok && r.status !== 404) throw new Error(`Révocation refusée (${r.status})`);
}

// ---------------------------------------------------------------- session codes (ADR 025)
/** Why no session code could be made: `scope` = the device token is not of full scope (install made before ADR 025,
 *  re-authorization needed); `refused` = the space refused it (other 4xx); `network` / `server` = try again later. */
export type SessionCodeFailure = 'scope' | 'refused' | 'network' | 'server';
export class SessionCodeError extends Error {
  constructor(readonly reason: SessionCodeFailure, message: string) { super(message); }
}

/** Single-use code that opens a web session of the space (`POST /auth/session_code` with the device token, valid one
 *  minute, cleared at first use). Never logged, never stored: it goes only into the URL that is opened. */
export async function createSessionCode(url: string, accessToken: string, fetchImpl: Fetch = fetch): Promise<string> {
  let r: Response;
  try {
    r = await fetchImpl(`${url}/auth/session_code`, {
      method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000),
    });
  } catch (e) { throw new SessionCodeError('network', `session code: ${(e as Error).message}`); }
  if (r.status >= 500 || r.status === 429) throw new SessionCodeError('server', `session code refused (${r.status})`);
  // 401: a token without the maximal permission set (or a client not certified): re-authorization needed. A 403 is
  // the passphrase variant asking for 2FA: never expected with a token.
  if (r.status === 401 || r.status === 403) throw new SessionCodeError('scope', `session code refused (${r.status})`);
  if (!r.ok) throw new SessionCodeError('refused', `session code refused (${r.status})`);
  const j = (await r.json().catch(() => ({}))) as { session_code?: string };
  if (!j.session_code) throw new SessionCodeError('refused', 'session code: empty answer');
  return j.session_code;
}

/** `url` with `session_code=<code>` added to its query (the fragment — Twake apps route with it — is kept). */
export function withSessionCode(url: string, code: string): string {
  const u = new URL(url);
  u.searchParams.set('session_code', code);
  return u.toString();
}

/** `url` without its session code: what may be logged, recorded or shown. */
export function stripSessionCode(url: string): string {
  if (!url.includes('session_code')) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has('session_code')) return url;
    u.searchParams.delete('session_code');
    return u.toString();
  } catch { return url.replace(/([?&])session_code=[^&#]*&?/, '$1').replace(/[?&](#|$)/, '$1'); }
}

/** The login page of the space a Twake application was sent to (lost or expired web session): the application address
 *  it should come back to, or null when `target` is not such a page. Only addresses of the space's applications are
 *  returned (`isAppUrl`), never another site. */
export function loginRedirectTarget(target: string, spaceOrigin: string, isAppUrl: (u: string) => boolean): string | null {
  let u: URL;
  try { u = new URL(target); } catch { return null; }
  if (`${u.protocol}//${u.host}` !== spaceOrigin || u.pathname !== '/auth/login') return null;
  const back = u.searchParams.get('redirect');
  if (!back) return null;
  try { return new URL(back).protocol === 'https:' && isAppUrl(back) ? back : null; } catch { return null; }
}
