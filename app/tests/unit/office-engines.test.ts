// Office engine registry and selection (ADR 026), and the OnlyOffice adapter's engine-specific answers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OfficeEngine } from '../../src/office/engine';
import { ENGINES } from '../../src/office/engines';
import { isOnlyOfficeAnswer, OnlyOfficeEngine } from '../../src/office/engines/onlyoffice/engine';
import { allSchemes, DEFAULT_ENGINE, detectEngine, selectEngine } from '../../src/office/registry';
import type { EngineDescriptor } from '../../src/office/registry';

/** A cozy-stack GET /office/:id/open answer (OnlyOffice Document Server). */
const OO_ANSWER = { data: { type: 'io.cozy.office.url', id: 'f1', attributes: { public_name: 'Claire', onlyoffice: {
  url: 'https://oo.example/', token: 'jwt', documentType: 'word', document: { key: 'k1', url: 'https://x/dl' }, editor: { mode: 'edit', callbackUrl: 'https://x/cb' },
} } } };

const fake = (id: string, scheme: string, key: string): EngineDescriptor => ({
  id, label: id, schemes: [{ scheme, privileges: { standard: true } }],
  recognizes: a => !!(a as { data?: { attributes?: Record<string, unknown> } })?.data?.attributes?.[key],
  create: () => { throw new Error('not in tests'); },
});
const REG = [fake('onlyoffice', 'oo', 'onlyoffice'), fake('eurooffice', 'eo', 'eurooffice')];

describe('engine selection (registry.ts)', () => {
  it('defaults to OnlyOffice', () => {
    expect(DEFAULT_ENGINE).toBe('onlyoffice');
    expect(selectEngine(REG, {})).toEqual({ id: 'onlyoffice', reason: 'default' });
  });
  it('follows the engine the platform serves, unless the setting overrides it', () => {
    expect(selectEngine(REG, { detected: 'eurooffice' })).toEqual({ id: 'eurooffice', reason: 'platform' });
    expect(selectEngine(REG, { override: 'onlyoffice', detected: 'eurooffice' })).toEqual({ id: 'onlyoffice', reason: 'override' });
    expect(selectEngine(REG, { override: 'eurooffice' })).toEqual({ id: 'eurooffice', reason: 'override' });
  });
  it('ignores (and reports) unknown engine names', () => {
    expect(selectEngine(REG, { override: 'elixiroffice' })).toEqual({ id: 'onlyoffice', reason: 'default', ignored: 'elixiroffice' });
    expect(selectEngine(REG, { override: 'nope', detected: 'eurooffice' })).toEqual({ id: 'eurooffice', reason: 'platform', ignored: 'nope' });
    expect(selectEngine(REG, { override: '', detected: null })).toEqual({ id: 'onlyoffice', reason: 'default' });
    expect(() => selectEngine([], {})).toThrow();
  });
  it('detects the engine from the platform\'s /office/:id/open answer', () => {
    expect(detectEngine(REG, OO_ANSWER)).toBe('onlyoffice');
    expect(detectEngine(REG, { data: { attributes: { eurooffice: {} } } })).toBe('eurooffice');
    expect(detectEngine(REG, { data: { attributes: {} } })).toBeNull();
    expect(detectEngine(REG, null)).toBeNull();
    const throwing: EngineDescriptor = { ...fake('x', 'x', 'x'), recognizes: () => { throw new Error('malformed'); } };
    expect(detectEngine([throwing, ...REG], OO_ANSWER)).toBe('onlyoffice');
  });
  it('registers every engine scheme once', () => {
    expect(allSchemes([...REG, fake('dup', 'oo', 'dup')]).map(s => s.scheme)).toEqual(['oo', 'eo']);
  });
});

describe('built-in engines (engines/index.ts)', () => {
  it('only OnlyOffice today, on the privileged oo:// scheme', () => {
    expect(ENGINES.map(e => e.id)).toEqual(['onlyoffice']);
    expect(allSchemes(ENGINES)).toEqual([{ scheme: 'oo', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, allowServiceWorkers: false } }]);
    expect(selectEngine(ENGINES, { detected: detectEngine(ENGINES, OO_ANSWER) })).toEqual({ id: 'onlyoffice', reason: 'platform' });
  });
  it('recognises the platform\'s OnlyOffice sessions only', () => {
    expect(isOnlyOfficeAnswer(OO_ANSWER)).toBe(true);
    expect(isOnlyOfficeAnswer({ data: { attributes: { onlyoffice: {} } } })).toBe(false);
    expect(isOnlyOfficeAnswer({})).toBe(false);
    expect(isOnlyOfficeAnswer(undefined)).toBe(false);
  });
});

describe('OnlyOffice adapter (engine-specific answers behind OfficeEngine)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tdo-eng-'));
  const converter = { toInternal: async () => ({ bin: new Uint8Array(), media: {} }), fromInternal: async () => new Uint8Array(), info: () => ({ version: '9.3.2+4', formats: ['DOCY;v5'] }), stats: { conversions: 3 } };
  const e: OfficeEngine = new OnlyOfficeEngine({ cacheRoot: path.join(root, 'editors', 'onlyoffice'), webDir: root, fetcher: async () => { throw new Error('offline'); }, converter, converterDir: '/x2t', isOnline: () => false, log: () => {} });
  const build = { engine: 'onlyoffice', version: '10.0.0-169', hash: '89fc3643', id: '10.0.0-169-89fc3643', serverUrl: 'https://oo.example' };

  it('online session config from the platform answer', () => {
    const oc = e.onlineConfig(OO_ANSWER);
    expect(oc).toMatchObject({ serverUrl: 'https://oo.example', apiUrl: 'https://oo.example/web-apps/apps/api/documents/api.js', key: 'k1', publicName: 'Claire' });
    expect(oc.config).toMatchObject({ documentType: 'word', token: 'jwt', editorConfig: { mode: 'edit', user: { name: 'Claire' } } });
    expect(() => e.onlineConfig({ data: { attributes: {} } })).toThrow(/OnlyOffice/);
  });
  it('host pages, local document page and its info', () => {
    expect(e.scheme).toBe('oo');
    expect(e.hostPageUrl()).toBe('oo://app/local/editor.html');
    expect(e.editorScript).toBe('/local/onlyoffice/editor-onlyoffice.js');
    const url = e.addDocument({ key: 'Lk', ext: 'xlsx', title: 't.xlsx', bin: new Uint8Array(), media: {} }, build);
    expect(url).toBe('oo://b-10-0-0-169-89fc3643/local/editor.html');
    expect(e.localPageInfo({ key: 'Lk', ext: 'xlsx' }, url, build)).toEqual({ documentType: 'cell', docUrl: 'oo://b-10-0-0-169-89fc3643/doc/Lk/Editor.bin', buildVersion: '10.0.0' });
    expect(e.documentMedia('Lk')).toEqual({});
    e.dropDocument('Lk');
  });
  it('editor frame scripts, internal format, converter rule and diagnostics', () => {
    expect(e.editorFrameName).toBe('frameEditor');
    expect(e.extractExpression).toContain('asc_nativeGetFile()');
    expect(e.watchInstallScript).toContain('asc_onCoAuthoringDisconnect');
    expect(e.watchPollScript).toContain('__tdoWatch');
    expect(e.changeCountExpression).toContain('__tdoServer');
    expect(e.internalFormat('DOCY;v5;12;AAAA')).toBe('DOCY;v5');
    expect(e.compat('10.0.0-169', 'DOCY;v5').ok).toBe(true);
    expect(e.compat('10.0.0-169', null).ok).toBe(false);
    expect(e.diagnostics()).toEqual({ converter: { version: '9.3.2+4', formats: ['DOCY;v5'], conversions: 3, dir: '/x2t' }, fonts: null });
    expect(e.builds()).toEqual([]);
    expect(e.cachedBuild()).toBeNull();
  });
});
