// Contract between the Electron UI and the sync service (twake-sync) local API.
//
// Wire protocol (same as core/crates/twake-service/src/rpc.rs):
// JSON-RPC 2.0 over a Unix socket (mode 600), one JSON object per line in each direction.
// A connection can chain requests. `subscribe` turns the connection into an event stream: the
// server answers `{subscribed: true}` then pushes `{"method": "event", "params": ServiceEvent}`
// notifications until the client disconnects (so the client uses a second connection for it).
//
// Field names are snake_case, as produced by the Rust service. Everything marked "PROPOSED" is
// not implemented by twake-sync yet: the mock implements it, the UI degrades gracefully when the
// real service answers -32601 (method not found). See app/README.md for the full contract.

/** Global state. `starting` is reported by twake-sync before its first cycle. `warning` (twake-sync, P49): everything
 * is synchronized except a shared drive that cannot be read right now (`warning_kind` = drive_unavailable). */
export type SyncState = 'up_to_date' | 'syncing' | 'offline' | 'paused' | 'error' | 'warning' | 'starting';

export interface SyncStatus {
  state: SyncState;
  pending_ops: number;
  conflicts: number;
  offline: boolean;
  paused: boolean;
  /** All the contents kept on this computer, pinned ones included. */
  cache_bytes: number;
  cache_files: number;
  cache_limit_bytes: number;
  pinned_roots?: number;
  pinned_files?: number;
  /** Unix time (seconds, float) of the status snapshot. */
  at?: number;
  /** Error message when state = error. */
  error?: string;
  /** Space this service synchronises (twake-sync since ADR 034: one service per account). */
  instance?: string;
  // Engine diagnostics reported by twake-sync (not used by the UI, shown in "Avancé").
  since_start_s?: number;
  last_cycle_s?: number;
  pulled?: number;
  pushed?: number;
  fetched?: number;
  planner?: unknown;
  realtime?: unknown;
  // ---- Optional fields (twake-sync since lot 6 integration; error_kind: auth_expired, service) ----
  /** Machine-readable error kind, e.g. "disk_full", "quota_exceeded", "auth_expired", "server_unavailable"
   * (5xx / 429: the changes stay queued and are retried, see `retry_at`). */
  error_kind?: string;
  /** Unix time of the next automatic retry after a server error (error_kind = server_unavailable). */
  retry_at?: number | null;
  /** Changes refused for good by the server (kept on this device; activity `sync_error`, `ops.retry`). */
  failed_ops?: number;
  /** Changes refused by a shared drive (read-only?), kept and retried every 10 min (P35). One alert per drive:
   * `drives.refused` → `DriveRefused[]`, actions `drives.refused.send {sharing_id}` (« Envoyer maintenant ») and
   * `drives.refused.cancel {sharing_id}` (« Annuler »: contents to « Récupérés/<drive> », server version back). */
  refused_ops?: number;
  drives_refused?: DriveRefused[];
  /** Shared drives that cannot be read (owner's server down, refused while listed): the rest goes on (H4); state
   * `warning` with warning_kind = drive_unavailable when everything else is synchronized (P49). */
  drives_unavailable?: { sharing_id: string; name: string; status: number; since: number; error: string }[];
  /** state = warning: what is wrong (drive_unavailable) and the service's message (English). */
  warning_kind?: string;
  warning?: string;
  /** Unix time of the last successful sync cycle. */
  last_sync_at?: number;
  /** Unix time at which the service went offline. */
  offline_since?: number;
  /** Unix time at which a timed pause ends. */
  paused_until?: number;
  /** Items currently transferring and their aggregate progress. */
  transfer?: { items: number; uploads?: number; downloads?: number; done_bytes: number; total_bytes: number; eta_s?: number };
  /** Number of items tracked in the local tree. */
  items?: number;
  /** Bytes kept because they are pinned ("toujours disponible"). */
  pinned_bytes?: number;
  /** Size of everything pinned, downloaded or not. */
  pinned_total_bytes?: number;
  /** Account quota, as known by the service. */
  quota?: { used_bytes: number; total_bytes?: number };
  /** Local local-database size. */
  db_bytes?: number;
  /** macOS: where the system put the Twake Drive folder (null until it does), whether the user allows it in System
   *  Settings, why macOS refused it. */
  folder?: { path: string | null; enabled: boolean; error: string | null } | null;
  /** Process of the service (Windows, macOS). */
  pid?: number;
}

/** Activity log entry (table `activity` of the service). */
export interface ActivityEntry {
  id: number;
  /** Unix time, seconds (float). */
  at: number;
  /**
   * Known kinds (twake-sync): offline_read, offline, online, conflict, conflict_resolved,
   * rename_conflict, name_clash, restore, redownload, forbidden, quota_exceeded, sync_retry ({path, kind, status,
   * retry_in_s}: server error, retried), sync_error ({path, kind, error}: refused for good), move_cancelled
   * ({path, local_destination}: crossed moves, the server tree wins), pin, unpin,
   * pause, resume, pinned_downloaded.
   * Also (twake-sync): uploaded, downloaded, created, renamed, moved, trashed, evicted, resync, moved_to_drive
   * (moved into a shared drive of another instance: {path, drive, owner, instance, history: false}),
   * drive_unavailable / drive_available ({drive, sharing_id, status}), write_refused ({drive, sharing_id, path}: one
   * per drive), drive_writable, refused_cancelled ({drive, changes, recovered}), recovered, moved_out_kept,
   * drive_read_only ({drive, sharing_id, held}: seen in the sharings, pending changes held), share_read_only /
   * share_writable ({name}: a shared folder), drive_changes_dropped ({drive, folders: [path], renames: [{path, from}],
   * recovered, recovered_in}: a removed drive took folders created and renames made on this device, P51),
   * trash_emptied (macOS: the user emptied the Mac's trash, nothing is erased at Twake). PROPOSED
   * (mock): prefetch_suspended.
   */
  kind: string;
  /** Kind-specific data; usually {path} and, for remote changes, {by}. */
  data: { path?: string; name?: string; from?: string; to?: string; by?: string; size?: number; files?: number; [k: string]: unknown };
}

/** Operation waiting in the offline queue (`ops.list`). */
export interface PendingOp {
  id: number;
  /** upload | mkdir | move | trash | restore … */
  kind: string;
  state: string;
  attempts: number;
  last_error?: string | null;
  not_before?: number;
  item_path?: string | null;
  size?: number;
  // PROPOSED: transfer progress of a running upload.
  progress_bytes?: number;
  /** twake-sync (P26): a `failed` op can be undone by `ops.revert` (absent: the service cannot revert, e.g. twake-vfs). */
  revertible?: boolean;
}

export type ConflictChoice = 'keep_both' | 'mine' | 'server';

export interface Conflict {
  id: number;
  /** "content" (twake-sync). PROPOSED: "deleted_remote", "rename". */
  kind: string;
  orig_name: string;
  copy_name: string;
  orig_path?: string | null;
  copy_path?: string | null;
  copy_uploaded?: boolean | null;
  created_at: number;
  state: string;
  resolution?: string | null;
  // ---- Details for the dialog (twake-sync: local = conflict copy, remote = server version; modified_by: not yet) ----
  local?: { modified_at?: number; size?: number };
  remote?: { modified_at?: number; size?: number; modified_by?: string; trashed?: boolean };
  /** The file is in a shared drive of someone else: the version not kept goes to the trash of that owner. */
  shared_drive?: { owner?: string | null } | null;
}

export interface ServiceSettings {
  cache_limit_bytes: number;
  // PROPOSED settings (mock only for now).
  min_free_bytes?: number;
  evict_after_days?: number | null;
  upload_limit_bps?: number | null;
  download_limit_bps?: number | null;
  /** Local full-text index (twake-sync since 2026-12-23): on, and its size limit (default 2 GB). */
  index_enabled?: boolean;
  index_limit_bytes?: number;
  /** Folders (server ids) whose files are not indexed (Preferences › Recherche). */
  index_exclude?: string[];
}

/** `tree.list {path, files?}`: folder children with their offline state, for the pinning tree. */
export interface TreeNode {
  id: string;
  path: string;
  name: string;
  type: 'directory' | 'file';
  size?: number;
  pinned: boolean;
  /** True when some descendant is pinned (partial check box). */
  partially_pinned?: boolean;
  /** none | downloading | up_to_date */
  offline_state?: string;
  progress?: number;
  has_children?: boolean;
}

/** `cache.list`: largest cached files. */
export interface CachedFile {
  id: string;
  path: string;
  size: number;
  last_open_at?: number;
  pinned: boolean;
}

export type ServiceEvent =
  | { type: 'status'; status: SyncStatus }
  | { type: 'activity'; entry: ActivityEntry }
  // PROPOSED: pushed when the conflict list changes (the UI can also refetch on a status change).
  | { type: 'conflicts'; conflicts: Conflict[] };

/** Method name -> [params, result]. */
export interface ServiceMethods {
  status: [Record<string, never> | undefined, SyncStatus];
  activity: [{ limit?: number; after_id?: number } | undefined, ActivityEntry[]];
  'ops.list': [{ all?: boolean } | undefined, PendingOp[]];
  // Changes refused for good by the server (state `failed`, P26): sent again (all, or one), or undone — the item goes
  // back to the server state and the local version, if any, is kept in « Récupérés » (nothing is lost).
  'ops.retry': [{ id?: number } | undefined, { retried: number }];
  'ops.revert': [{ id: number }, { reverted: number; kind?: string; recovered_path: string | null }];
  'conflicts.list': [{ all?: boolean } | undefined, Conflict[]];
  'conflicts.resolve': [{ id: number; choice: ConflictChoice }, { resolved: number }];
  pin: [{ id?: string; path?: string }, { id: string; path: string; pinned: boolean }];
  unpin: [{ id?: string; path?: string }, { id: string; path: string; pinned: boolean }];
  pause: [{ duration_s?: number } | undefined, { paused: boolean }];
  resume: [Record<string, never> | undefined, { paused: boolean }];
  'settings.get': [Record<string, never> | undefined, ServiceSettings];
  'settings.set': [Partial<ServiceSettings>, ServiceSettings & { evicted_files?: number; evicted_bytes?: number }];
  // Added with the lot 6 integration (implemented by twake-sync and the mock)
  'tree.list': [{ path?: string; id?: string; files?: boolean }, TreeNode[]];
  'cache.list': [{ limit?: number } | undefined, CachedFile[]];
  'cache.evict': [{ path?: string; id?: string; all?: boolean }, { evicted_files: number; evicted_bytes: number }];
  'resync': [Record<string, never> | undefined, { started: boolean }];
  // Office editor (ADR 016): server id, revision and state of an item of the Drive folder (twake-sync on Linux,
  // twake-vfs on Windows), without reading extended attributes.
  'item.info': [ItemRef, ItemInfo];
  // twake-sync only (office editor, ADR 016): edit lock of a file open in the local editor. While locked, a server
  // change to the file is held back (not written over the local content); applied at edit.end, when the
  // connection closes, or when the lease (renewed by calling edit.begin again) expires.
  'edit.begin': [ItemRef & { lease_s?: number }, { id: string; rev: string; locked: boolean; since: number; until: number; lease_s: number }];
  'edit.end': [ItemRef, { id: string; released: boolean; held_rev: string | null }];
  // twake-sync only: new server versions of a recently edited document are downloaded into the cache at once
  // (Document Server saves), until the mark expires (duration_s, default 7 days; 0 removes it).
  'cache.keep_fresh': [ItemRef & { duration_s?: number }, { id: string; until: number | null }];
  // Drive window offline (lot 8, twake-sync since 2026-12-16; twake-vfs: to add): the views of Twake Drive that are
  // not a folder. recent: files of the personal drive, most recently modified first; favorites; referenced: items
  // with `referenced_by` (ref_type: of one type, e.g. io.cozy.sharings). Entries: the descriptive fields of item.info,
  // with `favorite` and `referenced_by` (also given by tree.list and item.info).
  'files.query': [{ view: 'recent' | 'favorites' | 'referenced'; limit?: number; offset?: number; ref_type?: string }, FilesQueryEntry[]];
  // Launcher (2026-12-22; twake-sync and twake-vfs, same core index): names of the whole tree, offline included,
  // accent-, case- and normalization-insensitive; best matches first (relevance only: the UI adds its usage
  // history). `dir`: only the children of that folder (browsing, folders first then by name when q is empty).
  'search.names': [{ q: string; limit?: number; dir?: string; type?: 'file' | 'directory' }, SearchNamesResult];
  // Local full-text index (ADR 028, twake-sync since 2026-12-23; twake-vfs: -32601 for now): names of the whole tree
  // and texts of the files on the device, merged (words with French/English stemming, accent- and case-insensitive,
  // "exact phrase", prefix of the last word while typing). Content matches carry a highlighted `snippet`; a file found
  // in the text kept after it left the cache has `available: false` (network needed to open it, P14).
  'search.query': [SearchQueryParams, SearchQueryResult];
  'search.status': [Record<string, never> | undefined, SearchIndexStatus];
  'search.reindex': [{ id?: string; all?: boolean }, { started: boolean }];
  // Writes refused by a shared drive (P35, twake-sync): one entry per drive; « Envoyer maintenant » / « Annuler »
  // (contents kept in « Récupérés/<drive> », items back to the server version).
  'drives.refused': [Record<string, never> | undefined, DriveRefused[]];
  'drives.refused.send': [{ sharing_id: string }, { retried: number }];
  'drives.refused.cancel': [{ sharing_id: string }, { cancelled: number; recovered: number }];
  // Sharings kept by the service (P6 b, twake-sync since 2026-12-22; twake-vfs: -32601): the io.cozy.sharings
  // documents as `GET /sharings/doctype/io.cozy.files?shared_docs=false` lists them (JSON:API objects: members,
  // rules, rights). filter: all (default), by_me, with_me, drives (active shared drives, as GET /sharings/drives).
  'sharings.list': [{ filter?: 'all' | 'by_me' | 'with_me' | 'drives' } | undefined, SharingsList];
  'sharings.get': [{ id: string }, { sharing: SharingDoc }];
  // macOS only (twake-vfs-macos): opens an item as a double click does, or shows it in its folder. This app may not go
  // into the Twake Drive folder itself (service-macos.ts, macShow).
  'fp.show': [ItemRef & { reveal?: boolean }, Record<string, never>];
}

/** A sharing as the platform lists it (JSON:API object of io.cozy.sharings, without credentials). */
export interface SharingDoc {
  type: 'io.cozy.sharings'; id: string; meta?: { rev?: string }; links?: Record<string, string>;
  attributes: { description?: string; owner?: boolean; drive?: boolean; active?: boolean; app_slug?: string;
    members?: { status?: string; name?: string; public_name?: string; email?: string; instance?: string; read_only?: boolean }[];
    rules?: { title?: string; doctype?: string; values?: string[]; add?: string; update?: string; remove?: string }[];
    [k: string]: unknown };
  relationships?: Record<string, unknown>;
}
/** `sharings.list`: `synced_at` = last successful read from the server (null: never); `status`: ok, forbidden (the
 *  server refused the listing: previous copy kept), error, never. */
export interface SharingsList { sharings: SharingDoc[]; synced_at: number | null; status: string }

/** Match of `search.names`. `state`: as in item.info (online | cached | pinned | pending | syncing | conflict). */
export interface SearchHit {
  /** Several accounts (ADR 034): set by the app on merged results, never by the service. */
  account?: string;
  id: string; path: string; local_path?: string | null; name: string; type: 'directory' | 'file'; size?: number;
  mime?: string | null; mtime?: number; dir_id?: string | null; state: string; pinned: boolean; available: boolean;
  /** Relevance, 0 to 1000 (exact name 1000, prefix 900, word start 750, substring 600, all words 400+). */
  score: number; favorite?: boolean;
  /** `search.query` only: what matched, and the highlighted fragment of the text (`hl`: a matched word). */
  match?: 'name' | 'content' | 'both';
  snippet?: SnippetPart[];
  /** Found by the platform's search (`POST /files/search`, launcher online), its content not on this device. */
  remote?: boolean;
}
export interface SearchNamesResult { items: SearchHit[]; total: number; indexed: number; took_ms: number }

export interface SnippetPart { text: string; hl: boolean }
/** `search.query`: `dir` = only under that folder (any depth); `classes`: pdf, text, spreadsheet, slides, mail, image,
 *  video, audio, other; `after` / `before`: modification time (Unix s); `drive`: feed (`personal`, `drive:<id>`). */
export interface SearchQueryParams {
  q: string; limit?: number; type?: 'file' | 'directory'; dir?: string; classes?: string[]; after?: number;
  before?: number; drive?: string; snippet_chars?: number;
}
export interface SearchQueryResult {
  items: SearchHit[]; name_total: number; content_hits: number; took_ms: number;
  /** null when the index is not running. */
  index: { documents: number; queued: number; paused: string | null } | null;
}
/** `search.status`: `paused`: battery | disabled | limit. */
export interface SearchIndexStatus {
  available: boolean; documents?: number; queued?: number; current?: string | null; paused?: string | null;
  size_bytes?: number; limit_bytes?: number; last_round_at?: number | null; last_error?: string | null;
  counts?: { indexed: number; empty: number; too_big: number; failed: number; text_bytes: number };
  failures?: { id: string; error: string }[];
  /** What confines the extraction child (ADR 032): network and files cut, and by what. */
  sandbox?: { network: boolean; filesystem: boolean; mechanisms: string[] };
}

/** Entry of `files.query`. */
export interface FilesQueryEntry {
  id: string; path: string; name: string; type: 'directory' | 'file'; size?: number; dir_id?: string | null; rev?: string;
  md5?: string | null; mime?: string | null; mtime?: number; pinned?: boolean; available?: boolean; favorite?: boolean;
  referenced_by?: { type: string; id: string }[];
}

export interface ItemRef { path?: string; local_path?: string; id?: string }

/** `item.info`: `state` takes the values of the Linux mount's user.twake.state attribute. */
export interface ItemInfo {
  id: string;
  rev: string;
  path: string;
  local_path?: string;
  name: string;
  type: 'directory' | 'file';
  size?: number;
  md5?: string | null;
  /** online | cached | pinned | pending | syncing | conflict */
  state: string;
  /** twake-sync: edit lock held on the file (Unix seconds). */
  edit_lock?: { since: number; until: number } | null;
  /** twake-sync: revision of a server change held back by the edit lock. */
  held_rev?: string | null;
  keep_fresh_until?: number | null;
}

export type MethodName = keyof ServiceMethods;
export type ParamsOf<M extends MethodName> = ServiceMethods[M][0];
export type ResultOf<M extends MethodName> = ServiceMethods[M][1];

/** Methods the renderer may call through the preload bridge (everything above). */
export const METHODS: MethodName[] = [
  'status', 'activity', 'ops.list', 'ops.retry', 'ops.revert', 'conflicts.list', 'conflicts.resolve', 'pin', 'unpin', 'pause',
  'resume', 'settings.get', 'settings.set', 'tree.list', 'cache.list', 'cache.evict', 'resync', 'item.info',
  'search.names', 'search.query', 'search.status', 'search.reindex', 'files.query', 'drives.refused', 'drives.refused.send', 'drives.refused.cancel',
];

/** JSON-RPC error codes used by twake-sync. */
export const RPC_ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  SERVICE: -32000,
  OFFLINE: -32003,
  NOT_FOUND: -32004,
} as const;

/** Default endpoint of the real service (twake-sync mount --data-dir default). Windows: the service (twake-vfs)
 *  listens on a named pipe whose name it writes into `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe` (readable by the
 *  user only: the app never talks to a pipe squatted by someone else); `pipefile:` = read the name there. */
export function defaultSocketPath(home: string, platform: string = process.platform, localAppData = process.env.LOCALAPPDATA): string {
  if (platform === 'win32') return `pipefile:${localAppData || `${home}\\AppData\\Local`}\\TwakeDesktop\\twake-sync.pipe`;
  return `${home}/.local/share/twake-desktop/twake-sync.sock`;
}

/** Writes refused by one shared drive (`drives.refused`, P35): the alert « Envoyer maintenant / Annuler ». */
export interface DriveRefused {
  sharing_id: string;
  name: string;
  read_only: boolean;
  ops: number;
  /** Paths of the items concerned. */
  items: string[];
  /** Unix time of the next automatic retry. */
  next_retry?: number | null;
}
