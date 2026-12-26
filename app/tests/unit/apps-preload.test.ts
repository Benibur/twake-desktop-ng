// Preload of the Drive window (src/apps/preload.ts): OnlyOffice, in the page, asks for its document to be opened again.
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ contextBridge: { executeInMainWorld: () => {} } }));

it('Drive loads its page again when OnlyOffice has to open its document again, and only then', async () => {
  let heard = (_e: { source: unknown; data: unknown }) => {};
  const page = { addEventListener: (_type: string, f: typeof heard) => { heard = f; } };
  const location = { hash: '#/onlyoffice/0123', reload: vi.fn() };
  vi.stubGlobal('window', page);
  vi.stubGlobal('location', location);
  await import('../../src/apps/preload');
  const editor = {}, again = '{"frameEditorId":"onlyOfficeEditor","event":"onOutdatedVersion"}';

  heard({ source: editor, data: '{"frameEditorId":"onlyOfficeEditor","event":"onDocumentStateChange","data":true}' });
  heard({ source: page, data: again });
  location.hash = '#/folder/0123';
  heard({ source: editor, data: again });
  expect(location.reload).not.toHaveBeenCalled();

  location.hash = '#/onlyoffice/0123';
  heard({ source: editor, data: again });
  expect(location.reload).toHaveBeenCalledTimes(1);
});
