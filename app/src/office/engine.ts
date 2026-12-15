// "Office engine" interface (docs/architecture/onlyoffice.md § 10, decision 2): everything that depends on the
// editor product (OnlyOffice today; Euro-Office / ElixirOffice later) lives behind this interface. The session
// logic (online / local / switch / return), the document stores, the journal and the window never touch
// OnlyOffice specifics directly.
import type { Protocol } from 'electron';

export type OfficeExt = 'docx' | 'xlsx' | 'pptx';
export const OFFICE_EXTS: readonly OfficeExt[] = ['docx', 'xlsx', 'pptx'];
export const isOfficeExt = (ext: string): ext is OfficeExt => (OFFICE_EXTS as readonly string[]).includes(ext);

/** One build of the editors served by a platform's office server (the cache key of the downloaded assets). */
export interface EditorBuild {
  engine: string;          // engine id, e.g. "onlyoffice"
  version: string;         // e.g. "10.0.0-169"
  hash: string;            // build hash baked into the asset URLs, e.g. "89fc3643…"
  id: string;              // directory-safe id, e.g. "10.0.0-169-89fc3643"
  serverUrl: string;       // where it was downloaded from
}

/** Online editing session as given by the platform (GET /office/:id/open). */
export interface OnlineConfig {
  serverUrl: string;
  apiUrl: string;          // editor loader script on the office server
  key: string;             // session key (shared by all the participants)
  config: Record<string, unknown>; // editor configuration, passed as is to the loader
  publicName: string;
}

/** Converter between OOXML and the editor's internal format (runs out of the main process). */
export interface Converter {
  toInternal(file: Uint8Array, ext: OfficeExt): Promise<{ bin: Uint8Array; media: Record<string, Uint8Array> }>;
  fromInternal(bin: Uint8Array, ext: OfficeExt, media: Record<string, Uint8Array>): Promise<Uint8Array>;
  /** Version of the converter build and the internal formats it reads. */
  info(): { version: string; formats: string[] };
}

/** A document opened in the local editor (served by the engine's local protocol). */
export interface LocalDocument {
  key: string;
  ext: OfficeExt;
  title: string;
  bin: Uint8Array;                         // internal format
  media: Record<string, Uint8Array>;       // images referenced by `bin` (media/<name>)
}

export interface OfficeEngine {
  readonly id: string;
  readonly label: string;                  // shown in the UI credit ("Éditeur basé sur …")
  readonly licenseNotice: string;          // AGPL additional terms: visible notice (French)
  /** Detects the editor build of an office server (online). */
  detectBuild(serverUrl: string): Promise<EditorBuild>;
  /** Prepares (downloads and caches) the assets of a build for offline use. */
  prefetch(build: EditorBuild, onProgress?: (p: { done: number; total: number; bytes: number }) => void): Promise<PrefetchResult>;
  /** Most recent build fully cached (for opening offline), preferring `serverUrl`'s. */
  cachedBuild(serverUrl?: string): EditorBuild | null;
  /** Online editor: parse the platform's /office/:id/open answer. */
  onlineConfig(openAnswer: unknown): OnlineConfig;
  /** Local editor: privileged scheme + handler, documents kept in memory by key. */
  readonly scheme: string;
  registerProtocol(protocol: Protocol): void;
  addDocument(doc: LocalDocument, build: EditorBuild): string /* host page URL */;
  dropDocument(key: string): void;
  /** Media added to a local document by the editor (image insertion), to give back to the converter. */
  documentMedia(key: string): Record<string, Uint8Array>;
  /** JS expression evaluated in the editor frame: the current document (unsent changes included), internal format. */
  readonly extractExpression: string;
  /** Name of the editor iframe (the frame `extractExpression` runs in). */
  readonly editorFrameName: string;
  /** Internal format signature of an extracted document ("DOCY;v5"…), or null if unrecognised. */
  internalFormat(bin: string | Uint8Array): string | null;
  readonly converter: Converter;
}

export interface PrefetchResult { files: number; bytes: number; missing: string[]; fonts: number; ms: number }
