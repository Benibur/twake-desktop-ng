//! Local SQLite store (one file per account, WAL mode).
//!
//! `nodes` holds the remote tree, keyed by **server id** (ADR 003); the integer `ino`
//! is a stable local handle used as FUSE inode number (never reused: AUTOINCREMENT).
//! Every write to a node bumps a monotonically increasing `local_seq`, so
//! "what changed locally since X" is an indexed query. `feeds` keeps the `last_seq`
//! of each changes feed. `cache` indexes downloaded contents.
//!
//! Only the *remote* column set of the three-state model exists in this first slice.
//! Local writes (FUSE create/write) update the node in place and queue an op in `ops`
//! (offline queue); the op keeps the base revision used for `If-Match`.
//! Items created locally get a temporary id (`tmp-…`) until the server assigns one.

use crate::model::{Change, ChangesPage};
use crate::util::parse_rfc3339;
use crate::{ROOT_DIR_ID, Result, TRASH_DIR_ID};
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  ino        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,          -- server id (identity)
  parent_id  TEXT,                          -- server dir_id (NULL for the root)
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
  size       INTEGER NOT NULL DEFAULT 0,
  md5        TEXT,                          -- base64, as on the server
  mime       TEXT,
  executable INTEGER NOT NULL DEFAULT 0,
  rev        TEXT NOT NULL,                 -- server _rev (If-Match)
  mtime      INTEGER NOT NULL DEFAULT 0,    -- updated_at, Unix seconds
  trashed    INTEGER NOT NULL DEFAULT 0,
  remote_seq TEXT,                          -- seq of the last change applied
  local_seq  INTEGER NOT NULL,              -- local change counter
  feed       TEXT NOT NULL DEFAULT 'personal'
);
CREATE INDEX IF NOT EXISTS nodes_parent_name ON nodes (parent_id, name);
CREATE INDEX IF NOT EXISTS nodes_local_seq ON nodes (local_seq);
CREATE TABLE IF NOT EXISTS feeds (
  feed       TEXT PRIMARY KEY,
  last_seq   TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,                 -- 'upload' (create or update content)
  ino        INTEGER NOT NULL,              -- local handle: survives tmp id -> server id
  base_rev   TEXT,                          -- If-Match (NULL: creation)
  path       TEXT NOT NULL,                 -- content to send
  md5        TEXT NOT NULL,
  size       INTEGER NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending', -- pending | conflict | failed
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ops_state ON ops (state, id);
CREATE TABLE IF NOT EXISTS cache (
  id          TEXT PRIMARY KEY,             -- server id
  rev         TEXT NOT NULL,                -- revision downloaded
  md5         TEXT NOT NULL,                -- md5 of the cached content
  size        INTEGER NOT NULL,
  path        TEXT NOT NULL,                -- file in the content cache dir
  last_access INTEGER NOT NULL
);
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    File,
    Directory,
}

#[derive(Debug, Clone)]
pub struct Node {
    pub ino: u64,
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub kind: Kind,
    pub size: u64,
    pub md5: Option<String>,
    pub mime: Option<String>,
    pub executable: bool,
    pub rev: String,
    pub mtime: i64,
    pub trashed: bool,
    pub remote_seq: Option<String>,
    pub local_seq: i64,
}

impl Node {
    pub fn is_dir(&self) -> bool {
        self.kind == Kind::Directory
    }
    fn from_row(r: &Row<'_>) -> rusqlite::Result<Self> {
        let kind: String = r.get("kind")?;
        Ok(Node {
            ino: r.get::<_, i64>("ino")? as u64,
            id: r.get("id")?,
            parent_id: r.get("parent_id")?,
            name: r.get("name")?,
            kind: if kind == "directory" {
                Kind::Directory
            } else {
                Kind::File
            },
            size: r.get::<_, i64>("size")? as u64,
            md5: r.get("md5")?,
            mime: r.get("mime")?,
            executable: r.get("executable")?,
            rev: r.get("rev")?,
            mtime: r.get("mtime")?,
            trashed: r.get("trashed")?,
            remote_seq: r.get("remote_seq")?,
            local_seq: r.get("local_seq")?,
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
    conn: Connection,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

const NODE_COLS: &str = "ino, id, parent_id, name, kind, size, md5, mime, executable, rev, mtime, \
                         trashed, remote_seq, local_seq";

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

    fn init(conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        // WAL: the FUSE threads read while the sync thread writes.
        let _mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;")?;
        conn.execute_batch(SCHEMA)?;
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
        tx.commit()?;
        Ok(Self { conn })
    }

    pub fn journal_mode(&self) -> Result<String> {
        Ok(self
            .conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))?)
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

    /// Applies one page of the changes feed and moves the feed position, atomically:
    /// after a crash we either replay the whole page or none of it.
    /// Returns the stats and the cache files made obsolete by deletions.
    pub fn apply_page(
        &mut self,
        feed: &str,
        page: &ChangesPage,
    ) -> Result<(ApplyStats, Vec<String>)> {
        let tx = self.conn.transaction()?;
        let mut seq: i64 = {
            let v: String =
                tx.query_row("SELECT value FROM meta WHERE key = 'local_seq'", [], |r| {
                    r.get(0)
                })?;
            v.parse().unwrap_or(0)
        };
        let mut stats = ApplyStats::default();
        let mut obsolete = Vec::new();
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
                 WHERE nodes.rev IS NOT excluded.rev",
            )?;
            let mut delete = tx.prepare_cached("DELETE FROM nodes WHERE id = ?1")?;
            let mut del_cache =
                tx.prepare_cached("DELETE FROM cache WHERE id = ?1 RETURNING path")?;
            for change in &page.results {
                stats.changes += 1;
                if change.is_deleted() {
                    if change.id == ROOT_DIR_ID {
                        continue; // never drop the root
                    }
                    stats.deletes += delete.execute(params![change.id])? as u64;
                    let paths: Vec<String> = del_cache
                        .query_map(params![change.id], |r| r.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    obsolete.extend(paths);
                    continue;
                }
                let Some(doc) = change.doc.as_ref() else {
                    continue;
                };
                seq += 1;
                let n = upsert_doc(&mut upsert, change, doc, seq, feed)?;
                if n == 1 {
                    stats.upserts += 1
                } else {
                    stats.unchanged += 1
                }
            }
        }
        tx.execute(
            "UPDATE meta SET value = ?1 WHERE key = 'local_seq'",
            params![seq.to_string()],
        )?;
        tx.execute(
            "INSERT INTO feeds (feed, last_seq, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (feed) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at",
            params![feed, page.last_seq, now()],
        )?;
        tx.commit()?;
        Ok((stats, obsolete))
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
            "SELECT {NODE_COLS} FROM nodes WHERE parent_id = ?1 AND name = ?2 AND trashed = 0 \
             AND id != ?3 ORDER BY ino LIMIT 1"
        );
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![parent_id, name, TRASH_DIR_ID], Node::from_row)
            .optional()?)
    }

    /// Visible children of directory `parent_id`, sorted by name.
    pub fn children(&self, parent_id: &str) -> Result<Vec<Node>> {
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes WHERE parent_id = ?1 AND trashed = 0 AND id != ?2 \
             ORDER BY name"
        );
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

    /// Path computed from the names up to the root (a mere attribute, never a key).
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
        let mut st = self.conn.prepare(
            "WITH RECURSIVE t(id, kind, size) AS ( \
               SELECT id, kind, size FROM nodes WHERE id = ?1 \
               UNION ALL \
               SELECT n.id, n.kind, n.size FROM nodes n JOIN t ON n.parent_id = t.id \
               WHERE n.trashed = 0 AND n.id != ?2 AND t.kind = 'directory') \
             SELECT kind, count(*), coalesce(sum(size), 0) FROM t WHERE id != ?1 GROUP BY kind",
        )?;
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

    /// Cached content usable for `node`: same md5 as the current remote content.
    /// (A rename changes the rev but not the content: no re-download.)
    pub fn cache_valid_for(&self, node: &Node) -> Result<Option<CacheEntry>> {
        Ok(self
            .cache_get(&node.id)?
            .filter(|c| Some(&c.md5) == node.md5.as_ref()))
    }

    /// Records a downloaded content; returns the path it replaces, if any.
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

    fn bump_local_seq(&self) -> Result<i64> {
        let seq: String = self.conn.query_row(
            "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'local_seq' RETURNING value",
            [],
            |r| r.get(0),
        )?;
        Ok(seq.parse().unwrap_or(0))
    }

    /// Creates an empty local file (temporary id) in directory `parent_id`.
    pub fn create_local_file(&self, parent_id: &str, name: &str) -> Result<Node> {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let id = format!("{TMP_ID_PREFIX}{nanos:x}-{n}");
        let seq = self.bump_local_seq()?;
        self.conn.execute(
            "INSERT INTO nodes (id, parent_id, name, kind, size, md5, rev, mtime, local_seq)              VALUES (?1, ?2, ?3, 'file', 0, ?4, '', ?5, ?6)",
            params![id, parent_id, name, crate::util::md5_base64(b""), now(), seq],
        )?;
        self.node_by_id(&id)?
            .ok_or_else(|| crate::Error::Other("insert failed".into()))
    }

    /// Records new local content for node `ino` (the remote rev stays the base).
    pub fn set_local_content(&self, ino: u64, size: u64, md5: &str) -> Result<()> {
        let seq = self.bump_local_seq()?;
        self.conn.execute(
            "UPDATE nodes SET size = ?2, md5 = ?3, mtime = ?4, local_seq = ?5 WHERE ino = ?1",
            params![ino as i64, size as i64, md5, now(), seq],
        )?;
        Ok(())
    }

    /// After a successful upload: node `ino` takes the server state (id, rev, md5…).
    /// A temporary id becomes the server id; the inode is kept.
    pub fn adopt_remote(&mut self, ino: u64, doc: &crate::model::FileDoc) -> Result<()> {
        let tx = self.conn.transaction()?;
        let old_id: String = tx.query_row(
            "SELECT id FROM nodes WHERE ino = ?1",
            params![ino as i64],
            |r| r.get(0),
        )?;
        if old_id != doc.id {
            // The feed may already have brought the new item: our row wins (same identity).
            tx.execute(
                "DELETE FROM nodes WHERE id = ?1 AND ino != ?2",
                params![doc.id, ino as i64],
            )?;
            tx.execute("DELETE FROM cache WHERE id = ?1", params![doc.id])?;
            tx.execute(
                "UPDATE cache SET id = ?2 WHERE id = ?1",
                params![old_id, doc.id],
            )?;
        }
        let v: String = tx.query_row(
            "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'local_seq' RETURNING value",
            [],
            |r| r.get(0),
        )?;
        let mtime = doc
            .updated_at
            .as_deref()
            .and_then(parse_rfc3339)
            .unwrap_or_else(now);
        tx.execute(
            "UPDATE nodes SET id = ?2, rev = ?3, size = ?4, md5 = ?5, mtime = ?6, local_seq = ?7 WHERE ino = ?1",
            params![ino as i64, doc.id, doc.rev, doc.size.unwrap_or(0) as i64, doc.md5sum, mtime, v.parse::<i64>().unwrap_or(0)],
        )?;
        tx.execute(
            "UPDATE cache SET rev = ?2 WHERE id = ?1",
            params![doc.id, doc.rev],
        )?;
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
        let existing: Option<(i64, String)> = self
            .conn
            .query_row(
                "SELECT id, path FROM ops WHERE ino = ?1 AND kind = 'upload' AND state = 'pending'",
                params![ino as i64],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((id, old_path)) = existing {
            self.conn.execute(
                "UPDATE ops SET path = ?2, md5 = ?3, size = ?4, attempts = 0, last_error = NULL WHERE id = ?1",
                params![id, path, md5, size as i64],
            )?;
            return Ok(Some(old_path).filter(|p| p != path));
        }
        self.conn.execute(
            "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) VALUES ('upload', ?1, ?2, ?3, ?4, ?5, ?6)",
            params![ino as i64, base_rev, path, md5, size as i64, now()],
        )?;
        Ok(None)
    }

    pub fn ops(&self, only_pending: bool) -> Result<Vec<Op>> {
        let sql = format!(
            "SELECT id, kind, ino, base_rev, path, md5, size, state, attempts, last_error FROM ops {} ORDER BY id",
            if only_pending {
                "WHERE state = 'pending'"
            } else {
                ""
            }
        );
        let mut st = self.conn.prepare(&sql)?;
        let rows = st.query_map([], |r| {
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
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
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

    pub fn cache_touch(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE cache SET last_access = ?2 WHERE id = ?1",
            params![id, now()],
        )?;
        Ok(())
    }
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
mod tests {
    use super::*;

    fn page(json: &str) -> ChangesPage {
        serde_json::from_str(json).unwrap()
    }

    fn file(id: &str, rev: &str, dir: &str, name: &str, seq: &str) -> String {
        format!(
            r#"{{"id":"{id}","seq":"{seq}","doc":{{"_id":"{id}","_rev":"{rev}","type":"file",
            "name":"{name}","dir_id":"{dir}","size":"3","md5sum":"x","trashed":false}}}}"#
        )
    }
    fn dir(id: &str, rev: &str, parent: &str, name: &str, path: &str, seq: &str) -> String {
        format!(
            r#"{{"id":"{id}","seq":"{seq}","doc":{{"_id":"{id}","_rev":"{rev}","type":"directory",
            "name":"{name}","dir_id":"{parent}","path":"{path}"}}}}"#
        )
    }

    fn initial(store: &mut Store) {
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

    #[test]
    fn wal_and_root() {
        let dir = std::env::temp_dir().join(format!("twake-store-test-{}", std::process::id()));
        let store = Store::open(&dir.join("t.db")).unwrap();
        assert_eq!(store.journal_mode().unwrap(), "wal");
        let root = store.node_by_ino(1).unwrap().unwrap();
        assert_eq!(root.id, ROOT_DIR_ID);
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
        s.cache_put(&CacheEntry {
            id: n.id.clone(),
            rev: "".into(),
            md5: "m2".into(),
            size: 6,
            path: "/w/2".into(),
        })
        .unwrap();
        // Upload done: the server id replaces the tmp id, the inode stays.
        let doc: crate::model::FileDoc = serde_json::from_str(
            r#"{"_id":"srv1","_rev":"1-s","type":"file","name":"new.txt","dir_id":"d1","size":"6","md5sum":"m2"}"#,
        )
        .unwrap();
        s.adopt_remote(n.ino, &doc).unwrap();
        s.op_done(ops[0].id).unwrap();
        let a = s.node_by_ino(n.ino).unwrap().unwrap();
        assert_eq!((a.id.as_str(), a.rev.as_str()), ("srv1", "1-s"));
        assert_eq!(s.cache_valid_for(&a).unwrap().unwrap().rev, "1-s");
        assert!(s.ops(true).unwrap().is_empty());
        // The feed echo of our own upload is a no-op.
        let p = page(
            r#"{"last_seq":"10-a","results":[{"id":"srv1","seq":"10-a","doc":
            {"_id":"srv1","_rev":"1-s","type":"file","name":"new.txt","dir_id":"d1","size":"6","md5sum":"m2"}}]}"#,
        );
        let (st, _) = s.apply_page("personal", &p).unwrap();
        assert_eq!(st.unchanged, 1);
    }

    #[test]
    fn cache_validity_follows_md5() {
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
        changed.md5 = Some("y".into());
        assert!(s.cache_valid_for(&changed).unwrap().is_none());
    }
}
