//! Local SQLite store (one file per account, WAL mode).
//!
//! `nodes` holds the tree, keyed by **server id** (ADR 003); the integer `ino` is a stable
//! local handle used as FUSE inode number (never reused: AUTOINCREMENT). Every write to a
//! node bumps a monotonically increasing `local_seq`, so "what changed locally since X" is an
//! indexed query. `feeds` keeps the `last_seq` of each changes feed. `cache` indexes the
//! downloaded **server** contents (never local edits: those live in the pending folder).
//!
//! ## Three-state model (architecture § 4.1, ADR 003), stored sparsely
//!
//! - **remote** = the plain columns (`parent_id`, `name`, `size`, `md5`, `rev`, `mtime`,
//!   `trashed`): the last state seen in the changes feed (or returned by our own requests).
//! - **local** = `l_*` columns: local overrides, NULL when the local state equals the remote
//!   one (the common case: a clean tree costs nothing).
//! - **base** = `b_*` columns: the last synchronized state, snapshotted from the remote
//!   columns when the local state first diverges; NULL when the node is clean.
//!
//! The visible state (what the mount shows) is `coalesce(l_x, x)`. Comparing local to base
//! tells what changed on the device, remote to base what changed on the server (see
//! `planner`). Items created locally (temporary id `tmp-…`) have no remote state: their plain
//! columns hold the local state until the server assigns an id.
//!
//! Local writes queue an op in `ops` (offline queue): `upload` (create or update content),
//! `mkdir`, `move` (rename and/or move), `trash` (DELETE /files/:id), `restore` (POST
//! /files/trash/:id). Ops read the node's current visible name/parent when they run, so
//! successive renames collapse into a single PATCH.

use crate::model::{Change, ChangesPage};
use crate::util::parse_rfc3339;
use crate::{PERSONAL_FEED, ROOT_DIR_ID, Result, TRASH_DIR_ID};
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA_VERSION: i64 = 11;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  ino        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,          -- server id (identity)
  parent_id  TEXT,                          -- remote: server dir_id (NULL for the root)
  name       TEXT NOT NULL,                 -- remote
  kind       TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
  size       INTEGER NOT NULL DEFAULT 0,    -- remote
  md5        TEXT,                          -- remote, base64 as on the server
  mime       TEXT,
  executable INTEGER NOT NULL DEFAULT 0,
  rev        TEXT NOT NULL,                 -- remote _rev
  mtime      INTEGER NOT NULL DEFAULT 0,    -- remote updated_at, Unix seconds
  trashed    INTEGER NOT NULL DEFAULT 0,    -- remote
  remote_seq TEXT,                          -- seq of the last change applied
  local_seq  INTEGER NOT NULL,              -- local change counter
  feed       TEXT NOT NULL DEFAULT 'personal',
  -- local overrides (NULL = same as remote)
  l_parent_id TEXT, l_name TEXT, l_size INTEGER, l_md5 TEXT, l_mtime INTEGER, l_trashed INTEGER,
  l_executable INTEGER,                     -- local chmod +x / -x (NULL = same as remote)
  -- base = last synchronized state (NULL = clean node)
  b_rev TEXT, b_parent_id TEXT, b_name TEXT, b_md5 TEXT,
  pinned     INTEGER NOT NULL DEFAULT 0,    -- "always available" (inherited by children)
  -- visible state, indexed (an expression index is not used by SQLite in joins)
  vis_parent TEXT GENERATED ALWAYS AS (coalesce(l_parent_id, parent_id)) VIRTUAL,
  vis_name   TEXT GENERATED ALWAYS AS (coalesce(l_name, name)) VIRTUAL
);
CREATE INDEX IF NOT EXISTS nodes_local_seq ON nodes (local_seq);
CREATE TABLE IF NOT EXISTS feeds (
  feed       TEXT PRIMARY KEY,
  last_seq   TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,                 -- upload | mkdir | move | trash | restore
  ino        INTEGER NOT NULL,              -- local handle: survives tmp id -> server id
  base_rev   TEXT,                          -- If-Match (NULL: creation / current rev)
  path       TEXT NOT NULL,                 -- content to send (pending folder)
  md5        TEXT NOT NULL,
  size       INTEGER NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending', -- pending | conflict | failed
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  remote_id  TEXT,                          -- 'trash' of an item no longer in nodes; 'upload': see Op
  not_before REAL NOT NULL DEFAULT 0,       -- held until (Unix seconds): rm -r collapsing
  sent_at    REAL NOT NULL DEFAULT 0,       -- creation sent at (Unix seconds): may exist on the server
  remote_drive TEXT                         -- 'trash': shared drive (sharing id) of the item remote_id
);
CREATE INDEX IF NOT EXISTS ops_state ON ops (state, id);
CREATE INDEX IF NOT EXISTS ops_ino ON ops (ino, state);
CREATE TABLE IF NOT EXISTS cache (
  id          TEXT PRIMARY KEY,             -- server id
  rev         TEXT NOT NULL,                -- revision downloaded
  md5         TEXT NOT NULL,                -- md5 of the cached content
  size        INTEGER NOT NULL,
  path        TEXT NOT NULL,                -- file in the content cache dir
  last_access INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cache_lru ON cache (last_access);
CREATE TABLE IF NOT EXISTS conflicts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,                -- content | name
  orig_ino    INTEGER NOT NULL,             -- item that keeps the original name (server version)
  copy_ino    INTEGER NOT NULL,             -- conflict copy (local version)
  orig_name   TEXT NOT NULL,
  copy_name   TEXT NOT NULL,
  created_at  REAL NOT NULL,
  state       TEXT NOT NULL DEFAULT 'open', -- open | resolved
  resolution  TEXT,
  modified_by TEXT                          -- author of the server version ('' = unknown)
);
CREATE TABLE IF NOT EXISTS activity (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at    REAL NOT NULL,
  kind  TEXT NOT NULL,
  data  TEXT NOT NULL                       -- JSON object
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Server changes held back while the file is open in the local office editor (edit lock,
-- `edit.begin`): applied once the lock is released, or as soon as the file has a local edit
-- (the planner then makes the conflict copy). One row per item: the latest change wins.
CREATE TABLE IF NOT EXISTS held_changes (
  id       TEXT PRIMARY KEY,                -- server id
  feed     TEXT NOT NULL,
  rev      TEXT NOT NULL,                   -- revision held back ('' for a deletion)
  change   TEXT NOT NULL,                   -- the changes-feed row, JSON
  held_at  REAL NOT NULL
);
-- "Keep fresh" marks set by the office editor on documents edited recently (`cache.keep_fresh`):
-- a new server version (e.g. written by the OnlyOffice Document Server) is downloaded into
-- the cache at once, and the content is not evicted, until `until` (Unix seconds).
CREATE TABLE IF NOT EXISTS keep_fresh (
  id     TEXT PRIMARY KEY,
  until  REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
  sharing_id TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,                 -- folder (synchronized sharing) | drive (shared drive)
  root_id    TEXT NOT NULL,                 -- shared directory (personal feed) / drive root
  name       TEXT NOT NULL,
  read_only  INTEGER NOT NULL DEFAULT 0,
  owner      TEXT,
  instance   TEXT                           -- URL of the instance hosting a drive (owner)
);
-- Attributes of the server documents that the sync does not use but the Drive window offline
-- does (lot 8: favourites, sharings and `referenced_by` views), schema v4. Sparse: one row only
-- for a document that is a favourite or has references. Remote state only (from the feeds).
CREATE TABLE IF NOT EXISTS file_meta (
  id       TEXT PRIMARY KEY,                -- server id
  favorite INTEGER NOT NULL DEFAULT 0,      -- cozyMetadata.favorite
  refs     TEXT                             -- referenced_by, JSON array of {type, id} (NULL: none)
);
CREATE TRIGGER IF NOT EXISTS file_meta_gone AFTER DELETE ON nodes
  BEGIN DELETE FROM file_meta WHERE id = old.id; END;
-- Deletions reported by a shared drive's feed, applied once every feed of the round was read
-- (schema v6): a drive's feed reports as deleted whatever left the drive, also an item moved
-- to another drive of the same owner (same id), which that drive's feed brings back. Applied
-- after the creations and updates of all feeds, they only drop rows still attributed to the
-- feed that reported them; kept while a drive of the same owner cannot be read (H2, H4).
CREATE TABLE IF NOT EXISTS deferred_deletes (
  id    TEXT NOT NULL,                      -- server id
  feed  TEXT NOT NULL,                      -- drive:<sharing id>
  seq   TEXT NOT NULL,
  PRIMARY KEY (id, feed)
);
-- Server documents of other doctypes kept locally (schema v7, `mirror.rs`): whole JSON as the
-- source gave it (JSON:API object of a listing route, CouchDB document of a changes feed).
CREATE TABLE IF NOT EXISTS mirror_docs (
  doctype    TEXT NOT NULL,
  id         TEXT NOT NULL,
  rev        TEXT NOT NULL,
  doc        TEXT NOT NULL,
  updated_at REAL NOT NULL,
  PRIMARY KEY (doctype, id)
);
CREATE TABLE IF NOT EXISTS mirror_state (
  doctype   TEXT PRIMARY KEY,
  seq       TEXT NOT NULL DEFAULT '',       -- position in the changes feed ('' for a listing)
  synced_at REAL,                           -- last successful refresh
  status    TEXT NOT NULL,                  -- ok | forbidden | error
  error     TEXT
);
-- Shared drives shown inside another drive or a folder shared with us (schema v8, P50, `nested.rs`):
-- one representation, there; a local link in « Drives partagés » (never a row of `nodes`, never sent).
CREATE TABLE IF NOT EXISTS drive_links (
  sharing_id TEXT PRIMARY KEY,
  name       TEXT NOT NULL,                 -- local name of the link in « Drives partagés »
  target_id  TEXT NOT NULL,                 -- row shown for the drive's root
  enclosure  TEXT NOT NULL                  -- drive:<sharing id> | folder:<sharing id>
);
-- Former ids of folders whose id changed (schema v9): a folder created locally takes its
-- server id once created (`adopt_remote`), a folder recreated as new takes a temporary id
-- (`recreate_as_new`). A file system call that read the parent's id just before the change
-- (FUSE, Windows provider: another connection) writes with the former id; it is followed here
-- (`live_id`), or the new item would be orphaned: invisible, its upload deferred forever
-- (BUG-EDGE-8, EDGE-TR-02). Kept one hour.
CREATE TABLE IF NOT EXISTS id_aliases (
  old_id TEXT PRIMARY KEY,
  new_id TEXT NOT NULL,
  at     REAL NOT NULL
);
-- The useful columns of the sharings (P6 b): who shares what with whom, with which rights.
CREATE VIEW IF NOT EXISTS sharings AS SELECT
  id AS sharing_id, rev,
  json_extract(doc, '$.attributes.description') AS description,
  coalesce(json_extract(doc, '$.attributes.owner'), 0) AS owner,
  coalesce(json_extract(doc, '$.attributes.drive'), 0) AS drive,
  coalesce(json_extract(doc, '$.attributes.active'), 0) AS active,              -- omitted when false
  json_extract(doc, '$.attributes.rules[0].values[0]') AS root_id,
  json_extract(doc, '$.attributes.app_slug') AS app_slug,
  json_extract(doc, '$.attributes.members') AS members,
  json_extract(doc, '$.attributes.rules') AS rules
  FROM mirror_docs WHERE doctype = 'io.cozy.sharings';
"#;

/// Indexes on the visible state (created after the v3 columns exist).
const VISIBLE_INDEXES: &str = r#"
DROP INDEX IF EXISTS nodes_parent_name;
DROP INDEX IF EXISTS nodes_vis;
CREATE INDEX IF NOT EXISTS nodes_visible ON nodes (vis_parent, vis_name);
CREATE INDEX IF NOT EXISTS nodes_dirty ON nodes (ino) WHERE b_rev IS NOT NULL;
CREATE INDEX IF NOT EXISTS nodes_pinned ON nodes (ino) WHERE pinned = 1;
CREATE INDEX IF NOT EXISTS nodes_tmp ON nodes (id) WHERE id LIKE 'tmp-%';
CREATE INDEX IF NOT EXISTS nodes_remote ON nodes (parent_id, name);
"#;

/// Columns added by schema v3 (migration of older databases), and `l_executable` (v5).
const V3_NODE_COLUMNS: &[(&str, &str)] = &[
    ("l_parent_id", "TEXT"),
    ("l_name", "TEXT"),
    ("l_size", "INTEGER"),
    ("l_md5", "TEXT"),
    ("l_mtime", "INTEGER"),
    ("l_trashed", "INTEGER"),
    ("b_rev", "TEXT"),
    ("b_parent_id", "TEXT"),
    ("b_name", "TEXT"),
    ("b_md5", "TEXT"),
    ("pinned", "INTEGER NOT NULL DEFAULT 0"),
    ("l_executable", "INTEGER"),
    (
        "vis_parent",
        "TEXT GENERATED ALWAYS AS (coalesce(l_parent_id, parent_id)) VIRTUAL",
    ),
    (
        "vis_name",
        "TEXT GENERATED ALWAYS AS (coalesce(l_name, name)) VIRTUAL",
    ),
];

/// Maximum number of rows kept in `activity` (ring buffer).
pub const ACTIVITY_KEEP: i64 = 500;
/// Default cache size limit (10 GB).
pub const DEFAULT_CACHE_LIMIT: u64 = 10 * 1000 * 1000 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    File,
    Directory,
}

/// Remote column set of a node.
#[derive(Debug, Clone, Default)]
pub struct Remote {
    pub parent_id: Option<String>,
    pub name: String,
    pub size: u64,
    pub md5: Option<String>,
    pub trashed: bool,
}

/// Base column set (last synchronized state) of a dirty node.
#[derive(Debug, Clone, Default)]
pub struct Base {
    pub rev: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub md5: Option<String>,
}

/// A node as the mount sees it (visible state), plus its remote and base states.
#[derive(Debug, Clone)]
pub struct Node {
    pub ino: u64,
    pub id: String,
    /// Visible parent (local override or remote).
    pub parent_id: Option<String>,
    pub name: String,
    pub kind: Kind,
    pub size: u64,
    pub md5: Option<String>,
    pub mime: Option<String>,
    pub executable: bool,
    /// Remote revision (If-Match).
    pub rev: String,
    pub mtime: i64,
    pub trashed: bool,
    pub remote_seq: Option<String>,
    pub local_seq: i64,
    pub remote: Remote,
    pub base: Option<Base>,
    /// The visible content is a local edit (not the remote content).
    pub local_content: bool,
    /// The visible name/parent is a local override.
    pub local_moved: bool,
    /// Local override of the trashed flag (Some(true): deleted locally; Some(false): kept
    /// visible while a restore is pending).
    pub local_trashed: Option<bool>,
    pub pinned: bool,
    pub feed: String,
}

impl Node {
    pub fn is_dir(&self) -> bool {
        self.kind == Kind::Directory
    }
    /// Created locally, not yet known by the server.
    pub fn is_tmp(&self) -> bool {
        self.id.starts_with(TMP_ID_PREFIX)
    }
    pub(crate) fn from_row(r: &Row<'_>) -> rusqlite::Result<Self> {
        let kind: String = r.get("kind")?;
        let b_rev: Option<String> = r.get("b_rev")?;
        let base = match b_rev {
            Some(rev) => Some(Base {
                rev,
                parent_id: r.get("b_parent_id")?,
                name: r.get::<_, Option<String>>("b_name")?.unwrap_or_default(),
                md5: r.get("b_md5")?,
            }),
            None => None,
        };
        Ok(Node {
            ino: r.get::<_, i64>("ino")? as u64,
            id: r.get("id")?,
            parent_id: r.get("v_parent_id")?,
            name: r.get("v_name")?,
            kind: if kind == "directory" {
                Kind::Directory
            } else {
                Kind::File
            },
            size: r.get::<_, i64>("v_size")? as u64,
            md5: r.get("v_md5")?,
            mime: r.get("mime")?,
            executable: r.get("executable")?,
            rev: r.get("rev")?,
            mtime: r.get("v_mtime")?,
            trashed: r.get("v_trashed")?,
            remote_seq: r.get("remote_seq")?,
            local_seq: r.get("local_seq")?,
            remote: Remote {
                parent_id: r.get("parent_id")?,
                name: r.get("name")?,
                size: r.get::<_, i64>("size")? as u64,
                md5: r.get("md5")?,
                trashed: r.get("trashed")?,
            },
            base,
            local_content: r.get::<_, Option<String>>("l_md5")?.is_some(),
            local_moved: r.get::<_, Option<String>>("l_parent_id")?.is_some()
                || r.get::<_, Option<String>>("l_name")?.is_some(),
            local_trashed: r.get::<_, Option<bool>>("l_trashed")?,
            pinned: r.get("pinned")?,
            feed: r.get("feed")?,
        })
    }
}

#[derive(Debug, Clone)]
pub struct CacheEntry {
    pub id: String,
    pub rev: String,
    pub md5: String,
    pub size: u64,
    pub path: String,
}

/// A queued local operation (offline queue).
#[derive(Debug, Clone, serde::Serialize)]
pub struct Op {
    pub id: i64,
    pub kind: String,
    pub ino: u64,
    pub base_rev: Option<String>,
    pub path: String,
    pub md5: String,
    pub size: u64,
    pub state: String,
    pub attempts: i64,
    pub last_error: Option<String>,
    /// `trash`: server id to trash when the item is gone from `nodes` (replaced by a
    /// rename-over). `upload`: the server version it replaces is first copied to the Twake trash
    /// under this name (conflict resolved with our version).
    pub remote_id: Option<String>,
    pub not_before: f64,
    /// When a creation was last sent (0: never): the server may hold it although no answer
    /// came back (cut, lost, service killed), checked before sending again (BUG-FUZZ-9).
    pub sent_at: f64,
    /// `trash` of an item gone from `nodes`: the shared drive (of another account) it is in.
    pub remote_drive: Option<String>,
}

/// An open or resolved conflict.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Conflict {
    pub id: i64,
    pub kind: String,
    pub orig_ino: u64,
    pub copy_ino: u64,
    pub orig_name: String,
    pub copy_name: String,
    pub created_at: f64,
    pub state: String,
    pub resolution: Option<String>,
    /// Author of the server version, as far as the server tells (device, app or member
    /// name); None until looked up, "" when unknown.
    pub modified_by: Option<String>,
}

/// A sharing the account is a member of (recipient side), or a shared drive it owns.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Share {
    pub sharing_id: String,
    /// "folder" (synchronized into the personal drive), "drive" (shared drive of another
    /// account, own changes feed) or "owned_drive" (a folder of our personal drive shared as
    /// a drive: same feed, but moves across its boundary go through `/sharings/drives/move`).
    pub kind: String,
    pub root_id: String,
    pub name: String,
    pub read_only: bool,
    pub owner: Option<String>,
    /// URL of the instance hosting the drive (its owner), for `/sharings/drives/move`.
    pub instance: Option<String>,
}

/// One entry of the activity log (JSON events consumed by the UI).
#[derive(Debug, Clone, serde::Serialize)]
pub struct Activity {
    pub id: i64,
    pub at: f64,
    pub kind: String,
    pub data: serde_json::Value,
}

/// Prefix of temporary ids given to items created locally, before the server knows them.
pub const TMP_ID_PREFIX: &str = "tmp-";

/// Counters returned by [`Store::apply_page`].
#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct ApplyStats {
    pub changes: u64,
    pub upserts: u64,
    pub unchanged: u64,
    pub deletes: u64,
    /// Changes held back by an edit lock (see [`Store::set_edit_locked`]).
    pub held: u64,
}

/// Counts of the tree reachable from the root (what the mount shows).
#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct TreeStats {
    pub visible_dirs: u64,
    pub visible_files: u64,
    pub visible_bytes: u64,
    pub rows: u64,
    pub trashed_rows: u64,
    pub cached_files: u64,
    pub local_seq: i64,
}

pub struct Store {
    pub(crate) conn: Connection,
    /// Inodes of rows deleted by the changes feed since the last [`Store::take_gone`]
    /// (kernel cache invalidation).
    gone: std::cell::RefCell<Vec<u64>>,
    /// Server ids under an edit lock (office editor): a server change to such a file, while
    /// it has no local edit, is held back in `held_changes` instead of being applied.
    edit_locked: std::cell::RefCell<std::collections::HashSet<String>>,
    /// Subtree aggregates already computed (`subtree_stats`), valid while the database is
    /// unchanged (see `views.rs`).
    pub(crate) stats_memo: std::cell::RefCell<crate::views::StatsMemo>,
}

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub(crate) fn now_f() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Visible-state expressions (the `nodes_vis` index matches these exactly).
pub(crate) const V_PARENT: &str = "vis_parent";
pub(crate) const V_NAME: &str = "vis_name";
pub(crate) const V_TRASHED: &str = "coalesce(l_trashed, trashed)";

/// SQL condition (on the `nodes` row aliased `a`) that holds for the rows never shown in the
/// mount although visible in the store, besides the trash (filtered by id where needed):
/// - the platform's "Partages reçus" folder once empty of visible items: its content is folded
///   at the root (`fold_shared_with_me`; 2.3);
/// - the "<drive>.url" shortcut the platform drops at the root for each shared drive, which is
///   already shown under "Drives partagés" (2.4). Matched by name, as the platform writes it
///   (`cleanFilename` of cozy-stack: `<>:"/\|?*` become `-`).
pub(crate) fn hidden_sql(a: &str) -> String {
    let mut clean = "s.name".to_owned();
    for c in ['<', '>', ':', '"', '/', '\\', '|', '?', '*'] {
        clean = format!("replace({clean}, '{c}', '-')");
    }
    format!(
        "(({a}.id = '{swm}' AND NOT EXISTS (SELECT 1 FROM nodes h WHERE h.vis_parent = {a}.id \
           AND coalesce(h.l_trashed, h.trashed) = 0)) \
         OR ({a}.kind = 'file' AND {a}.mime = '{mime}' AND {a}.vis_parent = '{root}' \
           AND EXISTS (SELECT 1 FROM shares s WHERE s.kind = 'drive' \
             AND {clean} || '.url' = {a}.vis_name)))",
        swm = crate::SHARED_WITH_ME_DIR_ID,
        mime = crate::SHORTCUT_MIME,
        root = ROOT_DIR_ID,
    )
}

pub(crate) const NODE_COLS: &str = "ino, id, coalesce(l_parent_id, parent_id) AS v_parent_id, \
    coalesce(l_name, name) AS v_name, kind, coalesce(l_size, size) AS v_size, \
    coalesce(l_md5, md5) AS v_md5, mime, coalesce(l_executable, executable) AS executable, rev, \
    coalesce(l_mtime, mtime) AS v_mtime, \
    coalesce(l_trashed, trashed) AS v_trashed, remote_seq, local_seq, parent_id, name, size, md5, \
    trashed, b_rev, b_parent_id, b_name, b_md5, l_md5, l_parent_id, l_name, l_trashed, pinned, feed";

const OP_COLS: &str = "id, kind, ino, base_rev, path, md5, size, state, attempts, last_error, \
                       remote_id, not_before, sent_at, remote_drive";

fn op_from_row(r: &Row<'_>) -> rusqlite::Result<Op> {
    Ok(Op {
        id: r.get(0)?,
        kind: r.get(1)?,
        ino: r.get::<_, i64>(2)? as u64,
        base_rev: r.get(3)?,
        path: r.get(4)?,
        md5: r.get(5)?,
        size: r.get::<_, i64>(6)? as u64,
        state: r.get(7)?,
        attempts: r.get(8)?,
        last_error: r.get(9)?,
        remote_id: r.get(10)?,
        not_before: r.get(11)?,
        sent_at: r.get(12)?,
        remote_drive: r.get(13)?,
    })
}

fn conflict_from_row(r: &Row<'_>) -> rusqlite::Result<Conflict> {
    Ok(Conflict {
        id: r.get(0)?,
        kind: r.get(1)?,
        orig_ino: r.get::<_, i64>(2)? as u64,
        copy_ino: r.get::<_, i64>(3)? as u64,
        orig_name: r.get(4)?,
        copy_name: r.get(5)?,
        created_at: r.get(6)?,
        state: r.get(7)?,
        resolution: r.get(8)?,
        modified_by: r.get(9)?,
    })
}

fn column_exists(conn: &Connection, table: &str, col: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT count(*) FROM pragma_table_xinfo(?1) WHERE name = ?2",
        params![table, col],
        |r| r.get::<_, i64>(0).map(|n| n > 0),
    )
}

fn table_exists(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![table],
        |r| r.get::<_, i64>(0).map(|n| n > 0),
    )
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        // Write transactions take the write lock at BEGIN. A deferred one that reads first and
        // writes after another connection committed fails at once with SQLITE_BUSY (the busy
        // timeout does not apply): a FUSE `rm` answered EIO while the engine was writing
        // (BUG-EDGE-7, found by tests/core/edge.py EDGE-OF-02).
        conn.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
        // WAL: the FUSE threads read while the sync thread writes.
        let _mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        // Without FULL, a crash of the computer may undo the last commits. macOS keeps the item
        // numbers it was given (ADR 037) and deletes from its disk the files we do not know: a
        // commit must be on the disk before it is answered (0.05 ms each).
        let sync = if cfg!(target_os = "macos") {
            "FULL"
        } else {
            "NORMAL"
        };
        conn.execute_batch(&format!(
            "PRAGMA synchronous={sync}; PRAGMA foreign_keys=ON;"
        ))?;
        // Migrations of older databases (before SCHEMA, which indexes the new columns).
        if table_exists(&conn, "ops")? {
            // v1 -> v2: ops.remote_id; v2 -> v3: ops.not_before.
            if !column_exists(&conn, "ops", "remote_id")? {
                conn.execute_batch("ALTER TABLE ops ADD COLUMN remote_id TEXT")?;
            }
            if !column_exists(&conn, "ops", "not_before")? {
                conn.execute_batch(
                    "ALTER TABLE ops ADD COLUMN not_before REAL NOT NULL DEFAULT 0",
                )?;
            }
            // v9 -> v10: ops.sent_at (a creation whose answer was lost, BUG-FUZZ-9).
            if !column_exists(&conn, "ops", "sent_at")? {
                conn.execute_batch("ALTER TABLE ops ADD COLUMN sent_at REAL NOT NULL DEFAULT 0")?;
            }
            // v10 -> v11: ops.remote_drive (a file of a shared drive renamed over another).
            if !column_exists(&conn, "ops", "remote_drive")? {
                conn.execute_batch("ALTER TABLE ops ADD COLUMN remote_drive TEXT")?;
            }
        }
        if table_exists(&conn, "conflicts")? && !column_exists(&conn, "conflicts", "modified_by")? {
            conn.execute_batch("ALTER TABLE conflicts ADD COLUMN modified_by TEXT")?;
        }
        if table_exists(&conn, "shares")? && !column_exists(&conn, "shares", "instance")? {
            conn.execute_batch("ALTER TABLE shares ADD COLUMN instance TEXT")?;
        }
        if table_exists(&conn, "nodes")? {
            // v2 -> v3: local and base column sets, pinning.
            for (col, ty) in V3_NODE_COLUMNS {
                if !column_exists(&conn, "nodes", col)? {
                    conn.execute_batch(&format!("ALTER TABLE nodes ADD COLUMN {col} {ty}"))?;
                }
            }
        }
        // v3 -> v4: `file_meta` is filled from the feeds, read again from the start once.
        let refill_meta = table_exists(&conn, "nodes")? && !table_exists(&conn, "file_meta")?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(VISIBLE_INDEXES)?;
        if refill_meta {
            conn.execute("UPDATE feeds SET last_seq = '0'", [])?;
        }
        conn.execute(
            "UPDATE meta SET value = ?1 WHERE key = 'schema_version'",
            params![SCHEMA_VERSION.to_string()],
        )?;
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?1), ('local_seq', '0')",
            params![SCHEMA_VERSION.to_string()],
        )?;
        // The root always exists with inode 1 (FUSE_ROOT_ID), even before the first sync.
        tx.execute(
            "INSERT OR IGNORE INTO nodes (ino, id, parent_id, name, kind, rev, local_seq) \
             VALUES (1, ?1, NULL, '', 'directory', '', 0)",
            params![ROOT_DIR_ID],
        )?;
        // Databases written before 2.3 still have the shares under "Partages reçus".
        fold_shared_with_me(&tx)?;
        tx.commit()?;
        Ok(Self {
            conn,
            gone: Default::default(),
            edit_locked: Default::default(),
            stats_memo: Default::default(),
        })
    }

    pub fn journal_mode(&self) -> Result<String> {
        Ok(self
            .conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))?)
    }

    pub fn schema_version(&self) -> Result<i64> {
        let v: String = self.conn.query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )?;
        Ok(v.parse().unwrap_or(0))
    }

    pub fn last_seq(&self, feed: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT last_seq FROM feeds WHERE feed = ?1",
                params![feed],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn local_seq(&self) -> Result<i64> {
        let v: String =
            self.conn
                .query_row("SELECT value FROM meta WHERE key = 'local_seq'", [], |r| {
                    r.get(0)
                })?;
        Ok(v.parse().unwrap_or(0))
    }

    pub fn meta_get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn meta_set(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Applies one page of the changes feed and moves the feed position, atomically:
    /// after a crash we either replay the whole page or none of it.
    /// Only the remote columns are written: local overrides and the base stay, the planner
    /// compares them afterwards. Returns the stats and the cache files made obsolete.
    pub fn apply_page(
        &mut self,
        feed: &str,
        page: &ChangesPage,
    ) -> Result<(ApplyStats, Vec<String>)> {
        let locked = self.edit_locked.borrow().clone();
        let tx = self.conn.transaction()?;
        let changes: Vec<&Change> = page.results.iter().collect();
        let (stats, obsolete, gone_inos) = apply_changes(&tx, feed, &changes, &locked, true)?;
        if feed == PERSONAL_FEED {
            fold_shared_with_me(&tx)?;
        }
        tx.execute(
            "INSERT INTO feeds (feed, last_seq, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (feed) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at",
            params![feed, page.last_seq, now()],
        )?;
        tx.commit()?;
        self.gone.borrow_mut().extend(gone_inos);
        Ok((stats, obsolete))
    }

    /// Key grouping the shared drives of one owner (moves between them keep the id): the
    /// instance hosting the drive, else the sharing id.
    pub fn owner_key(share: &Share) -> String {
        share
            .instance
            .clone()
            .filter(|i| !i.is_empty())
            .unwrap_or_else(|| share.sharing_id.clone())
    }

    /// Applies the deletions deferred by the shared drives' feeds (`deferred_deletes`), once
    /// every feed of the round was read: rows that another feed brought back meanwhile (moved
    /// to another drive of the same owner, same id) are no longer attributed to the reporting
    /// feed and stay, with their inode, cache and pin (H2). The deletions of a drive whose
    /// owner (`owner_key`) is in `blocked` (one of its drives could not be read) wait: the
    /// item may have moved into the unreadable drive (H4). Deletions of a drive no longer
    /// recorded are dropped (its rows went with it). Returns the stats and the cache files
    /// made obsolete.
    pub fn apply_deferred_deletes(
        &mut self,
        blocked: &std::collections::HashSet<String>,
    ) -> Result<(ApplyStats, Vec<String>)> {
        let rows: Vec<(String, String, String)> = {
            let mut st = self
                .conn
                // Roots of nested drives first: handed over before their sub-folders' own
                // deletions could drop the rows (P50).
                .prepare_cached(
                    "SELECT id, feed, seq FROM deferred_deletes ORDER BY \
                     (id IN (SELECT root_id FROM shares WHERE kind = 'drive')) DESC, rowid",
                )?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut total = ApplyStats::default();
        let mut obsolete = Vec::new();
        if rows.is_empty() {
            return Ok((total, obsolete));
        }
        let shares: std::collections::HashMap<String, String> = self
            .shares()?
            .into_iter()
            .filter(|s| s.kind == "drive")
            .map(|s| (crate::drive_feed(&s.sharing_id), Self::owner_key(&s)))
            .collect();
        let tx = self.conn.transaction()?;
        let mut gone = Vec::new();
        let mut kept = 0u64;
        for (id, feed, seq) in rows {
            let owner = shares.get(&feed);
            if owner.is_some_and(|o| blocked.contains(o)) {
                kept += 1;
                continue;
            }
            tx.execute(
                "DELETE FROM deferred_deletes WHERE id = ?1 AND feed = ?2",
                params![id, feed],
            )?;
            if owner.is_none() {
                continue;
            }
            let change = Change {
                id,
                seq,
                deleted: true,
                doc: None,
                changes: Vec::new(),
            };
            let (st, ob, g) = apply_changes(&tx, &feed, &[&change], &Default::default(), false)?;
            total.changes += st.changes;
            total.deletes += st.deletes;
            obsolete.extend(ob);
            gone.extend(g);
        }
        tx.commit()?;
        if kept > 0 {
            tracing::info!(
                kept,
                "deletions of shared drives held: a drive of the same owner is unreadable"
            );
        }
        self.gone.borrow_mut().extend(gone);
        Ok((total, obsolete))
    }

    /// Deletions still deferred (diagnostics, tests).
    pub fn deferred_deletes(&self) -> Result<u64> {
        Ok(self
            .conn
            .query_row("SELECT count(*) FROM deferred_deletes", [], |r| {
                r.get::<_, i64>(0)
            })? as u64)
    }

    /// Server ids under an edit lock (set by the engine before each pull). A server change to
    /// one of these files is held back while the file has no local edit: the local content
    /// the editor opened is not replaced under it. Changes to files with a local edit are
    /// applied as usual (the planner makes a conflict copy of the local version).
    pub fn set_edit_locked(&self, ids: std::collections::HashSet<String>) {
        *self.edit_locked.borrow_mut() = ids;
    }

    /// Applies the held changes whose file is no longer locked, or now has a local edit (so
    /// that the planner sees the server change and keeps the local version in a conflict
    /// copy). Returns the stats and the cache files made obsolete.
    pub fn release_held(&mut self) -> Result<(ApplyStats, Vec<String>)> {
        let locked = self.edit_locked.borrow().clone();
        let rows: Vec<(String, String, String)> = {
            let mut st = self
                .conn
                .prepare_cached("SELECT id, feed, change FROM held_changes ORDER BY held_at")?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut total = ApplyStats::default();
        let mut obsolete = Vec::new();
        if rows.is_empty() {
            return Ok((total, obsolete));
        }
        let tx = self.conn.transaction()?;
        let mut gone = Vec::new();
        for (id, feed, json) in rows {
            if locked.contains(&id) && node_is_clean(&tx, &id)? {
                continue;
            }
            tx.execute("DELETE FROM held_changes WHERE id = ?1", params![id])?;
            let Ok(change) = serde_json::from_str::<Change>(&json) else {
                tracing::warn!(id, "unreadable held change dropped");
                continue;
            };
            tracing::info!(id, "held server change applied (edit lock released)");
            let (st, ob, g) = apply_changes(&tx, &feed, &[&change], &Default::default(), true)?;
            total.changes += st.changes;
            total.upserts += st.upserts;
            total.unchanged += st.unchanged;
            total.deletes += st.deletes;
            obsolete.extend(ob);
            gone.extend(g);
        }
        fold_shared_with_me(&tx)?;
        tx.commit()?;
        self.gone.borrow_mut().extend(gone);
        Ok((total, obsolete))
    }

    /// Revision of the server change held back for `id`, if any (`item.info`).
    pub fn held_rev(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT rev FROM held_changes WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Marks `id` "keep fresh" until `until` (Unix seconds); `None` removes the mark.
    pub fn set_keep_fresh(&self, id: &str, until: Option<f64>) -> Result<()> {
        match until {
            Some(u) => self.conn.execute(
                "INSERT INTO keep_fresh (id, until) VALUES (?1, ?2) \
                 ON CONFLICT (id) DO UPDATE SET until = excluded.until",
                params![id, u],
            )?,
            None => self
                .conn
                .execute("DELETE FROM keep_fresh WHERE id = ?1", params![id])?,
        };
        Ok(())
    }

    /// Removes every "keep fresh" mark (`all`, for `cache.evict {all}`), or the expired ones.
    pub fn clear_keep_fresh(&self, all: bool) -> Result<usize> {
        Ok(if all {
            self.conn.execute("DELETE FROM keep_fresh", [])?
        } else {
            self.conn
                .execute("DELETE FROM keep_fresh WHERE until <= ?1", params![now_f()])?
        })
    }

    /// End of the "keep fresh" mark of `id` (Unix seconds), if still valid.
    pub fn keep_fresh_until(&self, id: &str) -> Result<Option<f64>> {
        Ok(self
            .conn
            .query_row(
                "SELECT until FROM keep_fresh WHERE id = ?1 AND until > ?2",
                params![id, now_f()],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Files marked "keep fresh" whose current server content is not in the cache: to
    /// download at once (like pinned files). Files with a local edit are skipped.
    pub fn fresh_to_fetch(&self, limit: usize) -> Result<Vec<Node>> {
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes WHERE id IN (SELECT id FROM keep_fresh WHERE until > ?2) \
               AND kind = 'file' AND l_md5 IS NULL AND {V_TRASHED} = 0 AND id NOT LIKE 'tmp-%' \
               AND size > 0 \
               AND NOT EXISTS (SELECT 1 FROM cache c WHERE c.id = nodes.id AND c.md5 = nodes.md5) \
             LIMIT ?1"
        );
        let mut st = self.conn.prepare_cached(&sql)?;
        let rows = st.query_map(params![limit as i64, now_f()], Node::from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn extend_gone(&self, inos: &[u64]) {
        self.gone.borrow_mut().extend_from_slice(inos);
    }

    /// Inodes of the rows deleted by the changes feed since the last call.
    pub fn take_gone(&self) -> Vec<u64> {
        std::mem::take(&mut *self.gone.borrow_mut())
    }

    pub fn node_by_ino(&self, ino: u64) -> Result<Option<Node>> {
        let sql = format!("SELECT {NODE_COLS} FROM nodes WHERE ino = ?1");
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![ino as i64], Node::from_row)
            .optional()?)
    }

    pub fn node_by_id(&self, id: &str) -> Result<Option<Node>> {
        let sql = format!("SELECT {NODE_COLS} FROM nodes WHERE id = ?1");
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![id], Node::from_row)
            .optional()?)
    }

    /// Visible child `name` of directory `parent_id` (trash excluded).
    pub fn child(&self, parent_id: &str, name: &str) -> Result<Option<Node>> {
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes a WHERE {V_PARENT} = ?1 AND {V_NAME} = ?2 \
             AND {V_TRASHED} = 0 AND id != ?3 AND NOT {} ORDER BY ino LIMIT 1",
            hidden_sql("a")
        );
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![parent_id, name, TRASH_DIR_ID], Node::from_row)
            .optional()?)
    }

    /// Child of `parent_id` for a name coming from the OS (FUSE lookup, create, rename):
    /// exact match first, then (names that may be substitutes or non-NFC only) the child
    /// whose Linux name ([`crate::names::local_name`]) is `name`, or which is canonically
    /// equivalent to it (NFC/NFD). See `names` for the policy.
    pub fn lookup_child(&self, parent_id: &str, name: &str) -> Result<Option<Node>> {
        if let Some(n) = self.child(parent_id, name)? {
            return Ok(Some(n));
        }
        // A former id of the folder (read just before it changed): its current id.
        let live = live_id(&self.conn, parent_id)?;
        if live != parent_id {
            return self.lookup_child(&live, name);
        }
        // ASCII names are NFC and are only produced as substitutes with these markers.
        if name.is_ascii() && name != "_" && !name.contains('~') {
            return Ok(None);
        }
        Ok(self.children(parent_id)?.into_iter().find(|c| {
            crate::names::local_name(&c.name) == name || crate::names::same_nfc(&c.name, name)
        }))
    }

    /// Visible siblings in `parent_id` whose name differs from `name` only by case or
    /// Unicode normalization (cross-OS warning: Windows and macOS cannot show both).
    pub fn case_siblings(&self, parent_id: &str, name: &str) -> Result<Vec<String>> {
        let key = crate::names::fold_key(name);
        let candidates: Vec<String> = if name.is_ascii() {
            let mut st = self.conn.prepare_cached(&format!(
                "SELECT {V_NAME} FROM nodes WHERE {V_PARENT} = ?1 AND lower({V_NAME}) = lower(?2) \
                 AND {V_TRASHED} = 0"
            ))?;
            st.query_map(params![parent_id, name], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<_>>()?
        } else {
            self.children(parent_id)?
                .into_iter()
                .map(|c| c.name)
                .collect()
        };
        Ok(candidates
            .into_iter()
            .filter(|c| c != name && crate::names::fold_key(c) == key)
            .collect())
    }

    /// Visible children of directory `parent_id`, sorted by name.
    pub fn children(&self, parent_id: &str) -> Result<Vec<Node>> {
        self.children_where(parent_id, "")
    }

    /// Visible child directories of `parent_id`, sorted by name (a folder of 10 000 files
    /// costs nothing here: the files are not read).
    pub fn child_dirs(&self, parent_id: &str) -> Result<Vec<Node>> {
        self.children_where(parent_id, "AND kind = 'directory'")
    }

    fn children_where(&self, parent_id: &str, extra: &str) -> Result<Vec<Node>> {
        // Sorted on the indexed generated column (same value as v_name): no temporary sort
        // b-tree, the rows come in index order (about 20 % less on a folder of 10 000 items).
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes a WHERE {V_PARENT} = ?1 AND {V_TRASHED} = 0 AND id != ?2 \
             {extra} AND NOT {} ORDER BY a.{V_NAME}",
            hidden_sql("a")
        );
        // A folder just created locally may have taken its server id since its row was read
        // (`readdir` right after the creation reached the server, BUG-EDGE-8).
        let live;
        let parent_id = if parent_id.starts_with(TMP_ID_PREFIX) {
            live = live_id(&self.conn, parent_id)?;
            live.as_str()
        } else {
            parent_id
        };
        let mut st = self.conn.prepare_cached(&sql)?;
        let rows = st.query_map(params![parent_id, TRASH_DIR_ID], Node::from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Nodes written locally after `local_seq` (incremental consumers: UI, planner).
    pub fn changed_since(&self, local_seq: i64) -> Result<Vec<Node>> {
        let sql = format!("SELECT {NODE_COLS} FROM nodes WHERE local_seq > ?1 ORDER BY local_seq");
        let mut st = self.conn.prepare_cached(&sql)?;
        let rows = st.query_map(params![local_seq], Node::from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Path computed from the visible names up to the root (a mere attribute, never a key).
    pub fn path_of(&self, node: &Node) -> Result<String> {
        let mut parts = Vec::new();
        let mut cur = node.clone();
        let mut guard = 0;
        while cur.id != ROOT_DIR_ID {
            parts.push(cur.name.clone());
            let Some(pid) = cur.parent_id.clone() else {
                break;
            };
            match self.node_by_id(&pid)? {
                Some(p) => cur = p,
                None => break,
            }
            guard += 1;
            if guard > 4096 {
                break; // cycle protection
            }
        }
        parts.reverse();
        Ok(format!("/{}", parts.join("/")))
    }

    /// Visible ancestors of `node`, nearest first (root excluded).
    pub fn ancestors(&self, node: &Node) -> Result<Vec<Node>> {
        let mut out = Vec::new();
        let mut pid = node.parent_id.clone();
        while let Some(p) = pid {
            if p == ROOT_DIR_ID || out.len() > 4096 {
                break;
            }
            match self.node_by_id(&p)? {
                Some(n) => {
                    pid = n.parent_id.clone();
                    out.push(n);
                }
                None => break,
            }
        }
        Ok(out)
    }

    /// Node `id` followed by its visible ancestors (bounded: a cycle stops after 4096).
    pub fn ancestors_by_id(&self, id: &str) -> Result<Vec<Node>> {
        match self.node_by_id(id)? {
            Some(n) => {
                let mut v = self.ancestors(&n)?;
                v.insert(0, n);
                Ok(v)
            }
            None => Ok(Vec::new()),
        }
    }

    /// Resolves a "/a/b/c" path from the root, through visible nodes only.
    pub fn resolve(&self, path: &str) -> Result<Option<Node>> {
        let mut cur = match self.node_by_id(ROOT_DIR_ID)? {
            Some(n) => n,
            None => return Ok(None),
        };
        for part in path.split('/').filter(|p| !p.is_empty()) {
            match self.child(&cur.id, part)? {
                Some(n) => cur = n,
                None => return Ok(None),
            }
        }
        Ok(Some(cur))
    }

    pub fn tree_stats(&self) -> Result<TreeStats> {
        let mut s = TreeStats::default();
        let mut st = self.conn.prepare(&format!(
            "WITH RECURSIVE t(id, kind, size) AS ( \
               SELECT id, kind, size FROM nodes WHERE id = ?1 \
               UNION ALL \
               SELECT n.id, n.kind, coalesce(n.l_size, n.size) FROM t CROSS JOIN nodes n \
                 ON n.vis_parent = t.id \
               WHERE {V_TRASHED} = 0 AND n.id != ?2 AND t.kind = 'directory' AND NOT {hidden}) \
             SELECT kind, count(*), coalesce(sum(size), 0) FROM t WHERE id != ?1 GROUP BY kind",
            hidden = hidden_sql("n")
        ))?;
        let rows = st.query_map(params![ROOT_DIR_ID, TRASH_DIR_ID], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows {
            let (kind, count, bytes) = row?;
            if kind == "directory" {
                s.visible_dirs = count as u64;
            } else {
                s.visible_files = count as u64;
                s.visible_bytes = bytes as u64;
            }
        }
        s.rows = self
            .conn
            .query_row("SELECT count(*) FROM nodes", [], |r| r.get::<_, i64>(0))?
            as u64;
        s.trashed_rows =
            self.conn
                .query_row("SELECT count(*) FROM nodes WHERE trashed = 1", [], |r| {
                    r.get::<_, i64>(0)
                })? as u64;
        s.cached_files = self
            .conn
            .query_row("SELECT count(*) FROM cache", [], |r| r.get::<_, i64>(0))?
            as u64;
        s.local_seq = self.local_seq()?;
        Ok(s)
    }

    // ---------------------------------------------------------------- content cache

    pub fn cache_get(&self, id: &str) -> Result<Option<CacheEntry>> {
        Ok(self
            .conn
            .prepare_cached("SELECT id, rev, md5, size, path FROM cache WHERE id = ?1")?
            .query_row(params![id], |r| {
                Ok(CacheEntry {
                    id: r.get(0)?,
                    rev: r.get(1)?,
                    md5: r.get(2)?,
                    size: r.get::<_, i64>(3)? as u64,
                    path: r.get(4)?,
                })
            })
            .optional()?)
    }

    /// Cached **server** content usable for `node`: same md5 as its remote content.
    /// (A rename changes the rev but not the content: no re-download.)
    pub fn cache_valid_for(&self, node: &Node) -> Result<Option<CacheEntry>> {
        Ok(self
            .cache_get(&node.id)?
            .filter(|c| Some(&c.md5) == node.remote.md5.as_ref()))
    }

    /// Records a cached content; returns the path it replaces, if any.
    pub fn cache_put(&self, e: &CacheEntry) -> Result<Option<String>> {
        let old = self
            .cache_get(&e.id)?
            .map(|c| c.path)
            .filter(|p| p != &e.path);
        self.conn.execute(
            "INSERT INTO cache (id, rev, md5, size, path, last_access) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT (id) DO UPDATE SET rev = excluded.rev, md5 = excluded.md5, \
               size = excluded.size, path = excluded.path, last_access = excluded.last_access",
            params![e.id, e.rev, e.md5, e.size as i64, e.path, now()],
        )?;
        Ok(old)
    }

    pub fn cache_touch(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE cache SET last_access = ?2 WHERE id = ?1",
            params![id, now()],
        )?;
        Ok(())
    }

    /// Another number each time another connection has changed the database.
    pub fn data_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .query_row("PRAGMA data_version", [], |r| r.get(0))?)
    }

    /// Total size of the content cache (bytes) and number of entries.
    pub fn cache_usage(&self) -> Result<(u64, u64)> {
        Ok(self.conn.query_row(
            "SELECT coalesce(sum(size), 0), count(*) FROM cache",
            [],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
        )?)
    }

    /// Cache entries in eviction order (least recently used first), excluding the contents
    /// of pinned items (explicitly or through an ancestor).
    pub fn cache_eviction_candidates(&self, limit: usize) -> Result<Vec<CacheEntry>> {
        self.cache_eviction_candidates_before(i64::MAX, limit)
    }

    /// Like [`Store::cache_eviction_candidates`], last opened before `cutoff` (Unix s).
    pub fn cache_eviction_candidates_before(
        &self,
        cutoff: i64,
        limit: usize,
    ) -> Result<Vec<CacheEntry>> {
        let sql = "WITH RECURSIVE p(id) AS ( \
               SELECT id FROM nodes WHERE pinned = 1 \
               UNION SELECT n.id FROM p CROSS JOIN nodes n ON n.vis_parent = p.id) \
             SELECT c.id, c.rev, c.md5, c.size, c.path FROM cache c \
             WHERE c.id NOT IN (SELECT id FROM p) AND c.last_access < ?2 \
               AND c.id NOT IN (SELECT id FROM keep_fresh WHERE until > ?3) \
             ORDER BY c.last_access, c.rowid LIMIT ?1";
        let mut st = self.conn.prepare(sql)?;
        let rows = st.query_map(params![limit as i64, cutoff, now_f()], |r| {
            Ok(CacheEntry {
                id: r.get(0)?,
                rev: r.get(1)?,
                md5: r.get(2)?,
                size: r.get::<_, i64>(3)? as u64,
                path: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn cache_remove(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "DELETE FROM cache WHERE id = ?1 RETURNING path",
                params![id],
                |r| r.get(0),
            )
            .optional()?)
    }

    // ---------------------------------------------------------------- settings, pinning

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Cache size limit in bytes (setting `cache_limit_bytes`, default 10 GB).
    pub fn cache_limit(&self) -> Result<u64> {
        Ok(self
            .setting("cache_limit_bytes")?
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_CACHE_LIMIT))
    }

    /// Sets or clears the "always available" flag of a node.
    pub fn set_pinned(&self, ino: u64, pinned: bool) -> Result<()> {
        let seq = self.bump_local_seq()?;
        self.conn.execute(
            "UPDATE nodes SET pinned = ?2, local_seq = ?3 WHERE ino = ?1",
            params![ino as i64, pinned, seq],
        )?;
        Ok(())
    }

    /// True when the node or one of its visible ancestors is pinned.
    pub fn is_pinned(&self, node: &Node) -> Result<bool> {
        if node.pinned {
            return Ok(true);
        }
        Ok(self.ancestors(node)?.iter().any(|a| a.pinned))
    }

    /// Visible files under pinned roots whose content is not on the device (or outdated):
    /// to download eagerly. Files with a local edit are skipped (their content is local).
    pub fn pinned_to_fetch(&self, limit: usize) -> Result<Vec<Node>> {
        let sql = format!(
            "WITH RECURSIVE p(ino) AS ( \
               SELECT ino FROM nodes WHERE pinned = 1 AND {V_TRASHED} = 0 \
               UNION SELECT n.ino FROM p CROSS JOIN nodes d ON d.ino = p.ino CROSS JOIN nodes n ON n.vis_parent = d.id \
                 WHERE coalesce(n.l_trashed, n.trashed) = 0) \
             SELECT {NODE_COLS} FROM nodes WHERE ino IN (SELECT ino FROM p) \
               AND kind = 'file' AND l_md5 IS NULL AND id NOT LIKE 'tmp-%' AND size > 0 \
               AND NOT EXISTS (SELECT 1 FROM cache c WHERE c.id = nodes.id AND c.md5 = nodes.md5) \
             LIMIT ?1"
        );
        let mut st = self.conn.prepare(&sql)?;
        let rows = st.query_map(params![limit as i64], Node::from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Number of pinned roots, then number and size of the files under them, downloaded or not.
    pub fn pinned_counts(&self) -> Result<(u64, u64, u64)> {
        let sql = format!(
            "WITH RECURSIVE p(id, kind, size) AS ( \
               SELECT id, kind, coalesce(l_size, size) FROM nodes WHERE pinned = 1 \
               UNION SELECT n.id, n.kind, coalesce(n.l_size, n.size) \
                 FROM p CROSS JOIN nodes n ON n.vis_parent = p.id \
                 WHERE {V_TRASHED} = 0) \
             SELECT (SELECT count(*) FROM nodes WHERE pinned = 1), \
                    count(*), coalesce(sum(size), 0) FROM p WHERE kind = 'file'"
        );
        Ok(self.conn.query_row(&sql, [], |r| {
            Ok((
                r.get::<_, i64>(0)? as u64,
                r.get::<_, i64>(1)? as u64,
                r.get::<_, i64>(2)? as u64,
            ))
        })?)
    }

    // ---------------------------------------------------------------- activity log

    /// Appends a JSON event to the activity log (ring buffer of [`ACTIVITY_KEEP`] rows).
    pub fn log_activity(&self, kind: &str, data: serde_json::Value) -> Result<i64> {
        let id = self.conn.query_row(
            "INSERT INTO activity (at, kind, data) VALUES (?1, ?2, ?3) RETURNING id",
            params![now_f(), kind, data.to_string()],
            |r| r.get::<_, i64>(0),
        )?;
        if id % 50 == 0 {
            self.conn.execute(
                "DELETE FROM activity WHERE id <= ?1",
                params![id - ACTIVITY_KEEP],
            )?;
        }
        Ok(id)
    }

    /// Activity entries after `after_id` (oldest first), at most `limit`.
    pub fn activity_since(&self, after_id: i64, limit: usize) -> Result<Vec<Activity>> {
        let mut st = self.conn.prepare_cached(
            "SELECT id, at, kind, data FROM activity WHERE id > ?1 ORDER BY id LIMIT ?2",
        )?;
        let rows = st.query_map(params![after_id, limit as i64], |r| {
            let data: String = r.get(3)?;
            Ok(Activity {
                id: r.get(0)?,
                at: r.get(1)?,
                kind: r.get(2)?,
                data: serde_json::from_str(&data).unwrap_or_default(),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The `limit` most recent activity entries (newest first).
    pub fn activity_recent(&self, limit: usize) -> Result<Vec<Activity>> {
        let mut st = self
            .conn
            .prepare_cached("SELECT id, at, kind, data FROM activity ORDER BY id DESC LIMIT ?1")?;
        let rows = st.query_map(params![limit as i64], |r| {
            let data: String = r.get(3)?;
            Ok(Activity {
                id: r.get(0)?,
                at: r.get(1)?,
                kind: r.get(2)?,
                data: serde_json::from_str(&data).unwrap_or_default(),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn last_activity_id(&self) -> Result<i64> {
        Ok(self
            .conn
            .query_row("SELECT coalesce(max(id), 0) FROM activity", [], |r| {
                r.get(0)
            })?)
    }

    // ---------------------------------------------------------------- conflicts

    pub fn conflicts(&self, only_open: bool) -> Result<Vec<Conflict>> {
        let sql = format!(
            "SELECT id, kind, orig_ino, copy_ino, orig_name, copy_name, created_at, state, resolution, \
             modified_by FROM conflicts {} ORDER BY id",
            if only_open {
                "WHERE state = 'open'"
            } else {
                ""
            }
        );
        let mut st = self.conn.prepare(&sql)?;
        let rows = st.query_map([], conflict_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn conflict(&self, id: i64) -> Result<Option<Conflict>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, kind, orig_ino, copy_ino, orig_name, copy_name, created_at, state, resolution, \
                 modified_by FROM conflicts WHERE id = ?1",
                params![id],
                conflict_from_row,
            )
            .optional()?)
    }

    /// True when `ino` is the original or the copy of an open conflict.
    pub fn in_open_conflict(&self, ino: u64) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM conflicts WHERE state = 'open' AND (orig_ino = ?1 OR copy_ino = ?1)",
            params![ino as i64],
            |r| r.get::<_, i64>(0).map(|n| n > 0),
        )?)
    }

    pub fn add_conflict(
        &self,
        kind: &str,
        orig_ino: u64,
        copy_ino: u64,
        orig_name: &str,
        copy_name: &str,
    ) -> Result<i64> {
        Ok(self.conn.query_row(
            "INSERT INTO conflicts (kind, orig_ino, copy_ino, orig_name, copy_name, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id",
            params![
                kind,
                orig_ino as i64,
                copy_ino as i64,
                orig_name,
                copy_name,
                now_f()
            ],
            |r| r.get(0),
        )?)
    }

    pub fn set_conflict_author(&self, id: i64, by: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE conflicts SET modified_by = ?2 WHERE id = ?1",
            params![id, by],
        )?;
        Ok(())
    }

    /// The rows of both files count as changed: their state, which the system shows, is another one.
    pub fn close_conflict(&self, id: i64, resolution: &str) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE conflicts SET state = 'resolved', resolution = ?2 WHERE id = ?1",
            params![id, resolution],
        )?;
        let seq = bump_seq(&tx)?;
        tx.execute(
            "UPDATE nodes SET local_seq = ?2 WHERE ino IN \
               (SELECT orig_ino FROM conflicts WHERE id = ?1 UNION SELECT copy_ino FROM conflicts WHERE id = ?1)",
            params![id, seq],
        )?;
        tx.commit()?;
        Ok(())
    }

    // ---------------------------------------------------------------- sharings

    /// Records (or updates) a sharing the account is a member of.
    pub fn upsert_share(&self, s: &Share) -> Result<()> {
        self.conn.execute(
            "INSERT INTO shares (sharing_id, kind, root_id, name, read_only, owner, instance) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (sharing_id) DO UPDATE SET \
             kind = excluded.kind, root_id = excluded.root_id, name = excluded.name, \
             read_only = excluded.read_only, owner = excluded.owner, instance = excluded.instance",
            params![
                s.sharing_id,
                s.kind,
                s.root_id,
                s.name,
                s.read_only,
                s.owner,
                s.instance
            ],
        )?;
        Ok(())
    }

    pub fn shares(&self) -> Result<Vec<Share>> {
        let mut st = self.conn.prepare(
            "SELECT sharing_id, kind, root_id, name, read_only, owner, instance FROM shares ORDER BY name",
        )?;
        let rows = st.query_map([], |r| {
            Ok(Share {
                sharing_id: r.get(0)?,
                kind: r.get(1)?,
                root_id: r.get(2)?,
                name: r.get(3)?,
                read_only: r.get(4)?,
                owner: r.get(5)?,
                instance: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The shared drive of another account that holds `node`: what is deleted there goes to the
    /// trash of its owner, not to ours.
    pub fn shared_drive_of(&self, node: &Node) -> Result<Option<Share>> {
        let Some(sid) = crate::drive_of(&node.feed) else {
            return Ok(None);
        };
        Ok(self.shares()?.into_iter().find(|s| s.sharing_id == sid))
    }

    /// The local "Drives partagés" folder (only once the account is member of a drive).
    pub fn ensure_shared_drives_dir(&self) -> Result<()> {
        let seq = self.bump_local_seq()?;
        self.conn.execute(
            "INSERT OR IGNORE INTO nodes (id, parent_id, name, kind, rev, local_seq, feed) \
             VALUES (?1, ?2, ?3, 'directory', 'local', ?4, 'local')",
            params![
                crate::SHARED_DRIVES_DIR_ID,
                ROOT_DIR_ID,
                crate::SHARED_DRIVES_DIR_NAME,
                seq
            ],
        )?;
        Ok(())
    }

    /// Root folder of a shared drive, under "Drives partagés" (the drive's changes feed only
    /// reports its content, not the root itself).
    /// A drive shown inside another drive or a shared folder (P50) keeps its place there.
    pub fn ensure_drive_root(&self, sharing_id: &str, root_id: &str, name: &str) -> Result<()> {
        self.ensure_shared_drives_dir()?;
        if self.drive_enclosure(sharing_id)?.is_some() {
            return Ok(());
        }
        let seq = self.bump_local_seq()?;
        self.conn.execute(
            "INSERT INTO nodes (id, parent_id, name, kind, rev, local_seq, feed) \
             VALUES (?1, ?2, ?3, 'directory', 'drive-root', ?4, ?5) \
             ON CONFLICT (id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name, \
               trashed = 0, feed = excluded.feed",
            params![
                root_id,
                crate::SHARED_DRIVES_DIR_ID,
                name,
                seq,
                crate::drive_feed(sharing_id)
            ],
        )?;
        Ok(())
    }

    /// Local name of the root of a shared drive under « Drives partagés »: the drive's name,
    /// unless another drive already shows under that name (or one differing only by case or
    /// Unicode normalization, which Windows and macOS cannot tell apart): then « Nom (2) »,
    /// « Nom (3) »… The first one recorded keeps the plain name, and a drive keeps its local
    /// name from one discovery to the next (M1).
    pub fn drive_local_name(&self, root_id: &str, desired: &str) -> Result<String> {
        crate::nested::drive_local_name_in(&self.conn, root_id, desired)
    }

    /// True when the account may not change `node` or its content: inside a folder shared
    /// read-only with us, in a shared drive where we are a read-only member, or the local
    /// "Drives partagés" folder itself.
    pub fn is_read_only(&self, node: &Node) -> Result<bool> {
        if node.id == crate::SHARED_DRIVES_DIR_ID {
            return Ok(true);
        }
        if let Some(sid) = crate::drive_of(&node.feed) {
            let ro: Option<bool> = self
                .conn
                .query_row(
                    "SELECT read_only FROM shares WHERE sharing_id = ?1",
                    params![sid],
                    |r| r.get(0),
                )
                .optional()?;
            if !ro.unwrap_or(false) {
                return Ok(false);
            }
            // P50: inside a writable drive nested in this one, the server grants the rights of
            // every drive on the path (effective access).
            let writable: Vec<String> = {
                let mut st = self.conn.prepare_cached(
                    "SELECT l.target_id FROM drive_links l JOIN shares s ON s.sharing_id = l.sharing_id \
                     WHERE s.read_only = 0 AND l.enclosure = ?1",
                )?;
                st.query_map(params![node.feed], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?
            };
            if writable.is_empty() {
                return Ok(true);
            }
            if writable.contains(&node.id) {
                return Ok(false);
            }
            let inside = self
                .ancestors(node)?
                .iter()
                .any(|a| writable.contains(&a.id));
            return Ok(!inside);
        }
        let any_ro: bool = self.conn.query_row(
            "SELECT count(*) FROM shares WHERE read_only = 1 AND kind = 'folder'",
            [],
            |r| r.get::<_, i64>(0).map(|n| n > 0),
        )?;
        if !any_ro {
            return Ok(false);
        }
        let mut ids = vec![node.id.clone()];
        ids.extend(self.ancestors(node)?.into_iter().map(|a| a.id));
        let mut st = self.conn.prepare_cached(
            "SELECT count(*) FROM shares WHERE read_only = 1 AND kind = 'folder' AND root_id = ?1",
        )?;
        for id in ids {
            if st.query_row(params![id], |r| r.get::<_, i64>(0))? > 0 {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Feeds to pull: the personal drive, then each shared drive (not the drives shown inside
    /// another drive or a shared folder, whose content comes with it, P50).
    pub fn feeds_to_pull(&self) -> Result<Vec<String>> {
        let mut v = vec![PERSONAL_FEED.to_owned()];
        let sids: Vec<String> = {
            let mut st = self.conn.prepare(
                "SELECT sharing_id FROM shares WHERE kind = 'drive' ORDER BY sharing_id",
            )?;
            st.query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for sid in sids {
            if self.drive_enclosure(&sid)?.is_none() {
                v.push(crate::drive_feed(&sid));
            }
        }
        Ok(v)
    }

    // ---------------------------------------------------------------- local changes

    pub(crate) fn bump_local_seq(&self) -> Result<i64> {
        let seq: String = self.conn.query_row(
            "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'local_seq' RETURNING value",
            [],
            |r| r.get(0),
        )?;
        Ok(seq.parse().unwrap_or(0))
    }

    pub(crate) fn tmp_id() -> String {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!("{TMP_ID_PREFIX}{nanos:x}-{n}")
    }

    /// Creates an empty local file (temporary id) in directory `parent_id`.
    /// `parent_id` may be a former id of the folder (see [`live_id`]).
    pub fn create_local_file(&self, parent_id: &str, name: &str) -> Result<Node> {
        // One write transaction: the parent's id cannot change between its resolution and
        // the insertion (the engine adopts server ids from another connection).
        let tx = self.conn.unchecked_transaction()?;
        let ino = create_local_file(&tx, parent_id, name)?;
        tx.commit()?;
        self.node_by_ino(ino)?
            .ok_or_else(|| crate::Error::Other("insert failed".into()))
    }

    /// Feed (personal drive or shared drive) a new child of `parent_id` belongs to.
    pub fn feed_of(&self, parent_id: &str) -> Result<String> {
        feed_of(&self.conn, parent_id)
    }

    /// Creates a local directory (temporary id) in `parent_id` and queues its creation.
    /// `parent_id` may be a former id of the folder (see [`live_id`]).
    pub fn create_local_dir(&mut self, parent_id: &str, name: &str) -> Result<Node> {
        let tx = self.conn.transaction()?;
        let ino = create_local_dir(&tx, parent_id, name)?;
        tx.commit()?;
        self.node_by_ino(ino)?
            .ok_or_else(|| crate::Error::Other("insert failed".into()))
    }

    /// Local rename and/or move of node `ino`. Items not yet on the server need no op (their
    /// pending creation uses the current name); otherwise one `move` op per item is kept.
    /// `new_parent_id` may be a former id of the folder (see [`live_id`]).
    pub fn local_move(&mut self, ino: u64, new_parent_id: &str, new_name: &str) -> Result<()> {
        self.transaction(|tx| local_move(tx, ino, new_parent_id, new_name))
    }

    /// Local deletion of node `ino` (unlink / rmdir): the item goes to the Twake trash.
    ///
    /// - An item never sent to the server is simply dropped with its pending ops (unless
    ///   `keep_upload`: its creation is still sent, then trashed — used by conflict
    ///   resolution so that a conflict copy is never lost).
    /// - A server item is hidden at once and a `trash` op is queued, **held** for `hold_s`
    ///   seconds (and every held trash op is pushed back): `rm -r` unlinks the children
    ///   first, then removes the directory; when the `rmdir` of the parent arrives, the
    ///   children's ops are collapsed into a single trash of the directory (restorable as
    ///   one item). A pending content upload is kept and sent before the trash, so a local
    ///   edit ends up in the Twake trash (and its version history), not lost.
    ///
    /// Returns content files made obsolete (work files of dropped uploads).
    pub fn local_trash(&mut self, ino: u64, hold_s: f64, keep_upload: bool) -> Result<Vec<String>> {
        self.transaction(|tx| local_trash(tx, ino, hold_s, keep_upload))
    }

    /// Rename-over of a file ("atomic save": write a temp file, rename it onto the target).
    /// The source row `src_ino` keeps its inode (the kernel now maps the target name to it)
    /// and takes the **identity of the target** (server id, remote state, base): its content
    /// is uploaded as a new version of the target (`PUT` with `If-Match: <target base rev>`).
    /// The target row is dropped, what is attached to it (pinning, favourite, open conflict) goes
    /// on with the source row; a source that already existed on the server is trashed.
    /// `content` is the pending file holding the source content when no upload is pending.
    /// Returns content files made obsolete.
    pub fn replace_target(
        &mut self,
        src_ino: u64,
        dst_ino: u64,
        content: Option<(&str, &str, u64)>,
    ) -> Result<Vec<String>> {
        self.transaction(|tx| replace_target(tx, src_ino, dst_ino, content))
    }

    /// A request made for the item `was`, which no row stands for any more, left the item `doc`
    /// on the server (in shared drive `drive`): it was deleted, or renamed over another file, while
    /// the request was in flight. Its deletion is queued, or goes on from that state if it was.
    pub(crate) fn trash_left_behind(
        &self,
        was: &str,
        doc: &crate::model::FileDoc,
        drive: Option<&str>,
    ) -> Result<()> {
        let queued = self.conn.execute(
            "UPDATE ops SET remote_id = ?2, base_rev = ?3, remote_drive = ?4 \
             WHERE kind = 'trash' AND state = 'pending' AND remote_id = ?1",
            params![was, doc.id, doc.rev, drive],
        )?;
        // An item the server did not know: nothing could be queued for it.
        if queued == 0 && was.starts_with(TMP_ID_PREFIX) {
            enqueue_trash_left(&self.conn, &doc.id, &doc.rev, drive)?;
        }
        Ok(())
    }

    /// Pending (or parked) upload op of node `ino`, if any: its file holds the local content.
    pub fn pending_upload(&self, ino: u64) -> Result<Option<Op>> {
        let sql = format!(
            "SELECT {OP_COLS} FROM ops WHERE ino = ?1 AND kind = 'upload' \
             AND state IN ('pending', 'conflict', 'failed', 'refused') ORDER BY id DESC LIMIT 1"
        );
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![ino as i64], op_from_row)
            .optional()?)
    }

    /// Pending ops of node `ino` (any kind).
    pub fn ops_of(&self, ino: u64) -> Result<Vec<Op>> {
        let sql =
            format!("SELECT {OP_COLS} FROM ops WHERE ino = ?1 AND state = 'pending' ORDER BY id");
        let mut st = self.conn.prepare_cached(&sql)?;
        let rows = st.query_map(params![ino as i64], op_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// True when node `ino` has pending ops (sync state "pending").
    pub fn has_pending_ops(&self, ino: u64) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached("SELECT count(*) FROM ops WHERE ino = ?1 AND state = 'pending'")?
            .query_row(params![ino as i64], |r| r.get::<_, i64>(0).map(|n| n > 0))?)
    }

    /// True while `ino`, or an item below it, has a content or a creation to send.
    pub fn unsent_below(&self, ino: u64) -> Result<bool> {
        let any: bool = self
            .conn
            .prepare_cached(
                "SELECT EXISTS (SELECT 1 FROM ops WHERE kind IN ('upload', 'mkdir') AND state = 'pending')",
            )?
            .query_row([], |r| r.get(0))?;
        if !any {
            return Ok(false);
        }
        Ok(self
            .conn
            .prepare_cached(
                "WITH RECURSIVE d(id, ino) AS (SELECT id, ino FROM nodes WHERE ino = ?1 \
                   UNION SELECT n.id, n.ino FROM d CROSS JOIN nodes n ON n.vis_parent = d.id) \
                 SELECT EXISTS (SELECT 1 FROM d CROSS JOIN ops o ON o.ino = d.ino \
                   WHERE o.kind IN ('upload', 'mkdir') AND o.state = 'pending')",
            )?
            .query_row(params![ino as i64], |r| r.get(0))?)
    }

    /// True when some op still references this content file (never delete it then).
    pub fn path_referenced(&self, path: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM ops WHERE path = ?1",
            params![path],
            |r| r.get::<_, i64>(0).map(|n| n > 0),
        )?)
    }

    /// Number of pending ops (offline queue length).
    pub fn pending_ops(&self) -> Result<u64> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM ops WHERE state = 'pending'",
            [],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// A held deletion (rm -r collapsing) of an item named `name` in `parent_id` must reach
    /// the server before a new item takes that name there (`rm a; echo > a`, `mv -f` across
    /// drives…), or the creation gets a 409. Releases such held trash ops now; returns how
    /// many.
    pub fn release_held_trash(
        &self,
        parent_id: &str,
        name: &str,
        except_ino: u64,
    ) -> Result<usize> {
        Ok(self.conn.execute(
            &format!(
                "UPDATE ops SET not_before = 0 WHERE kind = 'trash' AND state = 'pending' \
                 AND not_before > 0 AND ino IN (SELECT ino FROM nodes WHERE {V_PARENT} = ?1 \
                   AND {V_NAME} = ?2 AND ino != ?3)"
            ),
            params![parent_id, name, except_ino as i64],
        )?)
    }

    /// Earliest `not_before` of held pending ops (when the engine must wake up), if any.
    pub fn next_held_op(&self) -> Result<Option<f64>> {
        Ok(self.conn.query_row(
            "SELECT min(not_before) FROM ops WHERE state IN ('pending', 'refused') AND not_before > 0",
            [],
            |r| r.get::<_, Option<f64>>(0),
        )?)
    }

    /// Cancels a local deletion (refused by the server, or overridden by a remote change):
    /// the item becomes visible again.
    pub fn untrash_local(&mut self, ino: u64) -> Result<()> {
        self.transaction(|tx| untrash_local(tx, ino))
    }

    /// After a successful trash on the server: the row follows the server doc (in the trash).
    pub fn adopt_trashed(&mut self, ino: u64, doc: &crate::model::FileDoc) -> Result<()> {
        let tx = self.conn.transaction()?;
        let seq = bump_seq(&tx)?;
        tx.execute(
            "UPDATE nodes SET trashed = 1, parent_id = ?2, rev = ?3, local_seq = ?4, \
             l_trashed = NULL, l_parent_id = NULL, l_name = NULL WHERE ino = ?1",
            params![ino as i64, doc.dir_id, doc.rev, seq],
        )?;
        // The trashed item is synced; children deleted with it (rm -r) are synced too: their
        // local deletion is covered (they are hidden under the trashed folder anyway).
        let id: String = tx.query_row(
            "SELECT id FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| r.get(0),
        )?;
        tx.execute(
            "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT n.id FROM d CROSS JOIN nodes n \
               ON n.vis_parent = d.id WHERE n.l_trashed = 1) \
             UPDATE nodes SET l_trashed = NULL, l_parent_id = NULL, l_name = NULL, \
               b_rev = NULL, b_parent_id = NULL, b_name = NULL, b_md5 = NULL \
             WHERE id IN (SELECT id FROM d) AND id != ?1 AND l_md5 IS NULL \
               AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.ino = nodes.ino AND state = 'pending')",
            params![id],
        )?;
        clean_if_synced(&tx, ino)?;
        tx.commit()?;
        Ok(())
    }

    /// Records new local content for node `ino` (the base keeps the synced state).
    pub fn set_local_content(&mut self, ino: u64, size: u64, md5: &str) -> Result<()> {
        self.transaction(|tx| set_local_content(tx, ino, size, md5))
    }

    /// Clears the local name and folder of `ino` unless a local rename or move still has to
    /// be sent (its `move` op): the item shows the server's name and place.
    pub fn drop_overrides_without_move(&mut self, ino: u64) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE nodes SET l_name = NULL, l_parent_id = NULL WHERE ino = ?1 \
             AND NOT EXISTS (SELECT 1 FROM ops o WHERE o.ino = ?1 AND o.kind = 'move')",
            params![ino as i64],
        )?;
        clean_if_synced(&tx, ino)?;
        tx.commit()?;
        Ok(())
    }

    /// After a successful request: node `ino` takes the server state (id, rev, name, md5…).
    /// A temporary id becomes the server id; the inode is kept. Local overrides equal to
    /// the new remote state are cleared; others (changed meanwhile) stay, rebased.
    pub fn adopt_remote(&mut self, ino: u64, doc: &crate::model::FileDoc) -> Result<()> {
        let tx = self.conn.transaction()?;
        type Row6 = (String, String, Option<String>, String, bool, Option<String>);
        let (old_id, old_rev, old_parent, old_name, old_trashed, old_md5): Row6 = tx.query_row(
            "SELECT id, rev, parent_id, name, trashed, md5 FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )?;
        let (old_size, old_mtime): (i64, i64) = tx.query_row(
            "SELECT size, mtime FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let was_tmp = old_id.starts_with(TMP_ID_PREFIX);
        if old_id != doc.id {
            record_alias(&tx, ino, &old_id, &doc.id)?;
            // Children of a directory created locally now point to its server id.
            tx.execute(
                "UPDATE nodes SET parent_id = ?2 WHERE parent_id = ?1",
                params![old_id, doc.id],
            )?;
            tx.execute(
                "UPDATE nodes SET l_parent_id = ?2 WHERE l_parent_id = ?1",
                params![old_id, doc.id],
            )?;
            // The feed may already have brought the new item: our row wins (same identity).
            tx.execute(
                "DELETE FROM nodes WHERE id = ?1 AND ino != ?2",
                params![doc.id, ino as i64],
            )?;
            tx.execute("DELETE FROM cache WHERE id = ?1", params![doc.id])?;
        }
        let seq = bump_seq(&tx)?;
        let mtime = doc
            .updated_at
            .as_deref()
            .and_then(parse_rfc3339)
            .unwrap_or_else(now);
        // A share folded at the root (2.3) keeps its place when the server answers with the
        // platform's "Partages reçus" folder as parent.
        let parent = match doc.dir_id.as_deref() {
            Some(crate::SHARED_WITH_ME_DIR_ID) if old_parent.as_deref() == Some(ROOT_DIR_ID) => {
                Some(ROOT_DIR_ID.to_owned())
            }
            _ => doc.dir_id.clone().or(old_parent.clone()),
        };
        let name = doc.name.clone().unwrap_or(old_name.clone());
        let md5 = doc.md5sum.clone().or(old_md5.clone());
        tx.execute(
            "UPDATE nodes SET id = ?2, rev = ?3, size = ?4, md5 = ?5, mtime = ?6, local_seq = ?7, \
             parent_id = ?8, name = ?9, trashed = ?10 WHERE ino = ?1",
            params![
                ino as i64,
                doc.id,
                doc.rev,
                doc.size.unwrap_or(0) as i64,
                md5,
                mtime,
                seq,
                parent,
                name,
                doc.is_in_trash(),
            ],
        )?;
        if was_tmp {
            // Renamed/moved/deleted locally while the creation was in flight: keep the
            // local state as overrides, and queue what is still to send.
            tx.execute(
                "UPDATE nodes SET l_parent_id = nullif(?2, parent_id), l_name = nullif(?3, name), \
                 l_trashed = CASE WHEN ?4 THEN 1 END WHERE ino = ?1",
                params![ino as i64, old_parent, old_name, old_trashed],
            )?;
            // Saved again meanwhile: the content still to send is the visible one.
            tx.execute(
                "UPDATE nodes SET l_md5 = ?2, l_size = ?3, l_mtime = ?4 WHERE ino = ?1 AND md5 != ?2 \
                   AND EXISTS (SELECT 1 FROM ops WHERE ino = ?1 AND kind = 'upload' AND ops.md5 = ?2)",
                params![ino as i64, old_md5, old_size, old_mtime],
            )?;
            let moved: bool = tx.query_row(
                "SELECT l_parent_id IS NOT NULL OR l_name IS NOT NULL FROM nodes WHERE ino = ?1",
                params![ino as i64],
                |r| r.get(0),
            )?;
            if moved {
                tx.execute(
                    "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) \
                     VALUES ('move', ?1, ?2, '', '', 0, ?3)",
                    params![ino as i64, doc.rev, now()],
                )?;
            }
        } else {
            tx.execute(
                "UPDATE nodes SET \
                   l_parent_id = CASE WHEN l_parent_id = parent_id THEN NULL ELSE l_parent_id END, \
                   l_name = CASE WHEN l_name = name THEN NULL ELSE l_name END, \
                   l_trashed = CASE WHEN l_trashed = trashed THEN NULL ELSE l_trashed END WHERE ino = ?1",
                params![ino as i64],
            )?;
            tx.execute(
                "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL \
                 WHERE ino = ?1 AND l_md5 = md5",
                params![ino as i64],
            )?;
        }
        // Executable bit as the server has it now (absent = false); a local chmod equal to it
        // is no longer an override.
        tx.execute(
            "UPDATE nodes SET executable = ?2 WHERE ino = ?1 AND kind = 'file'",
            params![ino as i64, doc.executable],
        )?;
        tx.execute(
            "UPDATE nodes SET l_executable = NULL WHERE ino = ?1 AND l_executable = executable",
            params![ino as i64],
        )?;
        tx.execute(
            "UPDATE cache SET rev = ?2 WHERE id = ?1",
            params![doc.id, doc.rev],
        )?;
        // Other pending ops of this item were based on the revision we just replaced
        // ourselves: rebase them, or they would hit a false 412.
        if !old_rev.is_empty() && old_rev != doc.rev {
            tx.execute(
                "UPDATE ops SET base_rev = ?3 WHERE ino = ?1 AND state = 'pending' AND base_rev = ?2",
                params![ino as i64, old_rev, doc.rev],
            )?;
        }
        // The node is synced up to this revision: new base (or clean).
        tx.execute(
            "UPDATE nodes SET b_rev = rev, b_parent_id = parent_id, b_name = name, b_md5 = md5 \
             WHERE ino = ?1",
            params![ino as i64],
        )?;
        clean_if_synced(&tx, ino)?;
        tx.commit()?;
        Ok(())
    }

    /// Queues an upload of `path` for node `ino`. A pending upload of the same node is
    /// replaced (successive saves are merged) but keeps its original base revision.
    /// Returns the content path the merged op used to point to, if any.
    pub fn enqueue_upload(
        &self,
        ino: u64,
        base_rev: Option<&str>,
        path: &str,
        md5: &str,
        size: u64,
    ) -> Result<Option<String>> {
        enqueue_upload(&self.conn, ino, base_rev, path, md5, size)
    }

    /// Queues a restore from the Twake trash (`POST /files/trash/:id`) for node `ino`,
    /// unless one is already pending. Returns true if queued.
    pub fn enqueue_restore(&self, ino: u64) -> Result<bool> {
        enqueue_restore(&self.conn, ino)
    }

    pub fn ops(&self, only_pending: bool) -> Result<Vec<Op>> {
        let sql = format!(
            "SELECT {OP_COLS} FROM ops {} ORDER BY id",
            if only_pending {
                "WHERE state = 'pending'"
            } else {
                ""
            }
        );
        let mut st = self.conn.prepare(&sql)?;
        let rows = st.query_map([], op_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn op(&self, id: i64) -> Result<Option<Op>> {
        let sql = format!("SELECT {OP_COLS} FROM ops WHERE id = ?1");
        Ok(self
            .conn
            .query_row(&sql, params![id], op_from_row)
            .optional()?)
    }

    pub fn op_done(&self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM ops WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Records a failed attempt; `state` stays 'pending' for retryable errors.
    pub fn op_error(&self, id: i64, state: &str, error: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET state = ?2, attempts = attempts + 1, last_error = ?3 WHERE id = ?1",
            params![id, state, error],
        )?;
        Ok(())
    }

    /// Records an attempt that did not reach the server (network error). The op is marked as
    /// tried (a lost answer must be checked before sending again, H5), but the count does not
    /// grow: while offline every cycle tries again, and a pile of such attempts made the first
    /// server error after an outage wait more than ten minutes, or a first 412 park the op as a
    /// conflict (BUG-FUZZ-4).
    pub fn op_net_error(&self, id: i64, error: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET attempts = max(attempts, 1), last_error = ?2 WHERE id = ?1",
            params![id, error],
        )?;
        Ok(())
    }

    /// Delays a pending op (retry later).
    /// A creation is about to be sent (recorded first: the answer may never come back).
    pub fn op_mark_sent(&self, id: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET sent_at = ?2 WHERE id = ?1",
            params![id, now_f()],
        )?;
        Ok(())
    }

    /// Server ids of the items this device knows in server folder `dir_id`, except the files
    /// with content `md5`/`size` that only came from the feed (no local state, no op): such a
    /// row may be our own lost creation, brought by the feed before it is sent again.
    pub fn known_ids_in(&self, dir_id: &str, md5: &str, size: u64) -> Result<Vec<String>> {
        let mut st = self.conn.prepare_cached(
            "SELECT id FROM nodes n WHERE parent_id = ?1 AND NOT (kind = 'file' AND md5 = ?2 \
               AND size = ?3 AND b_rev IS NULL AND l_name IS NULL AND l_parent_id IS NULL \
               AND l_md5 IS NULL AND l_trashed IS NULL \
               AND NOT EXISTS (SELECT 1 FROM ops o WHERE o.ino = n.ino))",
        )?;
        let rows = st.query_map(params![dir_id, md5, size as i64], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn op_hold(&self, id: i64, until: f64) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET not_before = ?2 WHERE id = ?1",
            params![id, until],
        )?;
        Ok(())
    }

    /// Marks the queued upload of `ino`: the server version it replaces is first copied to the
    /// Twake trash under `name`. The mark stays through the errors and the later saves.
    pub fn mark_set_aside(&self, ino: u64, name: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET remote_id = ?2 \
             WHERE ino = ?1 AND kind = 'upload' AND state IN ('pending', 'failed', 'refused')",
            params![ino as i64, name],
        )?;
        Ok(())
    }

    /// The version replaced by the upload `id` is in the Twake trash: only the upload is left,
    /// not tried yet.
    pub fn set_aside_done(&self, id: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET remote_id = NULL, attempts = 0, last_error = NULL WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    /// Number of ops parked `failed` (permanent errors: the status reports them).
    pub fn failed_ops(&self) -> Result<u64> {
        Ok(self
            .conn
            .query_row("SELECT count(*) FROM ops WHERE state = 'failed'", [], |r| {
                r.get::<_, i64>(0)
            })? as u64)
    }

    /// Ops waiting for a retry after a transient server error (pending, held, with a failed
    /// attempt): how many, the earliest retry time and the last error.
    pub fn retrying_ops(&self) -> Result<(u64, Option<f64>, Option<String>)> {
        Ok(self.conn.query_row(
            "SELECT count(*), min(not_before), \
               (SELECT last_error FROM ops WHERE state = 'pending' AND attempts > 0 AND last_error LIKE ?2 \
                  AND not_before > ?1 ORDER BY id DESC LIMIT 1) \
             FROM ops WHERE state = 'pending' AND attempts > 0 AND not_before > ?1 AND last_error LIKE ?2",
            params![now_f(), "%(server unavailable, retried later)%"],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get(1)?, r.get(2)?)),
        )?)
    }

    /// Puts the `failed` ops (or the one `id`) back in the queue, retried at once
    /// (`ops.retry`). Returns how many.
    pub fn retry_failed_ops(&self, id: Option<i64>) -> Result<usize> {
        Ok(self.conn.execute(
            "UPDATE ops SET state = 'pending', attempts = 0, not_before = 0 \
             WHERE state = 'failed' AND (?1 IS NULL OR id = ?1)",
            params![id],
        )?)
    }

    // ------------------------------------------------- writes refused by a shared drive (P35)

    /// A write refused by a shared drive (403: we are read-only there now, or not allowed):
    /// kept on this device, state `refused`, tried again at `until` (every 10 min: rights may
    /// come back) or at once when the drive becomes writable again or the user says « Envoyer
    /// maintenant ». Returns true when this drive had no refused write yet (one alert per
    /// drive, not per change).
    pub fn refuse_op(&self, id: i64, sharing_id: &str, error: &str, until: f64) -> Result<bool> {
        self.conn.execute(
            "UPDATE ops SET state = 'refused', attempts = attempts + 1, last_error = ?2,              not_before = ?3 WHERE id = ?1",
            params![id, error, until],
        )?;
        let key = format!("refused_alert:{sharing_id}");
        if self.meta_get(&key)?.is_some() {
            return Ok(false);
        }
        self.meta_set(&key, &now().to_string())?;
        Ok(true)
    }

    /// Refused writes due for their periodic retry (or released by [`Self::requeue_refused`]).
    pub fn due_refused_ops(&self, now: f64) -> Result<Vec<Op>> {
        let sql = format!(
            "SELECT {OP_COLS} FROM ops WHERE state = 'refused' AND not_before <= ?1 ORDER BY id"
        );
        let mut st = self.conn.prepare(&sql)?;
        let rows = st.query_map(params![now], op_from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Refused writes of shared drive `sharing_id` (all drives: None) tried again at the next
    /// run. Returns how many.
    pub fn requeue_refused(&self, sharing_id: Option<&str>) -> Result<usize> {
        let feed = sharing_id.map(crate::drive_feed);
        Ok(self.conn.execute(
            "UPDATE ops SET not_before = 0 WHERE state = 'refused' AND (?1 IS NULL OR ino IN                (SELECT ino FROM nodes WHERE feed = ?1))",
            params![feed],
        )?)
    }

    /// Writes refused, all drives.
    pub fn refused_ops(&self) -> Result<u64> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM ops WHERE state = 'refused'",
            [],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// Writes refused per shared drive (one alert per drive): `[{sharing_id, name,
    /// read_only, ops, items: [paths], next_retry}]`.
    pub fn refused_by_drive(&self) -> Result<Vec<serde_json::Value>> {
        let mut out = Vec::new();
        for share in self.shares()?.into_iter().filter(|s| s.kind == "drive") {
            let feed = crate::drive_feed(&share.sharing_id);
            let rows: Vec<(u64, f64)> = {
                let mut st = self.conn.prepare_cached(
                    "SELECT o.ino, o.not_before FROM ops o JOIN nodes n ON n.ino = o.ino                      WHERE o.state = 'refused' AND n.feed = ?1 ORDER BY o.id",
                )?;
                st.query_map(params![feed], |r| {
                    Ok((r.get::<_, i64>(0)? as u64, r.get(1)?))
                })?
                .collect::<rusqlite::Result<_>>()?
            };
            if rows.is_empty() {
                continue;
            }
            let mut items = Vec::new();
            for (ino, _) in &rows {
                if let Some(n) = self.node_by_ino(*ino)? {
                    let p = self.path_of(&n)?;
                    if !items.contains(&p) {
                        items.push(p);
                    }
                }
            }
            let next = rows.iter().map(|r| r.1).fold(f64::INFINITY, f64::min);
            out.push(
                serde_json::json!({"sharing_id": share.sharing_id, "name": share.name,
                "read_only": share.read_only, "ops": rows.len(), "items": items,
                "next_retry": if next.is_finite() { Some(next) } else { None }}),
            );
        }
        Ok(out)
    }

    /// Forgets the « writes refused » alert of drives that have none left (sent at last, or
    /// cancelled): a new refusal alerts again.
    pub fn clear_refused_alerts(&self) -> Result<()> {
        self.conn.execute(
            "DELETE FROM meta WHERE key LIKE 'refused_alert:%' AND NOT EXISTS (SELECT 1 FROM ops o                JOIN nodes n ON n.ino = o.ino WHERE o.state = 'refused'                AND n.feed = 'drive:' || substr(meta.key, 15))",
            [],
        )?;
        Ok(())
    }

    /// A shared drive just turned read-only for us (seen in the sharings, before any write
    /// was refused, P35 + P6 b): its pending changes are held as refused right away (kept,
    /// tried again every 10 min or as soon as it is writable again) instead of being sent to
    /// a certain 403. Deletions stay queued (a refused deletion brings the item back, see
    /// `ops::on_forbidden`). Returns (changes held, first refusal of this drive: alert).
    pub fn refuse_pending_of_drive(&self, sharing_id: &str, until: f64) -> Result<(usize, bool)> {
        let ids: Vec<i64> = {
            let mut st = self.conn.prepare(
                "SELECT o.id FROM ops o JOIN nodes n ON n.ino = o.ino WHERE o.state = 'pending' \
                 AND o.kind != 'trash' AND n.feed = ?1 ORDER BY o.id",
            )?;
            st.query_map(params![crate::drive_feed(sharing_id)], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut first = false;
        for id in &ids {
            first |= self.refuse_op(
                *id,
                sharing_id,
                "read-only: the shared drive no longer accepts our changes",
                until,
            )?;
        }
        Ok((ids.len(), first))
    }

    /// Pending changes outside the given feeds (`drive:<id>`): (pending, retrying after a
    /// server error). A drive that cannot be read does not make the rest look stuck (P49).
    pub fn pending_ops_outside(&self, feeds: &[String]) -> Result<(u64, u64)> {
        let list = serde_json::to_string(feeds)?;
        Ok(self.conn.query_row(
            "SELECT count(*), coalesce(sum(o.attempts > 0 AND o.not_before > ?2 AND o.last_error LIKE ?3), 0) \
             FROM ops o LEFT JOIN nodes n ON n.ino = o.ino WHERE o.state = 'pending' \
             AND coalesce(n.feed, '') NOT IN (SELECT value FROM json_each(?1))",
            params![list, now_f(), "%(server unavailable, retried later)%"],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
        )?)
    }

    /// Local `chmod` of a file: records the wanted executable bit and queues a `meta` op
    /// (BUG-EDGE-1). Nothing queued when it equals the current visible value.
    pub fn set_local_executable(&mut self, ino: u64, executable: bool) -> Result<()> {
        let tx = self.conn.transaction()?;
        let (remote, kind): (bool, String) = tx.query_row(
            "SELECT executable, kind FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if kind != "file" {
            return Ok(());
        }
        snapshot_base(&tx, ino)?;
        let seq = bump_seq(&tx)?;
        tx.execute(
            "UPDATE nodes SET l_executable = CASE WHEN ?2 = ?3 THEN NULL ELSE ?2 END, \
             local_seq = ?4 WHERE ino = ?1",
            params![ino as i64, executable, remote, seq],
        )?;
        let queued: i64 = tx.query_row(
            "SELECT count(*) FROM ops WHERE ino = ?1 AND kind = 'meta' AND state = 'pending'",
            params![ino as i64],
            |r| r.get(0),
        )?;
        if executable == remote {
            // Back to the server's value before it was sent: nothing to send.
            tx.execute(
                "DELETE FROM ops WHERE ino = ?1 AND kind = 'meta' AND state = 'pending'",
                params![ino as i64],
            )?;
        } else if queued == 0 {
            tx.execute(
                "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) \
                 SELECT 'meta', ino, coalesce(b_rev, rev), '', '', 0, ?2 FROM nodes WHERE ino = ?1",
                params![ino as i64, now()],
            )?;
        }
        clean_if_synced(&tx, ino)?;
        tx.commit()?;
        Ok(())
    }

    /// `(local, remote)` executable bits of a file with a local override, None without.
    pub fn executable_override(&self, ino: u64) -> Result<Option<(bool, bool)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT l_executable, executable FROM nodes WHERE ino = ?1 AND l_executable IS NOT NULL",
                params![ino as i64],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// The item that holds name `name` in folder `parent_id` **on the server** (remote
    /// columns), other than `except_ino`: who a move to that name would collide with.
    pub fn remote_occupant(
        &self,
        parent_id: &str,
        name: &str,
        except_ino: u64,
    ) -> Result<Option<Node>> {
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes WHERE parent_id = ?1 AND name = ?2 AND trashed = 0 \
             AND ino != ?3 AND id NOT LIKE '{TMP_ID_PREFIX}%' LIMIT 1"
        );
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![parent_id, name, except_ino as i64], Node::from_row)
            .optional()?)
    }

    /// Clears the local and base column sets of `ino` when nothing is left to sync.
    pub fn clean_if_synced(&mut self, ino: u64) -> Result<()> {
        let tx = self.conn.transaction()?;
        clean_if_synced(&tx, ino)?;
        tx.commit()?;
        Ok(())
    }

    /// Runs `f` inside one transaction (several store calls applied atomically).
    pub fn transaction<T>(
        &mut self,
        f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let tx = self.conn.transaction()?;
        let v = f(&tx)?;
        tx.commit()?;
        Ok(v)
    }
}

// The changes made on this device, for a larger transaction: the methods of [`Store`] with the
// same names document them.

pub(crate) fn create_local_file(
    tx: &rusqlite::Transaction<'_>,
    parent_id: &str,
    name: &str,
) -> Result<u64> {
    let parent_id = live_id(tx, parent_id)?;
    let seq = bump_seq(tx)?;
    let feed = feed_of(tx, &parent_id)?;
    tx.execute(
        "INSERT INTO nodes (id, parent_id, name, kind, size, md5, rev, mtime, local_seq, feed) \
         VALUES (?1, ?2, ?3, 'file', 0, ?4, '', ?5, ?6, ?7)",
        params![
            Store::tmp_id(),
            parent_id,
            name,
            crate::util::md5_base64(b""),
            now(),
            seq,
            feed
        ],
    )?;
    Ok(tx.last_insert_rowid() as u64)
}

pub(crate) fn create_local_dir(
    tx: &rusqlite::Transaction<'_>,
    parent_id: &str,
    name: &str,
) -> Result<u64> {
    let parent_id = live_id(tx, parent_id)?;
    let feed = feed_of(tx, &parent_id)?;
    let seq = bump_seq(tx)?;
    tx.execute(
        "INSERT INTO nodes (id, parent_id, name, kind, rev, mtime, local_seq, feed) \
         VALUES (?1, ?2, ?3, 'directory', '', ?4, ?5, ?6)",
        params![Store::tmp_id(), parent_id, name, now(), seq, feed],
    )?;
    let ino = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO ops (kind, ino, path, md5, size, created_at) VALUES ('mkdir', ?1, '', '', 0, ?2)",
        params![ino, now()],
    )?;
    Ok(ino as u64)
}

pub(crate) fn local_move(
    tx: &rusqlite::Transaction<'_>,
    ino: u64,
    new_parent_id: &str,
    new_name: &str,
) -> Result<()> {
    let new_parent_id = live_id(tx, new_parent_id)?;
    let id: String = tx.query_row(
        "SELECT id FROM nodes WHERE ino = ?1",
        params![ino as i64],
        |r| r.get(0),
    )?;
    let seq = bump_seq(tx)?;
    if id.starts_with(TMP_ID_PREFIX) {
        tx.execute(
            "UPDATE nodes SET parent_id = ?2, name = ?3, local_seq = ?4 WHERE ino = ?1",
            params![ino as i64, new_parent_id, new_name, seq],
        )?;
        return Ok(());
    }
    snapshot_base(tx, ino)?;
    // A local value equal to the remote one is no override (NULL).
    tx.execute(
        "UPDATE nodes SET l_parent_id = nullif(?2, parent_id), l_name = nullif(?3, name), \
         local_seq = ?4 WHERE ino = ?1",
        params![ino as i64, new_parent_id, new_name, seq],
    )?;
    let pending: i64 = tx.query_row(
        "SELECT count(*) FROM ops WHERE ino = ?1 AND kind = 'move' AND state = 'pending'",
        params![ino as i64],
        |r| r.get(0),
    )?;
    if pending == 0 {
        let base: String = tx.query_row(
            "SELECT coalesce(b_rev, rev) FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| r.get(0),
        )?;
        tx.execute(
            "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) \
             VALUES ('move', ?1, ?2, '', '', 0, ?3)",
            params![ino as i64, base, now()],
        )?;
    }
    clean_if_synced(tx, ino)
}

pub(crate) fn local_trash(
    tx: &rusqlite::Transaction<'_>,
    ino: u64,
    hold_s: f64,
    keep_upload: bool,
) -> Result<Vec<String>> {
    let (id, is_dir): (String, bool) = tx.query_row(
        "SELECT id, kind = 'directory' FROM nodes WHERE ino = ?1",
        params![ino as i64],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut obsolete: Vec<String> = Vec::new();
    let not_before = now_f() + hold_s;
    if id.starts_with(TMP_ID_PREFIX) && !keep_upload {
        let mut st = tx.prepare(
            "DELETE FROM ops WHERE ino = ?1 AND state IN ('pending', 'conflict', 'failed', 'refused') RETURNING path",
        )?;
        obsolete.extend(
            st.query_map(params![ino as i64], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .into_iter()
                .filter(|p| !p.is_empty()),
        );
        drop(st);
        if is_dir {
            leave_folder(tx, ino, &id)?;
        }
        tx.execute("DELETE FROM nodes WHERE ino = ?1", params![ino as i64])?;
    } else if id.starts_with(TMP_ID_PREFIX) {
        // Keep the creation; trash right after it (ops run in queue order).
        let seq = bump_seq(tx)?;
        tx.execute(
            "UPDATE nodes SET trashed = 1, local_seq = ?2 WHERE ino = ?1",
            params![ino as i64, seq],
        )?;
        tx.execute(
            "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at, not_before) \
             VALUES ('trash', ?1, NULL, '', '', 0, ?2, ?3)",
            params![ino as i64, now(), not_before],
        )?;
    } else {
        tx.execute(
            "DELETE FROM ops WHERE ino = ?1 AND state = 'pending' AND kind IN ('move', 'trash')",
            params![ino as i64],
        )?;
        snapshot_base(tx, ino)?;
        let seq = bump_seq(tx)?;
        tx.execute(
            "UPDATE nodes SET l_trashed = 1, local_seq = ?2 WHERE ino = ?1",
            params![ino as i64, seq],
        )?;
        if is_dir {
            // rm -r: the children deleted just before are covered by this trash.
            collapse_children(tx, &id)?;
        }
        tx.execute(
            "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at, not_before) \
             SELECT 'trash', ino, coalesce(b_rev, rev), '', '', 0, ?2, ?3 FROM nodes WHERE ino = ?1",
            params![ino as i64, now(), not_before],
        )?;
    }
    // Every held trash op waits for the end of the burst.
    tx.execute(
        "UPDATE ops SET not_before = ?1 WHERE kind = 'trash' AND state = 'pending' AND not_before > 0 \
         AND not_before < ?1",
        params![not_before],
    )?;
    obsolete.sort();
    obsolete.dedup();
    Ok(obsolete)
}

pub(crate) fn replace_target(
    tx: &rusqlite::Transaction<'_>,
    src_ino: u64,
    dst_ino: u64,
    content: Option<(&str, &str, u64)>,
) -> Result<Vec<String>> {
    // Read in the transaction: the engine may be giving one of them its server id.
    let src = node(tx, src_ino)?;
    let dst = node(tx, dst_ino)?;
    // The server version that an upload of the target had to set aside: still to do.
    let aside: Option<String> = tx.query_row(
        "SELECT max(remote_id) FROM ops WHERE ino = ?1 AND kind = 'upload'",
        params![dst_ino as i64],
        |r| r.get(0),
    )?;
    // Target: its uploads are superseded; its other ops (move/trash) now apply to the source
    // row, which carries its identity. Those parked after an error too: they would stay without
    // an item, and count as errors for ever. Of the source, the last content counts.
    let obsolete = {
        let mut st = tx.prepare(
            "DELETE FROM ops WHERE kind = 'upload' AND (ino = ?2 OR ino = ?1 AND id < \
               (SELECT max(id) FROM ops WHERE ino = ?1 AND kind = 'upload')) RETURNING path",
        )?;
        st.query_map(params![src_ino as i64, dst_ino as i64], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.execute(
        "UPDATE ops SET ino = ?2 WHERE ino = ?1",
        params![dst_ino as i64, -(src_ino as i64)],
    )?; // parked under a negative ino while the source ops are rewritten
    // Without its id, which the source takes: `file_meta` (favourite, albums) goes with the id.
    tx.execute(
        "UPDATE nodes SET id = 'tmp-replaced' WHERE ino = ?1",
        params![dst_ino as i64],
    )?;
    tx.execute("DELETE FROM nodes WHERE ino = ?1", params![dst_ino as i64])?;
    // The source's own changes are void, but for its content and its executable bit.
    tx.execute(
        "DELETE FROM ops WHERE ino = ?1 AND kind NOT IN ('upload', 'meta')",
        params![src_ino as i64],
    )?;
    if !src.is_tmp() {
        // The source's own server identity is trashed.
        let base = src.base.as_ref().map_or(&src.rev, |b| &b.rev);
        enqueue_trash_left(tx, &src.id, base, crate::drive_of(&src.feed))?;
    }
    // Source row: identity and remote state of the target; visible content = source
    // content (local edit); visible location = the target's; base = the target's base.
    let (b_rev, b_parent, b_name, b_md5) = match &dst.base {
        Some(b) => (
            b.rev.clone(),
            b.parent_id.clone(),
            b.name.clone(),
            b.md5.clone(),
        ),
        None => (
            dst.rev.clone(),
            dst.remote.parent_id.clone(),
            dst.remote.name.clone(),
            dst.remote.md5.clone(),
        ),
    };
    let seq = bump_seq(tx)?;
    let dst_tmp = dst.is_tmp();
    tx.execute(
        "UPDATE nodes SET id = ?2, rev = ?3, parent_id = ?4, name = ?5, size = ?6, md5 = ?7, \
           trashed = ?8, mime = ?9, feed = ?10, local_seq = ?11, \
           l_parent_id = NULL, l_name = NULL, l_trashed = NULL, \
           l_size = ?12, l_md5 = ?13, l_mtime = ?14, \
           b_rev = ?15, b_parent_id = ?16, b_name = ?17, b_md5 = ?18, \
           pinned = max(pinned, ?19) WHERE ino = ?1",
        params![
            src_ino as i64,
            dst.id,
            dst.rev,
            dst.remote.parent_id,
            dst.remote.name,
            dst.remote.size as i64,
            dst.remote.md5,
            dst.remote.trashed,
            dst.mime,
            dst.feed,
            seq,
            src.size as i64,
            src.md5,
            now(),
            b_rev,
            b_parent,
            b_name,
            b_md5,
            dst.pinned,
        ],
    )?;
    if dst_tmp {
        // Target never sent: plain columns are its local state; no base.
        tx.execute(
            "UPDATE nodes SET size = ?2, md5 = ?3, parent_id = ?4, name = ?5, mtime = ?6, \
             l_size = NULL, l_md5 = NULL, l_mtime = NULL, b_rev = NULL, b_parent_id = NULL, \
             b_name = NULL, b_md5 = NULL WHERE ino = ?1",
            params![
                src_ino as i64,
                src.size as i64,
                src.md5,
                dst.parent_id,
                dst.name,
                now()
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE nodes SET l_parent_id = nullif(?2, parent_id), l_name = nullif(?3, name) \
             WHERE ino = ?1",
            params![src_ino as i64, dst.parent_id, dst.name],
        )?;
    }
    let base = if dst_tmp { None } else { Some(b_rev) };
    // The source content becomes a new version of the target, tried again if it was refused
    // where it was.
    let updated = tx.execute(
        "UPDATE ops SET base_rev = ?2, remote_id = ?3, state = 'pending', attempts = 0, \
           last_error = NULL, not_before = 0 \
         WHERE ino = ?1 AND kind = 'upload'",
        params![src_ino as i64, base, aside],
    )?;
    if updated == 0 {
        let (path, md5, size) =
            content.ok_or_else(|| crate::Error::Other("rename-over: no content".into()))?;
        tx.execute(
            "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at, remote_id) \
             VALUES ('upload', ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![src_ino as i64, base, path, md5, size as i64, now(), aside],
        )?;
    }
    tx.execute(
        "UPDATE ops SET base_rev = ?2 WHERE ino = ?1 AND kind = 'meta'",
        params![src_ino as i64, base],
    )?;
    tx.execute(
        "UPDATE ops SET ino = ?1 WHERE ino = ?2",
        params![src_ino as i64, -(src_ino as i64)],
    )?;
    // A conflict of the target goes on with the source row; one between the two ends here, with
    // the version the user kept.
    tx.execute(
        "UPDATE conflicts SET state = 'resolved', \
           resolution = CASE WHEN copy_ino = ?1 THEN 'mine' ELSE 'server' END \
         WHERE state = 'open' AND ?1 IN (orig_ino, copy_ino) AND ?2 IN (orig_ino, copy_ino)",
        params![src_ino as i64, dst_ino as i64],
    )?;
    tx.execute(
        "UPDATE conflicts SET orig_ino = CASE WHEN orig_ino = ?2 THEN ?1 ELSE orig_ino END, \
           copy_ino = CASE WHEN copy_ino = ?2 THEN ?1 ELSE copy_ino END \
         WHERE ?2 IN (orig_ino, copy_ino)",
        params![src_ino as i64, dst_ino as i64],
    )?;
    Ok(obsolete)
}

/// Queues the deletion of an item of the server that no row stands for (in shared drive `drive`).
fn enqueue_trash_left(conn: &Connection, id: &str, rev: &str, drive: Option<&str>) -> Result<()> {
    conn.execute(
        "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at, remote_id, remote_drive) \
         VALUES ('trash', 0, ?1, '', '', 0, ?2, ?3, ?4)",
        params![rev, now(), id, drive],
    )?;
    Ok(())
}

pub(crate) fn node(tx: &rusqlite::Transaction<'_>, ino: u64) -> Result<Node> {
    tx.prepare_cached(&format!("SELECT {NODE_COLS} FROM nodes WHERE ino = ?1"))?
        .query_row(params![ino as i64], Node::from_row)
        .optional()?
        .ok_or_else(|| crate::Error::NotFound(format!("ino {ino}")))
}

pub(crate) fn untrash_local(tx: &rusqlite::Transaction<'_>, ino: u64) -> Result<()> {
    let seq = bump_seq(tx)?;
    tx.execute(
        "UPDATE nodes SET l_trashed = NULL, local_seq = ?2 WHERE ino = ?1",
        params![ino as i64, seq],
    )?;
    tx.execute(
        "UPDATE nodes SET trashed = 0 WHERE ino = ?1 AND id LIKE 'tmp-%'",
        params![ino as i64],
    )?;
    clean_if_synced(tx, ino)
}

pub(crate) fn set_local_content(
    tx: &rusqlite::Transaction<'_>,
    ino: u64,
    size: u64,
    md5: &str,
) -> Result<()> {
    let seq = bump_seq(tx)?;
    let id: String = tx.query_row(
        "SELECT id FROM nodes WHERE ino = ?1",
        params![ino as i64],
        |r| r.get(0),
    )?;
    if id.starts_with(TMP_ID_PREFIX) {
        tx.execute(
            "UPDATE nodes SET size = ?2, md5 = ?3, mtime = ?4, local_seq = ?5 WHERE ino = ?1",
            params![ino as i64, size as i64, md5, now(), seq],
        )?;
    } else {
        snapshot_base(tx, ino)?;
        tx.execute(
            "UPDATE nodes SET l_size = ?2, l_md5 = ?3, l_mtime = ?4, local_seq = ?5 WHERE ino = ?1",
            params![ino as i64, size as i64, md5, now(), seq],
        )?;
    }
    Ok(())
}

pub(crate) fn enqueue_upload(
    conn: &Connection,
    ino: u64,
    base_rev: Option<&str>,
    path: &str,
    md5: &str,
    size: u64,
) -> Result<Option<String>> {
    let existing: Option<(i64, String, String)> = conn
        .query_row(
            "SELECT id, path, state FROM ops WHERE ino = ?1 AND kind = 'upload' AND state IN ('pending', 'failed', 'refused') ORDER BY id DESC LIMIT 1",
            params![ino as i64],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((id, old_path, state)) = existing {
        if state == "refused" {
            // Refused by a shared drive (rights): the newer content waits with it.
            conn.execute(
                "UPDATE ops SET path = ?2, md5 = ?3, size = ?4 WHERE id = ?1",
                params![id, path, md5, size as i64],
            )?;
            return Ok(Some(old_path).filter(|p| p != path));
        }
        conn.execute(
            "UPDATE ops SET path = ?2, md5 = ?3, size = ?4, state = 'pending', attempts = 0, last_error = NULL, not_before = 0 WHERE id = ?1",
            params![id, path, md5, size as i64],
        )?;
        return Ok(Some(old_path).filter(|p| p != path));
    }
    // The If-Match of a server item is its base revision (last synced state).
    let base: Option<String> = match base_rev {
        None => None,
        Some(b) => Some(
            conn.query_row(
                "SELECT b_rev FROM nodes WHERE ino = ?1",
                params![ino as i64],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .unwrap_or_else(|| b.to_owned()),
        ),
    };
    conn.execute(
        "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) VALUES ('upload', ?1, ?2, ?3, ?4, ?5, ?6)",
        params![ino as i64, base, path, md5, size as i64, now()],
    )?;
    Ok(None)
}

pub(crate) fn enqueue_restore(conn: &Connection, ino: u64) -> Result<bool> {
    let n: i64 = conn.query_row(
        "SELECT count(*) FROM ops WHERE ino = ?1 AND kind = 'restore' AND state = 'pending'",
        params![ino as i64],
        |r| r.get(0),
    )?;
    if n > 0 {
        return Ok(false);
    }
    conn.execute(
        "INSERT INTO ops (kind, ino, path, md5, size, created_at) VALUES ('restore', ?1, '', '', 0, ?2)",
        params![ino as i64, now()],
    )?;
    Ok(true)
}

/// Current id of the item once known as `id`: `id` itself, or the id a folder took since
/// (`id_aliases`, followed through successive changes). A file system call reads the
/// parent's id, then writes with it: the engine may have replaced that id in between (a
/// folder created locally takes its server id), and an item written under the former id
/// would be orphaned (BUG-EDGE-8). To be called inside the write transaction.
pub(crate) fn live_id(conn: &Connection, id: &str) -> Result<String> {
    let mut cur = id.to_owned();
    // An id still in use is current (a server id seen again after its folder was recreated
    // as new keeps its own rows).
    let exists: bool = conn
        .prepare_cached("SELECT EXISTS (SELECT 1 FROM nodes WHERE id = ?1)")?
        .query_row(params![cur], |r| r.get(0))?;
    if exists {
        return Ok(cur);
    }
    // Bounded: a folder recreated as new and created again changes id twice; no cycle
    // is expected, never loop on one.
    for _ in 0..4 {
        let next: Option<String> = conn
            .prepare_cached("SELECT new_id FROM id_aliases WHERE old_id = ?1")?
            .query_row(params![cur], |r| r.get(0))
            .optional()?;
        match next {
            Some(n) if n != cur => cur = n,
            _ => break,
        }
    }
    Ok(cur)
}

/// Folder `ino` changes id from `old_id` to `new_id`: the former id is kept for [`live_id`]
/// (an hour: the file system calls that may still hold it last milliseconds). Files are not
/// parents: nothing kept for them.
pub(crate) fn record_alias(conn: &Connection, ino: u64, old_id: &str, new_id: &str) -> Result<()> {
    let is_dir: bool = conn
        .query_row(
            "SELECT kind = 'directory' FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(false);
    if !is_dir || old_id == new_id {
        return Ok(());
    }
    let at = now_f();
    conn.execute(
        "DELETE FROM id_aliases WHERE at < ?1 OR old_id = ?2",
        params![at - 3600.0, new_id],
    )?;
    conn.execute(
        "INSERT OR REPLACE INTO id_aliases (old_id, new_id, at) VALUES (?1, ?2, ?3)",
        params![old_id, new_id, at],
    )?;
    Ok(())
}

/// Feed (personal drive or shared drive) a new child of `parent_id` belongs to.
fn feed_of(conn: &Connection, parent_id: &str) -> Result<String> {
    Ok(conn
        .query_row(
            "SELECT feed FROM nodes WHERE id = ?1",
            params![parent_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| PERSONAL_FEED.to_owned()))
}

/// Increments `meta.local_seq` inside a transaction and returns the new value.
pub(crate) fn bump_seq(tx: &rusqlite::Transaction<'_>) -> Result<i64> {
    let v: String = tx.query_row(
        "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'local_seq' RETURNING value",
        [],
        |r| r.get(0),
    )?;
    Ok(v.parse().unwrap_or(0))
}

/// First local divergence of a clean node: the base is the current remote state.
pub(crate) fn snapshot_base(tx: &rusqlite::Transaction<'_>, ino: u64) -> Result<()> {
    tx.execute(
        "UPDATE nodes SET b_rev = rev, b_parent_id = parent_id, b_name = name, b_md5 = md5 \
         WHERE ino = ?1 AND b_rev IS NULL AND id NOT LIKE 'tmp-%'",
        params![ino as i64],
    )?;
    Ok(())
}

/// A node with no local override and no pending op is clean: base dropped.
pub(crate) fn clean_if_synced(tx: &rusqlite::Transaction<'_>, ino: u64) -> Result<()> {
    tx.execute(
        "UPDATE nodes SET b_rev = NULL, b_parent_id = NULL, b_name = NULL, b_md5 = NULL \
         WHERE ino = ?1 AND l_parent_id IS NULL AND l_name IS NULL AND l_md5 IS NULL \
           AND l_trashed IS NULL AND l_executable IS NULL \
           AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.ino = nodes.ino AND state IN ('pending', 'conflict'))",
        params![ino as i64],
    )?;
    Ok(())
}

/// `rm -r`: when directory `dir_id` is deleted locally, the held trash ops of its locally
/// deleted descendants are dropped (the directory's trash covers them). Their rows stay
/// `l_trashed` until the directory's trash is acknowledged. Not those moved into it here: the
/// server has them somewhere else.
fn collapse_children(tx: &rusqlite::Transaction<'_>, dir_id: &str) -> Result<usize> {
    let n = tx.execute(
        "WITH RECURSIVE d(id) AS ( \
           SELECT ?1 \
           UNION SELECT n.id FROM d CROSS JOIN nodes n ON n.vis_parent = d.id \
             WHERE n.kind = 'directory' AND n.l_trashed = 1 AND n.l_parent_id IS NULL) \
         DELETE FROM ops WHERE kind = 'trash' AND state = 'pending' AND remote_id IS NULL \
           AND ino IN (SELECT n.ino FROM d CROSS JOIN nodes n ON n.vis_parent = d.id \
                       WHERE n.l_trashed = 1 AND n.l_parent_id IS NULL)",
        params![dir_id],
    )?;
    if n > 0 {
        tracing::info!(
            dir = dir_id,
            collapsed = n,
            "rm -r: children trash ops collapsed into the directory's"
        );
    }
    Ok(n)
}

/// The folder `ino`, never sent, goes away. The items deleted from it whose content or deletion
/// is still to send would wait for it for ever: a server item goes back to its place on the
/// server, a new one to the folder above.
fn leave_folder(tx: &rusqlite::Transaction<'_>, ino: u64, id: &str) -> Result<()> {
    let seq = bump_seq(tx)?;
    tx.execute(
        "UPDATE nodes SET l_parent_id = NULL, l_name = NULL, local_seq = ?2 \
         WHERE l_parent_id = ?1 AND l_trashed = 1",
        params![id, seq],
    )?;
    tx.execute(
        "UPDATE nodes SET parent_id = (SELECT parent_id FROM nodes WHERE ino = ?2), local_seq = ?3 \
         WHERE parent_id = ?1 AND trashed = 1",
        params![id, ino as i64, seq],
    )?;
    Ok(())
}

/// True when the file `id` exists and has no local change (no base snapshot, no local
/// content, no op waiting): a server change can be held back for it.
fn node_is_clean(tx: &rusqlite::Transaction<'_>, id: &str) -> Result<bool> {
    Ok(tx
        .query_row(
            "SELECT b_rev IS NULL AND l_md5 IS NULL AND l_size IS NULL \
               AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.ino = nodes.ino AND state != 'failed') \
             FROM nodes WHERE id = ?1 AND kind = 'file'",
            params![id],
            |r| r.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false))
}

/// Current remote revision of node `id`.
fn node_rev(tx: &rusqlite::Transaction<'_>, id: &str) -> Result<Option<String>> {
    Ok(tx
        .query_row("SELECT rev FROM nodes WHERE id = ?1", params![id], |r| {
            r.get(0)
        })
        .optional()?)
}

/// Applies changes-feed rows to the remote columns (inside `tx`; the caller moves the feed
/// position). A change to a file in `locked` that has no local edit is held back in
/// `held_changes` instead. With `defer`, the deletions reported by a shared drive's feed are
/// recorded in `deferred_deletes` ([`Store::apply_deferred_deletes`] applies them after every
/// feed of the round). A directory that arrives through another feed than its row's takes its
/// descendants along (their feed follows: routes and rights of the right drive). Returns the
/// stats, the cache files made obsolete and the inodes of the dropped rows.
fn apply_changes(
    tx: &rusqlite::Transaction<'_>,
    feed: &str,
    changes: &[&Change],
    locked: &std::collections::HashSet<String>,
    defer: bool,
) -> Result<(ApplyStats, Vec<String>, Vec<u64>)> {
    let is_drive = crate::drive_of(feed).is_some();
    let defer = defer && is_drive;
    let mut seq: i64 = {
        let v: String =
            tx.query_row("SELECT value FROM meta WHERE key = 'local_seq'", [], |r| {
                r.get(0)
            })?;
        v.parse().unwrap_or(0)
    };
    let mut stats = ApplyStats::default();
    let mut obsolete = Vec::new();
    let mut gone_inos: Vec<u64> = Vec::new();
    // Directories whose row came from another feed: their descendants follow.
    let mut refeed: Vec<String> = Vec::new();
    {
        let mut upsert = tx.prepare_cached(
            "INSERT INTO nodes (id, parent_id, name, kind, size, md5, mime, executable, rev, \
                                mtime, trashed, remote_seq, local_seq, feed) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) \
             ON CONFLICT (id) DO UPDATE SET \
               parent_id = excluded.parent_id, name = excluded.name, kind = excluded.kind, \
               size = excluded.size, md5 = excluded.md5, mime = excluded.mime, \
               executable = excluded.executable, rev = excluded.rev, mtime = excluded.mtime, \
               trashed = excluded.trashed, remote_seq = excluded.remote_seq, \
               local_seq = excluded.local_seq, feed = excluded.feed \
             WHERE nodes.rev IS NOT excluded.rev OR nodes.feed IS NOT excluded.feed",
        )?;
        // A clean node is dropped; a node with local changes is kept as "gone on the
        // server" (remote trashed, empty rev): the planner restores it with the local data.
        // (A shared drive feed reports every change of the owner outside the drive as a
        // deletion: only rows of this feed are concerned.)
        let mut delete = tx.prepare_cached(
            "DELETE FROM nodes WHERE id = ?1 AND feed = ?2 AND b_rev IS NULL \
             AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.ino = nodes.ino AND state != 'failed') \
             RETURNING ino",
        )?;
        let mut gone = tx.prepare_cached(
            "UPDATE nodes SET trashed = 1, rev = '', local_seq = ?2 WHERE id = ?1 AND feed = ?3",
        )?;
        // Root of a shared drive: shown under the local "Drives partagés" folder.
        let drive_root: Option<String> = match crate::drive_of(feed) {
            Some(sid) => tx
                .query_row(
                    "SELECT root_id FROM shares WHERE sharing_id = ?1",
                    params![sid],
                    |r| r.get(0),
                )
                .optional()?,
            None => None,
        };
        let mut del_cache = tx.prepare_cached("DELETE FROM cache WHERE id = ?1 RETURNING path")?;
        let mut meta_put = tx.prepare_cached(
            "INSERT INTO file_meta (id, favorite, refs) VALUES (?1, ?2, ?3) \
             ON CONFLICT (id) DO UPDATE SET favorite = excluded.favorite, refs = excluded.refs",
        )?;
        let mut meta_del = tx.prepare_cached("DELETE FROM file_meta WHERE id = ?1")?;
        let any_held: bool =
            tx.query_row("SELECT EXISTS (SELECT 1 FROM held_changes)", [], |r| {
                r.get(0)
            })?;
        let mut hold = tx.prepare_cached(
            "INSERT INTO held_changes (id, feed, rev, change, held_at) VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT (id) DO UPDATE SET feed = excluded.feed, rev = excluded.rev, \
               change = excluded.change, held_at = excluded.held_at",
        )?;
        let mut defer_st = tx.prepare_cached(
            "INSERT OR REPLACE INTO deferred_deletes (id, feed, seq) VALUES (?1, ?2, ?3)",
        )?;
        let any_deferred: bool =
            tx.query_row("SELECT EXISTS (SELECT 1 FROM deferred_deletes)", [], |r| {
                r.get(0)
            })?;
        let mut undefer = tx.prepare_cached("DELETE FROM deferred_deletes WHERE id = ?1")?;
        let mut old_feed = tx.prepare_cached("SELECT feed, kind FROM nodes WHERE id = ?1")?;
        for &change in changes {
            stats.changes += 1;
            if !locked.is_empty() && locked.contains(&change.id) && node_is_clean(tx, &change.id)? {
                let rev = change
                    .doc
                    .as_ref()
                    .map(|d| d.rev.clone())
                    .unwrap_or_default();
                let deleted = change.is_deleted();
                if deleted || node_rev(tx, &change.id)?.as_deref() != Some(rev.as_str()) {
                    tracing::info!(id = %change.id, rev, "server change held back: file open in the editor");
                    hold.execute(params![
                        change.id,
                        feed,
                        if deleted { "" } else { rev.as_str() },
                        serde_json::to_string(change)?,
                        now_f()
                    ])?;
                    stats.held += 1;
                    continue;
                }
            }
            if any_held {
                // Applied while an older change is held (the file got a local edit
                // meanwhile): the held one is obsolete.
                tx.execute("DELETE FROM held_changes WHERE id = ?1", params![change.id])?;
            }
            if change.is_deleted() {
                if change.id == ROOT_DIR_ID {
                    continue; // never drop the root
                }
                if defer {
                    defer_st.execute(params![change.id, feed, change.seq])?;
                    continue;
                }
                // The root of a drive nested in this one left it (moved out by its owner):
                // the drive takes its subtree back (P50).
                if let Some(sid) = crate::nested::nested_root_of(tx, &change.id, feed)? {
                    seq += 1;
                    crate::nested::hand_over(tx, &sid, feed, seq)?;
                    continue;
                }
                let dropped: Vec<i64> =
                    if is_drive && crate::replicated_fs::in_system_trash(tx, &change.id)? {
                        Vec::new()
                    } else {
                        delete
                            .query_map(params![change.id, feed], |r| r.get(0))?
                            .collect::<rusqlite::Result<_>>()?
                    };
                let n = dropped.len() as u64;
                gone_inos.extend(dropped.into_iter().map(|i| i as u64));
                if n == 0 {
                    seq += 1;
                    gone.execute(params![change.id, seq, feed])?;
                    continue;
                }
                stats.deletes += n;
                let paths: Vec<String> = del_cache
                    .query_map(params![change.id], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                obsolete.extend(paths);
                continue;
            }
            let Some(doc) = change.doc.as_ref() else {
                continue;
            };
            if any_deferred {
                // Still (or again) somewhere we can see: not a deletion.
                undefer.execute(params![change.id])?;
            }
            if is_drive {
                let old: Option<(String, String)> = old_feed
                    .query_row(params![change.id], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;
                if let Some((f, kind)) = old
                    && f != feed
                    && kind == "directory"
                {
                    refeed.push(change.id.clone());
                }
            }
            seq += 1;
            let n = if drive_root.as_deref() == Some(change.id.as_str()) {
                let mut d = doc.clone();
                d.dir_id = Some(crate::SHARED_DRIVES_DIR_ID.to_owned());
                d.trashed = false;
                d.path = None;
                // Its local name is the drive's (made unique by the discovery), not the name
                // of the root folder on the owner's side.
                let local: Option<String> = tx
                    .query_row(
                        "SELECT name FROM nodes WHERE id = ?1",
                        params![change.id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(name) = local.filter(|n| !n.is_empty()) {
                    d.name = Some(name);
                }
                upsert_doc(&mut upsert, change, &d, seq, feed)?
            } else {
                upsert_doc(&mut upsert, change, doc, seq, feed)?
            };
            if n == 1 {
                stats.upserts += 1
            } else {
                stats.unchanged += 1
            }
            // Always written (also for an unchanged revision: the feeds read again after the
            // v4 migration fill the table).
            let refs = doc.referenced_by.as_ref().filter(|r| !r.is_empty());
            if doc.is_favorite() || refs.is_some() {
                let refs = refs.map(serde_json::to_string).transpose()?;
                meta_put.execute(params![change.id, doc.is_favorite(), refs])?;
            } else {
                meta_del.execute(params![change.id])?;
            }
        }
    }
    for id in refeed {
        // Descendants on the server side (and items created locally inside): same drive.
        let n = tx.execute(
            "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT n.id FROM d CROSS JOIN nodes n \
               ON n.parent_id = d.id WHERE n.kind = 'directory') \
             UPDATE nodes SET feed = ?2 WHERE parent_id IN (SELECT id FROM d) AND feed != ?2 \
               AND feed != 'local'",
            params![id, feed],
        )?;
        if n > 0 {
            tracing::info!(dir = %id, feed, rows = n, "folder moved to another drive: its content follows");
        }
    }
    tx.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'local_seq'",
        params![seq.to_string()],
    )?;
    Ok((stats, obsolete, gone_inos))
}

/// Shows the content of the platform's "Partages reçus" folder (received folder and file
/// sharings, pending invitations) at the root of the mount, the folder itself being hidden
/// (Ben, 2026-12-15, 2.3): the server parent of these rows is recorded as the root, like the
/// root of a shared drive is recorded under "Drives partagés". A local rename or move then
/// sends the real root as `dir_id`, which only takes the item out of the technical folder.
/// An item whose name is already taken at the root stays in the folder (which then shows).
fn fold_shared_with_me(conn: &Connection) -> rusqlite::Result<usize> {
    conn.execute(
        "UPDATE nodes SET parent_id = ?1, \
           b_parent_id = CASE WHEN b_parent_id = ?2 THEN ?1 ELSE b_parent_id END \
         WHERE parent_id = ?2 AND feed = ?3 \
           AND NOT EXISTS (SELECT 1 FROM nodes r WHERE r.vis_parent = ?1 \
             AND r.vis_name = nodes.vis_name AND coalesce(r.l_trashed, r.trashed) = 0 \
             AND r.id != nodes.id)",
        params![ROOT_DIR_ID, crate::SHARED_WITH_ME_DIR_ID, PERSONAL_FEED],
    )
}

fn upsert_doc(
    st: &mut rusqlite::CachedStatement<'_>,
    change: &Change,
    doc: &crate::model::FileDoc,
    seq: i64,
    feed: &str,
) -> Result<usize> {
    let kind = if doc.is_dir() { "directory" } else { "file" };
    let parent = if change.id == ROOT_DIR_ID {
        None
    } else {
        doc.dir_id.as_deref()
    };
    let mtime = doc
        .updated_at
        .as_deref()
        .and_then(parse_rfc3339)
        .unwrap_or(0);
    Ok(st.execute(params![
        change.id,
        parent,
        doc.name.as_deref().unwrap_or(""),
        kind,
        doc.size.unwrap_or(0) as i64,
        doc.md5sum,
        doc.mime,
        doc.executable,
        doc.rev,
        mtime,
        doc.is_in_trash(),
        change.seq,
        seq,
        feed,
    ])?)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn page(json: &str) -> ChangesPage {
        serde_json::from_str(json).unwrap()
    }

    pub(crate) fn file(id: &str, rev: &str, dir: &str, name: &str, seq: &str) -> String {
        file_md5(id, rev, dir, name, seq, "x")
    }
    pub(crate) fn file_md5(
        id: &str,
        rev: &str,
        dir: &str,
        name: &str,
        seq: &str,
        md5: &str,
    ) -> String {
        format!(
            r#"{{"id":"{id}","seq":"{seq}","doc":{{"_id":"{id}","_rev":"{rev}","type":"file",
            "name":"{name}","dir_id":"{dir}","size":"3","md5sum":"{md5}","trashed":false}}}}"#
        )
    }
    pub(crate) fn dir(
        id: &str,
        rev: &str,
        parent: &str,
        name: &str,
        path: &str,
        seq: &str,
    ) -> String {
        format!(
            r#"{{"id":"{id}","seq":"{seq}","doc":{{"_id":"{id}","_rev":"{rev}","type":"directory",
            "name":"{name}","dir_id":"{parent}","path":"{path}"}}}}"#
        )
    }

    /// 2.3 / 2.4: "Partages reçus" is hidden, its content shown at the root (unless the name is
    /// taken there); the "<drive>.url" shortcut of a shared drive we are a member of is hidden.
    #[test]
    fn shared_with_me_folded_and_drive_shortcut_hidden() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let swm = crate::SHARED_WITH_ME_DIR_ID;
        let shortcut = |id: &str, name: &str, seq: &str| {
            format!(
                r#"{{"id":"{id}","seq":"{seq}","doc":{{"_id":"{id}","_rev":"1-u","type":"file",
                "name":"{name}","dir_id":"{ROOT_DIR_ID}","size":"60","md5sum":"m",
                "mime":"application/internet-shortcut","trashed":false}}}}"#
            )
        };
        let p = page(&format!(
            r#"{{"last_seq":"12-a","pending":0,"results":[{},{},{},{},{},{},{}]}}"#,
            dir(
                swm,
                "1-s",
                ROOT_DIR_ID,
                "Partages reçus",
                "/Partages reçus",
                "6-a"
            ),
            dir(
                "sh1",
                "1-p",
                swm,
                "Projet partagé",
                "/Partages reçus/Projet partagé",
                "7-a"
            ),
            file("sf1", "1-x", "sh1", "Lisez-moi.txt", "8-a"),
            // Same name as an item of the root: stays in "Partages reçus".
            dir("sh2", "1-q", swm, "Docs", "/Partages reçus/Docs", "9-a"),
            shortcut("u1", "Drive Équipe.url", "10-a"),
            shortcut("u2", "Drive -Projets- Q1.url", "11-a"),
            shortcut("u3", "Invitation.url", "12-a"),
        ));
        s.apply_page("personal", &p).unwrap();
        let names = |s: &Store, id: &str| -> Vec<String> {
            s.children(id)
                .unwrap()
                .into_iter()
                .map(|n| n.name)
                .collect()
        };
        // Not a member of any drive yet: every shortcut shows.
        assert_eq!(
            names(&s, ROOT_DIR_ID),
            vec![
                "Docs",
                "Drive -Projets- Q1.url",
                "Drive Équipe.url",
                "Invitation.url",
                "Partages reçus",
                "Projet partagé"
            ]
        );
        assert_eq!(names(&s, swm), vec!["Docs"]);
        let sh1 = s
            .resolve("/Projet partagé")
            .unwrap()
            .expect("folded at the root");
        assert_eq!(sh1.parent_id.as_deref(), Some(ROOT_DIR_ID));
        assert!(
            s.resolve("/Projet partagé/Lisez-moi.txt")
                .unwrap()
                .is_some()
        );
        assert_eq!(s.path_of(&sh1).unwrap(), "/Projet partagé");
        // Member of the drives (names as in the sharing; the platform replaces `<>:"/\|?*`).
        for (sid, name) in [("drv1", "Drive Équipe"), ("drv2", "Drive /Projets? Q1")] {
            s.upsert_share(&Share {
                sharing_id: sid.into(),
                kind: "drive".into(),
                root_id: format!("{sid}-root"),
                name: name.into(),
                read_only: false,
                owner: None,
                instance: None,
            })
            .unwrap();
        }
        assert!(s.child(ROOT_DIR_ID, "Drive Équipe.url").unwrap().is_none());
        assert!(s.resolve("/Drive -Projets- Q1.url").unwrap().is_none());
        assert!(
            s.resolve("/Invitation.url").unwrap().is_some(),
            "other shortcuts stay"
        );
        // The clashing item leaves the root: "Docs" is folded, "Partages reçus" disappears.
        let docs = s.resolve("/Docs").unwrap().unwrap();
        s.local_move(docs.ino, ROOT_DIR_ID, "Docs perso").unwrap();
        let again = page(&format!(
            r#"{{"last_seq":"13-a","pending":0,"results":[{}]}}"#,
            dir("sh2", "2-q", swm, "Docs", "/Partages reçus/Docs", "13-a"),
        ));
        s.apply_page("personal", &again).unwrap();
        assert_eq!(
            names(&s, ROOT_DIR_ID),
            vec!["Docs", "Docs perso", "Invitation.url", "Projet partagé"]
        );
        assert!(s.child(ROOT_DIR_ID, "Partages reçus").unwrap().is_none());
        assert_eq!(s.tree_stats().unwrap().visible_dirs, 3);
        // A new change of a folded share keeps it at the root.
        let upd = page(&format!(
            r#"{{"last_seq":"14-a","pending":0,"results":[{}]}}"#,
            dir(
                "sh1",
                "2-p",
                swm,
                "Projet partagé",
                "/Partages reçus/Projet partagé",
                "14-a"
            ),
        ));
        s.apply_page("personal", &upd).unwrap();
        assert!(s.resolve("/Projet partagé").unwrap().is_some());
        // A local rename of a folded share is a plain rename at the root (sent with the real
        // root as dir_id, which takes it out of the technical folder on the server).
        let sh1 = s.resolve("/Projet partagé").unwrap().unwrap();
        s.local_move(sh1.ino, ROOT_DIR_ID, "Projet").unwrap();
        let n = s.node_by_ino(sh1.ino).unwrap().unwrap();
        assert_eq!(n.parent_id.as_deref(), Some(ROOT_DIR_ID));
        assert!(s.resolve("/Projet/Lisez-moi.txt").unwrap().is_some());
    }

    /// Databases written before 2.3 are folded when opened.
    #[test]
    fn shared_with_me_folded_on_open() {
        let tmp = std::env::temp_dir().join(format!("tdesk-swm-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let path = tmp.join("store.db");
        {
            let mut s = Store::open(&path).unwrap();
            initial(&mut s);
            let swm = crate::SHARED_WITH_ME_DIR_ID;
            let p = page(&format!(
                r#"{{"last_seq":"7-a","pending":0,"results":[{},{}]}}"#,
                dir(
                    swm,
                    "1-s",
                    ROOT_DIR_ID,
                    "Partages reçus",
                    "/Partages reçus",
                    "6-a"
                ),
                dir(
                    "sh1",
                    "1-p",
                    swm,
                    "Projet partagé",
                    "/Partages reçus/Projet partagé",
                    "7-a"
                ),
            ));
            s.apply_page("personal", &p).unwrap();
            // As an older version left it.
            s.conn
                .execute(
                    "UPDATE nodes SET parent_id = ?1 WHERE id = 'sh1'",
                    params![swm],
                )
                .unwrap();
            assert!(
                s.resolve("/Partages reçus/Projet partagé")
                    .unwrap()
                    .is_some()
            );
        }
        let s = Store::open(&path).unwrap();
        assert!(s.resolve("/Projet partagé").unwrap().is_some());
        assert!(s.resolve("/Partages reçus").unwrap().is_none());
        drop(s); // Windows: an open database cannot be deleted
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    pub(crate) fn initial(store: &mut Store) {
        let p = page(&format!(
            r#"{{"last_seq":"5-a","pending":0,"results":[{},{},{},{}]}}"#,
            r#"{"id":"io.cozy.files.root-dir","seq":"1-a","doc":{"_id":"io.cozy.files.root-dir","_rev":"1-r","type":"directory","path":"/"}}"#,
            dir(
                "io.cozy.files.trash-dir",
                "1-t",
                ROOT_DIR_ID,
                ".cozy_trash",
                "/.cozy_trash",
                "2-a"
            ),
            dir("d1", "1-d", ROOT_DIR_ID, "Docs", "/Docs", "3-a"),
            file("f1", "1-f", "d1", "a.txt", "4-a"),
        ));
        store.apply_page("personal", &p).unwrap();
    }

    pub(crate) fn doc(json: &str) -> crate::model::FileDoc {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn wal_and_root() {
        let dir = std::env::temp_dir().join(format!("twake-store-test-{}", std::process::id()));
        let store = Store::open(&dir.join("t.db")).unwrap();
        assert_eq!(store.journal_mode().unwrap(), "wal");
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        let root = store.node_by_ino(1).unwrap().unwrap();
        assert_eq!(root.id, ROOT_DIR_ID);
        std::fs::remove_dir_all(dir).ok();
    }

    /// Regression test for BUG-EDGE-7: a transaction that reads, then writes after another
    /// connection (FUSE thread vs engine) committed, must wait for the lock, not fail.
    #[test]
    fn concurrent_write_transactions_wait_instead_of_busy() {
        let dir = std::env::temp_dir().join(format!("twake-store-busy-{}", std::process::id()));
        let path = dir.join("t.db");
        let mut a = Store::open(&path).unwrap();
        let b = Store::open(&path).unwrap();
        let tx = a.conn.transaction().unwrap();
        let _: i64 = tx
            .query_row("SELECT count(*) FROM nodes", [], |r| r.get(0))
            .unwrap();
        let other = std::thread::spawn(move || {
            b.conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('t', 'b')",
                [],
            )
        });
        std::thread::sleep(std::time::Duration::from_millis(200));
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('t', 'a')",
            [],
        )
        .expect("write after a concurrent writer: must not be SQLITE_BUSY");
        tx.commit().unwrap();
        other
            .join()
            .unwrap()
            .expect("the other writer waits for the lock");
        let v: String = a
            .conn
            .query_row("SELECT value FROM meta WHERE key = 't'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, "b", "the other writer ran after our commit");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn migrates_a_v2_database() {
        let dir = std::env::temp_dir().join(format!("twake-store-mig-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("v2.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta VALUES ('schema_version', '2'), ('local_seq', '3');
                 CREATE TABLE nodes (ino INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
                   parent_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
                   md5 TEXT, mime TEXT, executable INTEGER NOT NULL DEFAULT 0, rev TEXT NOT NULL,
                   mtime INTEGER NOT NULL DEFAULT 0, trashed INTEGER NOT NULL DEFAULT 0, remote_seq TEXT,
                   local_seq INTEGER NOT NULL, feed TEXT NOT NULL DEFAULT 'personal');
                 CREATE INDEX nodes_parent_name ON nodes (parent_id, name);
                 INSERT INTO nodes (ino, id, parent_id, name, kind, rev, local_seq)
                   VALUES (1, 'io.cozy.files.root-dir', NULL, '', 'directory', '1-r', 0),
                          (2, 'f1', 'io.cozy.files.root-dir', 'a.txt', 'file', '1-f', 1);
                 CREATE TABLE ops (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, ino INTEGER NOT NULL,
                   base_rev TEXT, path TEXT NOT NULL, md5 TEXT NOT NULL, size INTEGER NOT NULL,
                   state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
                   last_error TEXT, created_at INTEGER NOT NULL, remote_id TEXT);
                 INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at)
                   VALUES ('move', 2, '1-f', '', '', 0, 0);
                 CREATE TABLE feeds (feed TEXT PRIMARY KEY, last_seq TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 INSERT INTO feeds VALUES ('personal', '42-x', 0);",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        // v4: the feeds are read again from the start to fill `file_meta`.
        assert_eq!(s.last_seq("personal").unwrap().as_deref(), Some("0"));
        let n = s.resolve("/a.txt").unwrap().unwrap();
        assert!(n.base.is_none() && !n.pinned);
        assert_eq!(s.ops(true).unwrap()[0].not_before, 0.0);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn ingest_tree_and_feed_position() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        assert_eq!(s.last_seq("personal").unwrap().as_deref(), Some("5-a"));
        // The root keeps inode 1 after its doc is ingested.
        assert_eq!(s.node_by_id(ROOT_DIR_ID).unwrap().unwrap().ino, 1);
        let names: Vec<_> = s
            .children(ROOT_DIR_ID)
            .unwrap()
            .into_iter()
            .map(|n| n.name)
            .collect();
        assert_eq!(names, vec!["Docs"]); // trash dir hidden
        let f = s.resolve("/Docs/a.txt").unwrap().unwrap();
        assert_eq!(f.size, 3);
        assert_eq!(s.path_of(&f).unwrap(), "/Docs/a.txt");
        let st = s.tree_stats().unwrap();
        assert_eq!((st.visible_dirs, st.visible_files), (1, 1));
    }

    #[test]
    fn rename_and_move_keep_identity() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let before = s.node_by_id("f1").unwrap().unwrap();
        let seq_before = s.local_seq().unwrap();
        let p = page(&format!(
            r#"{{"last_seq":"6-a","results":[{}]}}"#,
            file("f1", "2-f", ROOT_DIR_ID, "b.txt", "6-a")
        ));
        let (stats, _) = s.apply_page("personal", &p).unwrap();
        assert_eq!(stats.upserts, 1);
        let after = s.node_by_id("f1").unwrap().unwrap();
        assert_eq!(after.ino, before.ino, "inode must survive a rename/move");
        assert!(after.local_seq > seq_before);
        assert!(s.resolve("/Docs/a.txt").unwrap().is_none());
        assert!(s.resolve("/b.txt").unwrap().is_some());
        // Changed since the previous local_seq: exactly f1.
        let ch = s.changed_since(seq_before).unwrap();
        assert_eq!(ch.len(), 1);
        assert_eq!(ch[0].id, "f1");
    }

    #[test]
    fn same_rev_is_a_noop() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let seq = s.node_by_id("f1").unwrap().unwrap().local_seq;
        let p = page(&format!(
            r#"{{"last_seq":"7-a","results":[{}]}}"#,
            file("f1", "1-f", "d1", "a.txt", "4-a")
        ));
        let (stats, _) = s.apply_page("personal", &p).unwrap();
        assert_eq!((stats.upserts, stats.unchanged), (0, 1));
        assert_eq!(s.node_by_id("f1").unwrap().unwrap().local_seq, seq);
        assert_eq!(s.last_seq("personal").unwrap().as_deref(), Some("7-a"));
    }

    #[test]
    fn trash_and_delete() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.cache_put(&CacheEntry {
            id: "f1".into(),
            rev: "1-f".into(),
            md5: "x".into(),
            size: 3,
            path: "/c/f1".into(),
        })
        .unwrap();
        // Trashed directory: moved under the trash dir, path below /.cozy_trash.
        let p = page(&format!(
            r#"{{"last_seq":"8-a","results":[{}]}}"#,
            dir(
                "d1",
                "2-d",
                TRASH_DIR_ID,
                "Docs",
                "/.cozy_trash/Docs",
                "8-a"
            )
        ));
        s.apply_page("personal", &p).unwrap();
        assert!(s.resolve("/Docs").unwrap().is_none());
        assert_eq!(
            s.tree_stats().unwrap().visible_files,
            0,
            "children of a trashed dir are hidden"
        );
        // Hard delete (trash emptied).
        let p = page(
            r#"{"last_seq":"9-a","results":[
            {"id":"f1","seq":"9-a","deleted":true,"doc":{"_id":"f1","_rev":"2-f","_deleted":true}}]}"#,
        );
        let (stats, obsolete) = s.apply_page("personal", &p).unwrap();
        assert_eq!(stats.deletes, 1);
        assert_eq!(obsolete, vec!["/c/f1".to_string()]);
        assert!(s.node_by_id("f1").unwrap().is_none());
        assert!(s.cache_get("f1").unwrap().is_none());
    }

    #[test]
    fn hard_delete_of_a_dirty_node_keeps_it() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.set_local_content(f.ino, 5, "m5").unwrap();
        s.enqueue_upload(f.ino, Some("1-f"), "/p/1", "m5", 5)
            .unwrap();
        let p = page(
            r#"{"last_seq":"9-a","results":[
            {"id":"f1","seq":"9-a","deleted":true,"doc":{"_id":"f1","_rev":"2-f","_deleted":true}}]}"#,
        );
        let (stats, _) = s.apply_page("personal", &p).unwrap();
        assert_eq!(stats.deletes, 0);
        let n = s.node_by_ino(f.ino).unwrap().unwrap();
        assert!(n.remote.trashed && n.rev.is_empty() && n.local_content);
    }

    #[test]
    fn local_create_queue_and_adopt() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let n = s.create_local_file("d1", "new.txt").unwrap();
        assert!(n.id.starts_with(TMP_ID_PREFIX));
        assert_eq!(s.resolve("/Docs/new.txt").unwrap().unwrap().ino, n.ino);
        s.set_local_content(n.ino, 5, "m1").unwrap();
        assert_eq!(
            s.enqueue_upload(n.ino, None, "/w/1", "m1", 5).unwrap(),
            None
        );
        // A second save before the upload merges into the same op.
        s.set_local_content(n.ino, 6, "m2").unwrap();
        assert_eq!(
            s.enqueue_upload(n.ino, None, "/w/2", "m2", 6)
                .unwrap()
                .as_deref(),
            Some("/w/1")
        );
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!((ops[0].path.as_str(), ops[0].size), ("/w/2", 6));
        // Upload done: the server id replaces the tmp id, the inode stays.
        s.op_done(ops[0].id).unwrap();
        s.adopt_remote(
            n.ino,
            &doc(r#"{"_id":"srv1","_rev":"1-s","type":"file","name":"new.txt","dir_id":"d1","size":"6","md5sum":"m2"}"#),
        )
        .unwrap();
        let a = s.node_by_ino(n.ino).unwrap().unwrap();
        assert_eq!((a.id.as_str(), a.rev.as_str()), ("srv1", "1-s"));
        assert!(
            a.base.is_none() && !a.local_content,
            "clean after adoption: {a:?}"
        );
        assert!(s.ops(true).unwrap().is_empty());
        // The feed echo of our own upload is a no-op.
        let p = page(
            r#"{"last_seq":"10-a","results":[{"id":"srv1","seq":"10-a","doc":
            {"_id":"srv1","_rev":"1-s","type":"file","name":"new.txt","dir_id":"d1","size":"6","md5sum":"m2"}}]}"#,
        );
        let (st, _) = s.apply_page("personal", &p).unwrap();
        assert_eq!(st.unchanged, 1);
    }

    /// Regression test for BUG-EDGE-8 (EDGE-TR-02): the file system reads the parent's id,
    /// the engine replaces it (folder created on the server: temporary id -> server id) from
    /// another connection, then the file system writes with the former id. The new item must
    /// land in the folder (before the fix: orphaned under the former id, invisible in the
    /// mount, its upload deferred forever, `pending_ops` stuck at 1).
    #[test]
    fn creation_with_the_former_id_of_its_folder_lands_in_the_folder() {
        let dir = std::env::temp_dir().join(format!("twake-store-alias-{}", std::process::id()));
        let path = dir.join("t.db");
        let mut fs = Store::open(&path).unwrap();
        let mut engine = Store::open(&path).unwrap();
        initial(&mut fs);
        let d = fs.create_local_dir("d1", "beaucoup").unwrap();
        let stale = d.id.clone();
        // The engine: mkdir sent, the folder takes its server id.
        engine
            .adopt_remote(
                d.ino,
                &doc(r#"{"_id":"srvd","_rev":"1-d","type":"directory","name":"beaucoup","dir_id":"d1"}"#),
            )
            .unwrap();
        // The file system, with the id it read just before.
        let f = fs.create_local_file(&stale, "f0917.txt").unwrap();
        assert_eq!(f.parent_id.as_deref(), Some("srvd"), "{f:?}");
        let sub = fs.create_local_dir(&stale, "sous").unwrap();
        assert_eq!(sub.parent_id.as_deref(), Some("srvd"));
        let g = fs.create_local_file("d1", "g.txt").unwrap();
        fs.local_move(g.ino, &stale, "g.txt").unwrap();
        let listed = |id: &str| -> Vec<String> {
            fs.children(id)
                .unwrap()
                .into_iter()
                .map(|n| n.name)
                .collect()
        };
        assert_eq!(listed(&stale), listed("srvd"), "readdir with the former id");
        let names: Vec<String> = fs
            .children("srvd")
            .unwrap()
            .into_iter()
            .map(|n| n.name)
            .collect();
        assert_eq!(names, ["f0917.txt", "g.txt", "sous"]);
        assert_eq!(
            fs.lookup_child(&stale, "f0917.txt").unwrap().map(|n| n.ino),
            Some(f.ino)
        );
        assert_eq!(
            fs.resolve("/Docs/beaucoup/f0917.txt")
                .unwrap()
                .map(|n| n.ino),
            Some(f.ino)
        );
        // Nothing left under the former id.
        let orphans: i64 = fs
            .conn
            .query_row(
                "SELECT count(*) FROM nodes WHERE parent_id = ?1 OR l_parent_id = ?1",
                params![stale],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0);
        drop((fs, engine));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn three_states_local_edit_then_remote_rename() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        // Local edit: base snapshot, local content visible, remote untouched.
        s.set_local_content(f.ino, 9, "m9").unwrap();
        let n = s.node_by_ino(f.ino).unwrap().unwrap();
        assert_eq!(n.base.as_ref().unwrap().rev, "1-f");
        assert_eq!((n.size, n.md5.as_deref()), (9, Some("m9")));
        assert_eq!(n.remote.md5.as_deref(), Some("x"));
        // Remote rename ingested: remote columns change, the local edit stays visible.
        let p = page(&format!(
            r#"{{"last_seq":"6-a","results":[{}]}}"#,
            file("f1", "2-f", "d1", "renamed.txt", "6-a")
        ));
        s.apply_page("personal", &p).unwrap();
        let n = s.resolve("/Docs/renamed.txt").unwrap().unwrap();
        assert_eq!((n.ino, n.md5.as_deref()), (f.ino, Some("m9")));
        assert_eq!(n.base.as_ref().unwrap().rev, "1-f");
        assert_eq!(n.rev, "2-f");
    }

    #[test]
    fn cache_validity_follows_remote_md5() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        assert!(s.cache_valid_for(&f).unwrap().is_none());
        s.cache_put(&CacheEntry {
            id: "f1".into(),
            rev: "1-f".into(),
            md5: "x".into(),
            size: 3,
            path: "/c/1".into(),
        })
        .unwrap();
        assert!(s.cache_valid_for(&f).unwrap().is_some());
        let mut changed = f.clone();
        changed.remote.md5 = Some("y".into());
        assert!(s.cache_valid_for(&changed).unwrap().is_none());
    }

    #[test]
    fn local_tree_ops_queue() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        // mkdir (tmp id) with a file created inside, then the dir is renamed: no move op.
        let d = s.create_local_dir("d1", "Sub").unwrap();
        let f = s.create_local_file(&d.id, "x.txt").unwrap();
        s.local_move(d.ino, "d1", "Sub2").unwrap();
        assert!(s.resolve("/Docs/Sub2/x.txt").unwrap().is_some());
        let kinds: Vec<_> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, vec!["mkdir"]);
        // Renaming a server item twice keeps one move op with the original base rev.
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f1.ino, d.id.as_str(), "a2.txt").unwrap();
        s.local_move(f1.ino, d.id.as_str(), "a3.txt").unwrap();
        let moves: Vec<_> = s
            .ops(true)
            .unwrap()
            .into_iter()
            .filter(|o| o.kind == "move")
            .collect();
        assert_eq!(moves.len(), 1);
        assert_eq!(moves[0].base_rev.as_deref(), Some("1-f"));
        assert!(s.resolve("/Docs/Sub2/a3.txt").unwrap().is_some());
        // Server id assigned to the dir: children follow (plain and local parents).
        s.adopt_remote(
            d.ino,
            &doc(r#"{"_id":"srvd","_rev":"1-d","type":"directory","name":"Sub2","dir_id":"d1"}"#),
        )
        .unwrap();
        assert_eq!(
            s.node_by_ino(f.ino).unwrap().unwrap().parent_id.as_deref(),
            Some("srvd")
        );
        assert_eq!(
            s.node_by_ino(f1.ino).unwrap().unwrap().parent_id.as_deref(),
            Some("srvd")
        );
        // Move done on the server: the rev changes, other pending ops of f1 are rebased.
        s.enqueue_upload(f1.ino, Some("1-f"), "/w/f1", "m", 1)
            .unwrap();
        s.adopt_remote(
            f1.ino,
            &doc(r#"{"_id":"f1","_rev":"2-f","type":"file","name":"a3.txt","dir_id":"srvd","size":"3","md5sum":"x"}"#),
        )
        .unwrap();
        let up = s.pending_upload(f1.ino).unwrap().unwrap();
        assert_eq!(up.base_rev.as_deref(), Some("2-f"));
        let n = s.node_by_ino(f1.ino).unwrap().unwrap();
        assert!(!n.local_moved, "local name equals the remote one now");
        // Delete a tmp file: dropped with its ops; delete a server file: held trash op,
        // the pending upload is kept (sent before the trash).
        s.enqueue_upload(f.ino, None, "/w/x", "m", 1).unwrap();
        let obsolete = s.local_trash(f.ino, 1.0, false).unwrap();
        assert_eq!(obsolete, vec!["/w/x".to_string()]);
        assert!(s.node_by_ino(f.ino).unwrap().is_none());
        s.local_trash(f1.ino, 1.0, false).unwrap();
        assert!(s.resolve("/Docs/Sub2/a3.txt").unwrap().is_none());
        let kinds: Vec<_> = s
            .ops(true)
            .unwrap()
            .into_iter()
            .filter(|o| o.ino == f1.ino)
            .map(|o| (o.kind, o.not_before > 0.0))
            .collect();
        assert_eq!(
            kinds,
            vec![("upload".to_string(), false), ("trash".to_string(), true)]
        );
    }

    #[test]
    fn rm_r_collapses_into_one_trash() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let p = page(&format!(
            r#"{{"last_seq":"6-a","results":[{},{},{}]}}"#,
            dir("d2", "1-d", "d1", "Sub", "/Docs/Sub", "6-a"),
            file("f2", "1-g", "d2", "b.txt", "7-a"),
            file("f3", "1-h", "d2", "c.txt", "8-a"),
        ));
        s.apply_page("personal", &p).unwrap();
        // rm -r /Docs: children first (files, then Sub), then Docs.
        for id in ["f2", "f3", "d2", "f1", "d1"] {
            let n = s.node_by_id(id).unwrap().unwrap();
            s.local_trash(n.ino, 1.5, false).unwrap();
        }
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 1, "{ops:?}");
        assert_eq!(ops[0].ino, s.node_by_id("d1").unwrap().unwrap().ino);
        assert!(s.resolve("/Docs").unwrap().is_none());
        // Server acknowledges the directory trash: it is clean, children stay hidden.
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        s.op_done(ops[0].id).unwrap();
        s.adopt_trashed(
            d1.ino,
            &doc(r#"{"_id":"d1","_rev":"2-d","type":"directory","name":"Docs","dir_id":"io.cozy.files.trash-dir"}"#),
        )
        .unwrap();
        assert!(s.node_by_id("d1").unwrap().unwrap().base.is_none());
        let f3 = s.node_by_id("f3").unwrap().unwrap();
        assert!(
            f3.base.is_none() && f3.local_trashed.is_none(),
            "children clean: {f3:?}"
        );
        assert_eq!(s.tree_stats().unwrap().visible_files, 0);
    }

    /// `mv a.txt F; rm -r F` before anything is sent: the deletion of F does not take a.txt along
    /// at Twake, which still has it in Docs.
    #[test]
    fn rm_r_deletes_what_was_moved_in_just_before() {
        for sent in [true, false] {
            let mut s = Store::open_in_memory().unwrap();
            initial(&mut s);
            let folder = if sent {
                let d = dir("d2", "1-d", ROOT_DIR_ID, "F", "/F", "6-a");
                let p = page(&format!(r#"{{"last_seq":"6-a","results":[{d}]}}"#));
                s.apply_page("personal", &p).unwrap();
                s.node_by_id("d2").unwrap().unwrap()
            } else {
                s.create_local_dir(ROOT_DIR_ID, "F").unwrap()
            };
            let f1 = s.node_by_id("f1").unwrap().unwrap().ino;
            s.local_move(f1, &folder.id, "b.txt").unwrap();
            s.local_trash(f1, 1.5, false).unwrap();
            s.local_trash(folder.ino, 1.5, false).unwrap();
            let ops = s.ops(true).unwrap();
            let mut ops: Vec<(u64, &str)> = ops.iter().map(|o| (o.ino, &*o.kind)).collect();
            ops.sort();
            let mut expected = vec![(f1, "trash")];
            if sent {
                expected.push((folder.ino, "trash"));
            }
            assert_eq!(ops, expected, "folder sent: {sent}");
            // The server refuses the deletion: the file is back where it was.
            s.untrash_local(f1).unwrap();
            if !sent {
                assert_eq!(s.resolve("/Docs/a.txt").unwrap().unwrap().ino, f1);
            }
        }
    }

    #[test]
    fn rename_over_is_a_new_version_of_the_target() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let target = s.node_by_id("f1").unwrap().unwrap();
        // Editor: write "a.txt.tmp" (local, pending upload), rename it onto "a.txt".
        let tmp = s.create_local_file("d1", "a.txt.tmp").unwrap();
        s.set_local_content(tmp.ino, 7, "m7").unwrap();
        s.enqueue_upload(tmp.ino, None, "/w/t", "m7", 7).unwrap();
        s.replace_target(tmp.ino, target.ino, None).unwrap();
        let n = s.resolve("/Docs/a.txt").unwrap().unwrap();
        assert_eq!(
            n.ino, tmp.ino,
            "the kernel maps the name to the source inode"
        );
        assert_eq!((n.id.as_str(), n.rev.as_str(), n.size), ("f1", "1-f", 7));
        assert!(n.local_content && n.base.as_ref().unwrap().rev == "1-f");
        assert!(s.node_by_ino(target.ino).unwrap().is_none());
        assert!(s.resolve("/Docs/a.txt.tmp").unwrap().is_none());
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(
            (ops[0].kind.as_str(), ops[0].base_rev.as_deref()),
            ("upload", Some("1-f"))
        );

        // Source already on the server (no pending upload): content given, source trashed.
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let p = page(&format!(
            r#"{{"last_seq":"6-a","results":[{}]}}"#,
            file("f2", "1-g", "d1", "b.txt", "6-a")
        ));
        s.apply_page("personal", &p).unwrap();
        let src = s.node_by_id("f2").unwrap().unwrap();
        let dst = s.node_by_id("f1").unwrap().unwrap();
        s.replace_target(src.ino, dst.ino, Some(("/w/c", "x", 3)))
            .unwrap();
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 2, "{ops:?}");
        assert_eq!(
            (ops[0].kind.as_str(), ops[0].remote_id.as_deref()),
            ("trash", Some("f2"))
        );
        assert_eq!(
            (ops[1].kind.as_str(), ops[1].ino, ops[1].base_rev.as_deref()),
            ("upload", src.ino, Some("1-f"))
        );
        assert_eq!(s.resolve("/Docs/a.txt").unwrap().unwrap().id, "f1");
    }

    /// An editor saves by renaming a new file over the one whose server version is still to set
    /// aside (conflict resolved with our version): it still is.
    #[test]
    fn rename_over_keeps_the_version_to_set_aside() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let target = s.node_by_id("f1").unwrap().unwrap();
        s.enqueue_upload(target.ino, Some("1-f"), "/w/1", "m1", 3)
            .unwrap();
        s.mark_set_aside(target.ino, "aside").unwrap();
        let queued = |s: &Store, ino: u64| {
            let op = s.pending_upload(ino).unwrap().unwrap();
            (op.path, op.remote_id)
        };
        // The new file is still to send…
        let tmp = s.create_local_file("d1", "a.txt.tmp").unwrap();
        s.enqueue_upload(tmp.ino, None, "/w/2", "m2", 3).unwrap();
        s.replace_target(tmp.ino, target.ino, None).unwrap();
        assert_eq!(queued(&s, tmp.ino), ("/w/2".into(), Some("aside".into())));
        // … or was on the server already.
        let p = page(&format!(
            r#"{{"last_seq":"6-a","results":[{}]}}"#,
            file("f2", "1-g", "d1", "b.txt", "6-a")
        ));
        s.apply_page("personal", &p).unwrap();
        let src = s.node_by_id("f2").unwrap().unwrap();
        s.replace_target(src.ino, tmp.ino, Some(("/w/3", "x", 3)))
            .unwrap();
        assert_eq!(queued(&s, src.ino), ("/w/3".into(), Some("aside".into())));
    }

    /// What the user asked for the file stays when an editor saves it by a rename-over: always on this
    /// device, and its conflict still to settle, whichever of the two versions was saved.
    #[test]
    fn rename_over_keeps_the_pin_the_favourite_and_the_open_conflict() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.conn
            .execute("INSERT INTO file_meta (id, favorite) VALUES ('f1', 1)", [])
            .unwrap();
        let orig = s.node_by_id("f1").unwrap().unwrap().ino;
        let copy = s.create_local_file("d1", "a (2).txt").unwrap().ino;
        s.enqueue_upload(copy, None, "/w/1", "m1", 3).unwrap();
        s.add_conflict("content", orig, copy, "a.txt", "a (2).txt")
            .unwrap();
        s.set_pinned(orig, true).unwrap();
        let mut saved = |ino: u64, path: &str| {
            let tmp = s.create_local_file("d1", "tmp").unwrap().ino;
            s.enqueue_upload(tmp, None, path, "m", 3).unwrap();
            s.replace_target(tmp, ino, None).unwrap();
            let c = s.conflicts(true).unwrap().remove(0);
            (
                tmp,
                c,
                s.node_by_ino(tmp).unwrap().unwrap().pinned,
                s.in_open_conflict(tmp).unwrap(),
            )
        };
        let (orig, c, pinned, open) = saved(orig, "/w/2");
        assert!(pinned && open);
        assert_eq!((c.orig_ino, c.copy_ino), (orig, copy));
        let (copy, c, pinned, open) = saved(copy, "/w/3");
        assert!(!pinned && open);
        assert_eq!((c.orig_ino, c.copy_ino), (orig, copy));
        assert!(s.file_meta("f1").unwrap().favorite);
    }

    /// One version of a conflict renamed over the other (`mv "a (2).txt" a.txt`): the user has
    /// settled it. Left open, it offered to delete the only file there is.
    #[test]
    fn rename_over_the_other_version_settles_the_conflict() {
        for (ours, resolution) in [(true, "mine"), (false, "server")] {
            let mut s = Store::open_in_memory().unwrap();
            initial(&mut s);
            let orig = s.node_by_id("f1").unwrap().unwrap().ino;
            let copy = s.create_local_file("d1", "a (2).txt").unwrap().ino;
            s.enqueue_upload(copy, None, "/w/1", "m1", 3).unwrap();
            s.add_conflict("content", orig, copy, "a.txt", "a (2).txt")
                .unwrap();
            let (src, dst) = if ours { (copy, orig) } else { (orig, copy) };
            s.replace_target(src, dst, Some(("/w/2", "x", 1))).unwrap();
            let c = s.conflicts(false).unwrap().remove(0);
            assert_eq!(c.resolution.as_deref(), Some(resolution));
            assert!(!s.in_open_conflict(src).unwrap());
        }
    }

    /// Contents parked after an error: the target's is void, the source's is tried again where the
    /// file is now. The first stayed an error for ever, the second made the rename fail.
    #[test]
    fn rename_over_settles_the_contents_parked_after_an_error() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let target = s.node_by_id("f1").unwrap().unwrap().ino;
        let tmp = s.create_local_file("d1", "a.txt.tmp").unwrap().ino;
        for (ino, path, state) in [
            (target, "/w/1", "failed"),
            (tmp, "/w/2", "conflict"),
            (tmp, "/w/3", "refused"),
        ] {
            s.enqueue_upload(ino, Some("1-f"), path, "m", 3).unwrap();
            let op = s.pending_upload(ino).unwrap().unwrap();
            s.op_error(op.id, state, "refused").unwrap();
        }
        let mut obsolete = s.replace_target(tmp, target, None).unwrap();
        obsolete.sort();
        assert_eq!(obsolete, ["/w/1", "/w/2"]);
        let ops = s.ops(false).unwrap();
        assert_eq!(ops.len(), 1, "{ops:?}");
        let op = (ops[0].ino, &*ops[0].path, &*ops[0].state, ops[0].attempts);
        assert_eq!(op, (tmp, "/w/3", "pending", 0));
        assert_eq!(ops[0].base_rev.as_deref(), Some("1-f"));
    }

    #[test]
    fn activity_settings_pins() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let id = s
            .log_activity("offline_read", serde_json::json!({"path": "/Docs/a.txt"}))
            .unwrap();
        let a = s.activity_since(0, 10).unwrap();
        assert_eq!(
            (a.len(), a[0].id, a[0].data["path"].as_str()),
            (1, id, Some("/Docs/a.txt"))
        );
        assert_eq!(s.cache_limit().unwrap(), DEFAULT_CACHE_LIMIT);
        s.set_setting("cache_limit_bytes", "1000").unwrap();
        assert_eq!(s.cache_limit().unwrap(), 1000);
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        assert!(!s.is_pinned(&f1).unwrap());
        s.set_pinned(d1.ino, true).unwrap();
        assert!(s.is_pinned(&f1).unwrap(), "inherited from the parent");
        let todo = s.pinned_to_fetch(10).unwrap();
        assert_eq!(todo.len(), 1);
        let size = todo[0].size;
        assert!(size > 0);
        assert_eq!(s.pinned_counts().unwrap(), (1, 1, size), "to download");
        s.cache_put(&CacheEntry {
            id: "f1".into(),
            rev: "1-f".into(),
            md5: "x".into(),
            size: 3,
            path: "/c/1".into(),
        })
        .unwrap();
        assert!(s.pinned_to_fetch(10).unwrap().is_empty());
        assert_eq!(s.pinned_counts().unwrap(), (1, 1, size), "downloaded");
        assert!(
            s.cache_eviction_candidates(10).unwrap().is_empty(),
            "pinned content is never evicted"
        );
        s.set_pinned(d1.ino, false).unwrap();
        assert_eq!(s.cache_eviction_candidates(10).unwrap().len(), 1);
    }
}
