// Several Twake accounts (ADR 034): ids, labels, folders, paths, migration of an older config.json, tray menu.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  accountIdOf, accountOfPath, accountOfUrl, accountPaths, ACCOUNT_COLORS, defaultLabel, defaultMountPoint, folderConflict, migrateConfig, newAccount, sameSpace,
} from '../../src/main/accounts';
import { ConfigStore } from '../../src/main/config';
import { buildLinuxMenu, buildPanelContextMenu, mostImportant, tooltip } from '../../src/shared/trayMenu';
import { buildScenario } from '../../src/service/mock/scenarios';

const NOW = new Date(2026, 11, 24, 14, 0, 0).getTime() / 1000;

describe('account ids and labels', () => {
  it('uses the same id as twake-core (host in lowercase, port as _port)', () => {
    expect(accountIdOf('https://Ben.Twake.App/')).toBe('ben.twake.app');
    expect(accountIdOf('http://perso.cozy.localhost:8080/drive')).toBe('perso.cozy.localhost_8080');
    expect(sameSpace('https://ben.twake.app', 'https://BEN.twake.app/')).toBe(true);
    expect(sameSpace('https://ben.twake.app', 'https://pro.twake.app')).toBe(false);
  });
  it('proposes the organisation as label, unique among the others', () => {
    expect(defaultLabel('https://bandre.linagora.twake.app')).toBe('Linagora');
    expect(defaultLabel('https://ben.twake.app')).toBe('Ben');
    expect(defaultLabel('https://perso.cozy.tdesk.dev.sonadresse.com')).toBe('Perso');
    expect(defaultLabel('https://claire.linagora.twake.app', ['Linagora'])).toBe('Claire');
    expect(defaultLabel('https://ben.twake.app', ['Ben'])).toBe('Ben 2');
  });
  it('gives the first account « Twake Drive », the next ones their label', () => {
    expect(defaultMountPoint('/home/b', 'Perso', true, 'linux')).toBe('/home/b/Twake Drive');
    expect(defaultMountPoint('/home/b', 'Pro/Client', false, 'linux')).toBe('/home/b/Twake Drive - Pro Client');
    expect(defaultMountPoint('C:\\Users\\b', 'Pro', false, 'win32')).toBe('C:\\Users\\b\\Twake Drive - Pro');
  });
  it('refuses a folder equal to, inside or around another account\'s', () => {
    const others = [{ label: 'Perso', mountPoint: '/home/b/Twake Drive' }];
    expect(folderConflict('/home/b/Twake Drive/', others)).toMatch(/déjà celui du compte « Perso »/);
    expect(folderConflict('/home/b/Twake Drive/Pro', others)).toMatch(/dans celui/);
    expect(folderConflict('/home/b', others)).toMatch(/contient celui/);
    expect(folderConflict('/home/b/Twake Drive - Pro', others)).toBeNull();
  });
});

describe('account paths', () => {
  it('keeps the paths of an older install for the historical slot, separate ones for the others', () => {
    const legacy = accountPaths({ id: 'ben.twake.app', legacy: true }, '/h', '/h/.config/Twake Desktop NG');
    expect(legacy).toMatchObject({
      dataDir: '/h/.local/share/twake-desktop', cacheDir: '/h/.cache/twake-desktop', socket: '/h/.local/share/twake-desktop/twake-sync.sock',
      partition: 'persist:twake-apps', appsDir: '/h/.config/Twake Desktop NG', unit: 'twake-sync@ben.twake.app.service',
      envFile: '/h/.config/twake-desktop-ng/accounts/ben.twake.app.env',
    });
    const pro = accountPaths({ id: 'pro.example.org', legacy: false }, '/h', '/ud');
    expect(pro).toMatchObject({
      dataDir: '/h/.local/share/twake-desktop/accounts/pro.example.org', cacheDir: '/h/.cache/twake-desktop/accounts/pro.example.org',
      partition: 'persist:twake-apps-pro.example.org', appsDir: '/ud/accounts/pro.example.org', runDir: '/ud/run/pro.example.org',
      serviceLog: '/ud/logs/twake-sync-pro.example.org.log',
    });
  });
  it('gives a new account a free colour, and the historical slot when nobody holds it', () => {
    const a = newAccount({ url: 'https://perso.example.org/', deviceName: 'pc' }, [], '/h', 'linux');
    expect(a).toMatchObject({ id: 'perso.example.org', url: 'https://perso.example.org', label: 'Perso', mountPoint: '/h/Twake Drive', legacy: true, color: ACCOUNT_COLORS[0] });
    const b = newAccount({ url: 'https://pro.example.org', deviceName: 'pc' }, [a], '/h', 'linux');
    expect(b).toMatchObject({ label: 'Pro', mountPoint: '/h/Twake Drive - Pro', legacy: false, color: ACCOUNT_COLORS[1] });
    // The account of the historical slot removed: the next one added takes it.
    expect(newAccount({ url: 'https://c.example.org', deviceName: 'pc' }, [b], '/h', 'linux').legacy).toBe(true);
  });
  it('finds the account of a file and of an address', () => {
    const list = [{ id: 'a', mountPoint: '/h/Twake Drive', url: 'https://ben.twake.app' }, { id: 'b', mountPoint: '/h/Twake Drive - Pro', url: 'https://pro.twake.app' }];
    expect(accountOfPath('/h/Twake Drive - Pro/x.docx', list)?.id).toBe('b');
    expect(accountOfPath('/h/Twake Drive/x.docx', list)?.id).toBe('a');
    expect(accountOfPath('/h/Documents/x.docx', list)).toBeNull();
    expect(accountOfUrl('https://pro-drive.twake.app/#/folder', list)?.id).toBe('b');
    expect(accountOfUrl('https://example.org/', list)).toBeNull();
  });
});

describe('config migration', () => {
  it('turns the account of an older config.json into the first account, in the historical slot', () => {
    const m = migrateConfig({ account: { url: 'https://ben.twake.app', deviceName: 'pc', clientId: 'c1' }, mountPoint: '/h/Drive', offlineMode: 'keep_all', autoLoginOffered: true });
    expect(m.accounts).toEqual([expect.objectContaining({ id: 'ben.twake.app', clientId: 'c1', mountPoint: '/h/Drive', offlineMode: 'keep_all', legacy: true, autoLoginOffered: true })]);
    expect(migrateConfig(m as never)).toBe(m);
    expect(migrateConfig({}).accounts).toEqual([]);
  });
  it('ConfigStore migrates once, keeps the default folder of a config without one, and orders the accounts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-cfg-'));
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ account: { url: 'https://ben.twake.app', deviceName: 'pc' }, uploadLimit: '1M' }));
      const c = new ConfigStore(dir);
      expect(c.accounts()[0]).toMatchObject({ id: 'ben.twake.app', mountPoint: path.join(os.homedir(), 'Twake Drive'), legacy: true });
      expect(c.get().account).toBeNull();
      expect(c.get().uploadLimit).toBe('1M');
      const written = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      expect(written.accounts).toHaveLength(1);
      c.putAccount(newAccount({ url: 'https://pro.twake.app', deviceName: 'pc' }, c.accounts(), '/h', 'linux'));
      c.moveAccount('pro.twake.app', 0);
      expect(new ConfigStore(dir).accounts().map(a => a.id)).toEqual(['pro.twake.app', 'ben.twake.app']);
      expect(c.patchAccount('pro.twake.app', { label: 'Travail', id: 'x' } as never)?.id).toBe('pro.twake.app');
      c.removeAccount('pro.twake.app');
      expect(new ConfigStore(dir).accounts().map(a => a.label)).toEqual(['Ben']);
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
});

describe('tray menu of several accounts', () => {
  const ok = buildScenario('up_to_date', NOW);
  const conflict = buildScenario('conflict', NOW);
  const accounts = [
    { id: 'perso', label: 'Perso', folder: 'Twake Drive', status: ok.status, connected: true, activity: ok.activity.map((a, i) => ({ ...a, id: i + 1 })) },
    { id: 'pro', label: 'Pro', folder: 'Twake Drive - Pro', status: conflict.status, connected: true, activity: conflict.activity.map((a, i) => ({ ...a, id: i + 1 })) },
  ];
  const input = { status: ok.status, connected: true, activity: [], now: NOW, accounts };
  it('shows the state that matters most, then one block per account', () => {
    expect(mostImportant(accounts, NOW)?.account.id).toBe('pro');
    const m = buildLinuxMenu(input);
    expect(m[0].label).toMatch(/\(Pro\)$/);
    expect(m.filter(i => i.account === 'pro').map(i => i.action)).toEqual(['home', 'open-drive', 'conflicts', 'pause']);
    expect(m.find(i => i.account === 'pro' && i.action === 'open-drive')?.label).toBe('Ouvrir le dossier « Twake Drive - Pro »');
    expect(m.filter(i => !i.account && i.action).map(i => i.action)).toEqual(['search', 'main', 'prefs', 'add-account', 'quit']);
    const recent = m.find(i => i.label === 'Activité récente')!.submenu!;
    expect(recent.some(i => / — (Perso|Pro) · /.test(i.label ?? ''))).toBe(true);
  });
  it('« Tous vos comptes sont à jour », a restart entry for a stopped service, the accounts in the tooltip', () => {
    const both = accounts.map(a => ({ ...a, status: ok.status }));
    expect(buildLinuxMenu({ ...input, accounts: both })[0].label).toBe('✓ Tous vos comptes sont à jour');
    const down = [accounts[0], { ...accounts[1], connected: false, status: null }];
    expect(buildLinuxMenu({ ...input, accounts: down }).find(i => i.action === 'restart-service')?.account).toBe('pro');
    expect(tooltip(input)).toMatch(/Perso : .* · Pro : /);
    expect(buildPanelContextMenu(input).some(i => i.action === 'add-account')).toBe(true);
    // One account: the menu of before.
    expect(buildLinuxMenu({ ...input, accounts: [accounts[0]] }).some(i => i.action === 'add-account')).toBe(false);
  });
});
