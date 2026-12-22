// IPC channels between the editor host page (web/editor.js via preload.ts) and the main process (session.ts).
export const OFFICE_IPC = {
  info: 'office:info',       // invoke → HostInfo
  event: 'office:event',     // send (name, data): editor events (documentReady, info, documentStateChange, changed…)
  save: 'office:save',       // invoke (reason, bin): local save of the document read from the editor's memory
  action: 'office:action',   // invoke (id): banner buttons
  log: 'office:log',         // send (event, data)
  ui: 'office:ui',           // main → host: chrome state (mode pill, banner…)
} as const;

export interface Banner { cls: 'warn' | 'info' | 'ok' | 'brand' | 'err'; title: string; text?: string; small?: string; actions?: { id: string; label: string; primary?: boolean }[] }
export interface ChromeState {
  pill: { cls: 'collab' | 'recon' | 'local' | 'sync' | 'diverged' | 'loading'; text: string };
  saved: string;
  avatars: string[];
  banner: Banner | null;
  modeHelp: string;
  /** Name of the document being edited (changes when the window goes on with a conflict copy). */
  title?: string;
}

export interface HostInfo {
  mode: 'online' | 'local';
  error?: boolean;          // no editor: chrome + error banner only
  title: string;
  ext: string;
  documentType?: string;
  // local
  key?: string;
  docUrl?: string;
  media?: string[];
  userName?: string;
  buildVersion?: string;
  // online
  apiUrl?: string;
  config?: Record<string, unknown>;
  ui: ChromeState;
  credit: { label: string; notice: string };
  /** Same-origin path of the engine's part of the host page (OfficeEngine.editorScript). */
  editorScript?: string;
}
