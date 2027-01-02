// Preload of the Drive window (src/apps/preload.ts): OnlyOffice, in the page, asks for its document to be opened again.
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ contextBridge: { executeInMainWorld: () => {} } }));

it('Drive loads its page again when OnlyOffice has to open its document again, and only then', async () => {
  let heard = (_e: { source: unknown; origin: string; data: unknown }) => {};
  const page = { addEventListener: (_type: string, f: typeof heard) => { heard = f; } };
  const location = { hash: '#/onlyoffice/0123', reload: vi.fn() };
  const editor = {}, origin = 'https://office.example.org', again = '{"frameEditorId":"onlyOfficeEditor","event":"onOutdatedVersion"}';
  let frame: object | null = { contentWindow: editor, src: `${origin}/9.4.0/web-apps/apps/documenteditor/main/index.html?lang=fr` };
  vi.stubGlobal('window', page);
  vi.stubGlobal('location', location);
  vi.stubGlobal('document', { querySelector: (s: string) => (s === 'iframe[name="frameEditor"]' ? frame : null) });
  await import('../../src/apps/preload');

  heard({ source: editor, origin, data: '{"frameEditorId":"onlyOfficeEditor","event":"onDocumentStateChange","data":true}' });
  heard({ source: page, origin: 'https://alice-drive.example.org', data: again });
  heard({ source: {}, origin, data: again }); // another frame
  heard({ source: editor, origin: 'https://elsewhere.example.org', data: again }); // the editor's frame went to another site
  location.hash = '#/folder/0123';
  heard({ source: editor, origin, data: again });
  location.hash = '#/onlyoffice/0123';
  const opened = frame;
  frame = null; // no document open yet
  heard({ source: editor, origin, data: again });
  expect(location.reload).not.toHaveBeenCalled();

  frame = opened;
  heard({ source: editor, origin, data: again });
  expect(location.reload).toHaveBeenCalledTimes(1);
});
