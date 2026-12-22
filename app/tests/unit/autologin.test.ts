// Automatic sign-in of the Twake applications (ADR 025): session codes minted with the device token.
import { describe, expect, it } from 'vitest';
import { createSessionCode, hasFullScope, LEGACY_SCOPE, loginRedirectTarget, SCOPE, SessionCodeError, stripSessionCode, withSessionCode } from '../../src/main/oauth';
import { AutoLogin } from '../../src/main/autologin';
import { slugOfUrl, spaceHosts } from '../../src/apps/hosts';

const SPACE = 'https://alice.twake.app';
type Call = { url: string; auth?: string };

function stack(answers: (call: Call, n: number) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const call = { url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization };
    calls.push(call);
    return answers(call, calls.length);
  }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (v: unknown, status = 201) => new Response(JSON.stringify(v), { status });

describe('session codes (POST /auth/session_code)', () => {
  it('asks for the full scope and recognizes it', () => {
    expect(SCOPE).toBe('*');
    expect(hasFullScope('*')).toBe(true);
    expect(hasFullScope(' * ')).toBe(true);
    expect(hasFullScope(LEGACY_SCOPE)).toBe(false);
    expect(hasFullScope(undefined)).toBe(false);
  });
  it('mints a code with the device token', async () => {
    const { f, calls } = stack(() => json({ session_code: 'C0DE' }));
    expect(await createSessionCode(SPACE, 'tok', f)).toBe('C0DE');
    expect(calls).toEqual([{ url: `${SPACE}/auth/session_code`, auth: 'Bearer tok' }]);
  });
  it('tells a narrow token (401) from a server or network problem', async () => {
    const reason = async (f: typeof fetch) => createSessionCode(SPACE, 'tok', f).then(() => 'ok', (e: SessionCodeError) => e.reason);
    expect(await reason(stack(() => new Response('', { status: 401 })).f)).toBe('scope');
    expect(await reason(stack(() => new Response('', { status: 503 })).f)).toBe('server');
    expect(await reason(stack(() => new Response('', { status: 400 })).f)).toBe('refused');
    expect(await reason(stack(() => json({}, 201)).f)).toBe('refused');
    expect(await reason((async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch)).toBe('network');
  });
  it('puts the code in the query, keeps the route, and strips it for logs', () => {
    const u = withSessionCode('https://alice-drive.twake.app/#/folder/io.cozy.files.root-dir', 'C0DE');
    expect(u).toBe('https://alice-drive.twake.app/?session_code=C0DE#/folder/io.cozy.files.root-dir');
    expect(stripSessionCode(u)).toBe('https://alice-drive.twake.app/#/folder/io.cozy.files.root-dir');
    expect(stripSessionCode('https://alice-drive.twake.app/?a=1&session_code=X&b=2')).toBe('https://alice-drive.twake.app/?a=1&b=2');
    expect(stripSessionCode('https://alice-drive.twake.app/')).toBe('https://alice-drive.twake.app/');
  });
  it('recognizes the login redirect of an application, never another site', () => {
    const s = spaceHosts(SPACE);
    const isApp = (u: string) => !!slugOfUrl(s, u);
    const login = (back: string) => `${SPACE}/auth/login?redirect=${encodeURIComponent(back)}`;
    expect(loginRedirectTarget(login('https://alice-drive.twake.app/#/recent'), s.origin, isApp)).toBe('https://alice-drive.twake.app/#/recent');
    expect(loginRedirectTarget(login('https://evil.example/'), s.origin, isApp)).toBeNull();
    expect(loginRedirectTarget(login(`${SPACE}/settings`), s.origin, isApp)).toBeNull(); // the space itself: not an app
    expect(loginRedirectTarget('https://bob.twake.app/auth/login?redirect=https%3A%2F%2Falice-drive.twake.app%2F', s.origin, isApp)).toBeNull();
    expect(loginRedirectTarget(`${SPACE}/auth/authorize?redirect=x`, s.origin, isApp)).toBeNull();
    expect(loginRedirectTarget(`${SPACE}/auth/login`, s.origin, isApp)).toBeNull();
  });
});

describe('AutoLogin', () => {
  const logs: { event: string; data?: Record<string, unknown> }[] = [];
  const log = (event: string, data?: Record<string, unknown>) => { logs.push({ event, data }); };
  const make = (f: typeof fetch, tokens: ({ access_token: string; scope?: string } | null)[]) => {
    let i = 0;
    return new AutoLogin({ instance: () => SPACE, loadToken: async () => tokens[Math.min(i++, tokens.length - 1)], fetch: f, log, retryDelayMs: 1 });
  };

  it('full scope: a signed URL, and the code never logged', async () => {
    logs.length = 0;
    const { f } = stack(() => json({ session_code: 'SECRET-CODE' }));
    const a = make(f, [{ access_token: 't', scope: '*' }]);
    expect(await a.refresh()).toBe('full');
    expect(await a.signedUrl('https://alice-drive.twake.app/')).toBe('https://alice-drive.twake.app/?session_code=SECRET-CODE');
    expect(JSON.stringify(logs)).not.toContain('SECRET-CODE');
  });
  it('narrow token of an older install: no request, re-authorization needed', async () => {
    const { f, calls } = stack(() => json({ session_code: 'x' }));
    const a = make(f, [{ access_token: 't', scope: LEGACY_SCOPE }]);
    expect(await a.refresh()).toBe('needs-reauth');
    expect(await a.signedUrl('https://alice-drive.twake.app/')).toBeNull();
    expect(calls).toHaveLength(0);
  });
  it('a refused token is read again once (refreshed by the sync service meanwhile)', async () => {
    const { f, calls } = stack(c => (c.auth === 'Bearer new' ? json({ session_code: 'OK' }) : new Response('', { status: 401 })));
    const a = make(f, [{ access_token: 'old', scope: '*' }, { access_token: 'new', scope: '*' }]);
    expect(await a.mint()).toBe('OK');
    expect(calls.map(c => c.auth)).toEqual(['Bearer old', 'Bearer new']);
    expect(a.state()).toBe('full');
  });
  it('still refused with the same token: needs re-authorization', async () => {
    const { f } = stack(() => new Response('', { status: 401 }));
    const a = make(f, [{ access_token: 'same', scope: '*' }]);
    const states: string[] = [];
    a.onChange(s => states.push(s));
    expect(await a.mint()).toBeNull();
    expect(a.state()).toBe('needs-reauth');
    expect(states).toEqual(['needs-reauth']);
  });
  it('offline or no account: null, state unchanged', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const a = make(down, [{ access_token: 't', scope: '*' }]);
    await a.refresh();
    expect(await a.mint()).toBeNull();
    expect(a.state()).toBe('full');
    const none = new AutoLogin({ instance: () => null, loadToken: async () => null, log });
    expect(await none.refresh()).toBe('unknown');
    expect(await none.mint()).toBeNull();
  });
});
