import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { authorizeUrl, checkAddress, exchangeCode, makePkce, normalizeAddress, parseCallback, REDIRECT_URI, registerClient, revokeClient } from '../../src/main/oauth';
import { SecretStore } from '../../src/main/config';
import { iconPng } from '../../src/main/icons';

describe('addresses', () => {
  it('normalizes user input to a Twake space URL', () => {
    expect(normalizeAddress('ben.twake.app')).toBe('https://ben.twake.app');
    expect(normalizeAddress(' https://ben.twake.app/drive/#/folder ')).toBe('https://ben.twake.app');
    expect(normalizeAddress('ben')).toBe('https://ben.twake.app');
    expect(normalizeAddress('https://ben-drive.twake.app/')).toBe('https://ben.twake.app');
    expect(normalizeAddress('http://cozy.localhost:8080')).toBe('http://cozy.localhost:8080');
    expect(normalizeAddress('http://evil.example')).toBeNull();
    expect(normalizeAddress('')).toBeNull();
  });
  it('checks the space with /public/prelogin', async () => {
    const f = (async (u: string) => (u.endsWith('/public/prelogin') && u.startsWith('https://claire.')
      ? new Response(JSON.stringify({ name: 'Claire' }), { status: 200 }) : new Response('not found', { status: 404 }))) as unknown as typeof fetch;
    expect(await checkAddress('claire.example.org', f)).toEqual({ ok: true, url: 'https://claire.example.org', name: 'Claire' });
    expect((await checkAddress('nobody.example.org', f)).error).toMatch(/^Aucun espace Twake/);
  });
});

describe('OAuth flow', () => {
  it('builds the authorize URL with PKCE S256', () => {
    const p = makePkce();
    expect(crypto.createHash('sha256').update(p.verifier).digest('base64url')).toBe(p.challenge);
    const u = new URL(authorizeUrl('https://ben.twake.app', 'cid', 'st', p.challenge));
    expect(u.pathname).toBe('/auth/authorize');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: 'cid', response_type: 'code', state: 'st', redirect_uri: REDIRECT_URI, code_challenge_method: 'S256' });
    expect(u.searchParams.get('scope')).toContain('io.cozy.files');
  });
  it('parses the callback and checks the state', () => {
    expect(parseCallback('https://ben.twake.app/', 'st')).toBeNull();
    expect(parseCallback(`${REDIRECT_URI}?state=st&code=abc`, 'st')).toEqual({ code: 'abc' });
    expect(parseCallback(`${REDIRECT_URI}?state=other&code=abc`, 'st')).toHaveProperty('error');
    expect(parseCallback(`${REDIRECT_URI}?state=st&error=access_denied`, 'st')).toEqual({ error: 'Autorisation refusée.' });
  });
  it('registers a desktop client, exchanges the code, revokes', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/auth/register')) return new Response(JSON.stringify({ client_id: 'c1', client_secret: 's1', registration_access_token: 'r1', client_name: 'x' }), { status: 201 });
      if (url.endsWith('/auth/access_token')) return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', scope: 'io.cozy.files' }), { status: 200 });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const c = await registerClient('https://ben.twake.app', 'Twake Desktop NG (pc)', '0.1.0', f);
    const body = JSON.parse(String(calls[0].init!.body));
    expect(body).toMatchObject({ client_kind: 'desktop', redirect_uris: [REDIRECT_URI], software_id: 'github.com/Benibur/twake-desktop-ng', client_name: 'Twake Desktop NG (pc)' });
    const t = await exchangeCode('https://ben.twake.app', c, 'code1', 'ver1', f);
    expect(t.access_token).toBe('a');
    expect(new URLSearchParams(String(calls[1].init!.body)).get('code_verifier')).toBe('ver1');
    await revokeClient('https://ben.twake.app', 'c1', 'r1', f);
    expect(calls[2]).toMatchObject({ url: 'https://ben.twake.app/auth/register/c1' });
    expect((calls[2].init!.headers as Record<string, string>).Authorization).toBe('Bearer r1');
  });
});

describe('secret store', () => {
  it('stores encrypted secrets in a 700 directory, file 600', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-sec-'));
    const fake = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s).reverse(), decryptString: (b: Buffer) => Buffer.from(b).reverse().toString() };
    const st = new SecretStore(dir, fake);
    st.save({ client_id: 'c', client_secret: 's', registration_access_token: 'r', access_token: 'a' });
    expect(fs.statSync(path.dirname(st.file)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(st.file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(st.file, 'utf8')).not.toContain('"access_token"');
    expect(st.load()?.access_token).toBe('a');
    st.clear();
    expect(st.load()).toBeNull();
    const none = new SecretStore(dir, { ...fake, isEncryptionAvailable: () => false });
    expect(() => none.save({ client_id: 'c', client_secret: 's', registration_access_token: 'r', access_token: 'a' })).toThrow();
    fs.rmSync(dir, { recursive: true });
  });
});

describe('icons', () => {
  it('draws PNG tray icons', () => {
    const png = iconPng(22, 'conflict');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(22);
  });
});
