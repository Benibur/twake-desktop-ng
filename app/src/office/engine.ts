// "Office engine" interface (docs/architecture/onlyoffice.md § 10, decision 2; ADR 026): everything that depends on
// the editor product (OnlyOffice today; Euro-Office / ElixirOffice later) lives behind this interface, implemented
// by one adapter per engine under engines/<id>/ and chosen through the registry (registry.ts, engines/index.ts).
// The session logic (online / local / switch / return), the document stores, the single-uploader rules (ADR 016),
// the edit lock, the journal, conflict handling and the window never touch engine specifics directly.
//
// An engine is made of five parts (an adapter may build them from separate classes and expose them flat):
//   - EditorAssetsProvider  editors served by the platform's office server, detected (build) and cached for offline;
//   - LocalEditorServer     the local editor: privileged scheme, documents in memory, fake document server;
//   - OnlineEditorAdapter   the platform's online editor: session config, observation, in-memory extraction (switch);
//   - Converter             OOXML <-> the editor's internal format, out of the main process;
//   - HostPage              the engine's part of the editor window page (web/editor.js loads `editorScript`).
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
  dispose?(): void;
}

/** Can the engine's converter serve an editor build ("exact": same version line; "format": same internal formats)? */
export type Compat = { ok: true; level: 'exact' | 'format' } | { ok: false; reason: string };

/** A document opened in the local editor (served by the engine's local protocol). */
export interface LocalDocument {
  key: string;
  ext: OfficeExt;
  title: string;
  bin: Uint8Array;                         // internal format
  media: Record<string, Uint8Array>;       // images referenced by `bin` (media/<name>)
}

export interface PrefetchResult { files: number; bytes: number; missing: string[]; fonts: number; ms: number }

/** State of a cached editor build (asset cache metadata). */
export interface CachedBuild { build: EditorBuild; complete: boolean; files: number; bytes: number; fonts: number; missing: string[]; at: string; lastUsed?: string }

/** Editors taken from the connected platform's office server, cached per build (§ 9 ter). */
export interface EditorAssetsProvider {
  /** Detects the editor build of an office server (online), e.g. from its loader script. */
  detectBuild(serverUrl: string): Promise<EditorBuild>;
  /** Prepares (downloads and caches) the assets of a build for offline use. */
  prefetch(build: EditorBuild, onProgress?: (p: { done: number; total: number; bytes: number }) => void): Promise<PrefetchResult>;
  /** Most recent build fully cached (for opening offline), preferring `serverUrl`'s. */
  cachedBuild(serverUrl?: string): EditorBuild | null;
  /** All cached builds (complete or not), most recently used first. */
  builds(): CachedBuild[];
  /** Directory of a build's cache. */
  buildDir(build: EditorBuild): string;
  /** Removes the complete builds older than the `keep` most recently used ones. */
  pruneBuilds(keep: number): void;
}

/** What the generic host page needs to start the local editor (HostInfo fields of the local mode). */
export interface LocalPageInfo { documentType?: string; docUrl: string; buildVersion: string }

/** Local editor: privileged scheme + handler, documents kept in memory by key, fake document server. */
export interface LocalEditorServer {
  /** Privileged scheme of the engine (registered before 'ready' from the registry descriptor). */
  readonly scheme: string;
  registerProtocol(protocol: Protocol): void;
  /** Adds a document; returns the URL of the local host page (same origin as the editor frame). */
  addDocument(doc: LocalDocument, build: EditorBuild): string;
  dropDocument(key: string): void;
  /** Media added to a local document by the editor (image insertion), to give back to the converter. */
  documentMedia(key: string): Record<string, Uint8Array>;
  /** Fields of the host page info for a local document (`pageUrl` = addDocument's answer). */
  localPageInfo(doc: { key: string; ext: OfficeExt }, pageUrl: string, build: EditorBuild): LocalPageInfo;
  /** JS expression evaluated in the editor frame: number of change batches the local editor sent (-1 unknown). */
  readonly changeCountExpression: string;
}

/** Participants and connection state of the online editor, as read by `watchPollScript`. */
export interface EditorWatch { users: { name: string; view: boolean }[] | null; disconnected: boolean; events: string[] }

/** Online editor (the platform's document server) seen from the window: config, observation, extraction. */
export interface OnlineEditorAdapter {
  /** Parses the platform's /office/:id/open answer (throws when it does not designate this engine). */
  onlineConfig(openAnswer: unknown): OnlineConfig;
  /** Name of the editor iframe (the frame the scripts below run in, online and local). */
  readonly editorFrameName: string;
  /** JS expression evaluated in the editor frame: the current document (unsent changes included), internal format. */
  readonly extractExpression: string;
  /** Script run once in the online editor frame when ready: installs the observers read by `watchPollScript`. */
  readonly watchInstallScript: string;
  /** Script run periodically in the editor frame: EditorWatch (events drained), or null if not installed. */
  readonly watchPollScript: string;
  /** Internal format signature of an extracted document ("DOCY;v5"…), or null if unrecognised. */
  internalFormat(bin: string | Uint8Array): string | null;
  /** Does an extracted document (internal format) contain a text? (tests and diagnostics) */
  documentContains(bin: string, text: string): boolean;
}

export interface OfficeEngine extends EditorAssetsProvider, LocalEditorServer, OnlineEditorAdapter {
  readonly id: string;
  readonly label: string;                  // shown in the UI credit ("Éditeur basé sur …")
  readonly licenseNotice: string;          // AGPL additional terms: visible notice (French)
  readonly converter: Converter;
  /** Version-matching rule between the converter and an editor build producing `format` (when known). */
  compat(editorVersion: string, format?: string | null): Compat;
  /** URL of the host page without a local document (online editor, error page). */
  hostPageUrl(): string;
  /** Same-origin path of the engine's part of the host page (creates the editor, reads the document). */
  readonly editorScript: string;
  /** Diagnostics for test hooks and logs (converter build, font pack). */
  diagnostics(): { converter: Record<string, unknown>; fonts: Record<string, unknown> | null };
  dispose(): void;
}
