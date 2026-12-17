//! Local state of the sync root (`vfs.db`, separate from the shared `twake.db`): what we
//! last placed or saw on disk for each node, keyed by `ino` (= placeholder identity).
//!
//! It is the *local base* of the two-way comparison:
//! - disk vs `items` → local changes (moved, renamed, modified, created, deleted);
//! - `nodes` (remote tree in twake.db) vs `items` → remote changes to apply on disk.
//!
//! Without it, a node that could not be materialized (name invalid on Windows) would look
//! "deleted locally" and be trashed on the server.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;

#[derive(Debug, Clone)]
pub struct Item {
    pub ino: u64,
    /// Path relative to the sync root, `/`-separated, no leading slash.
    pub rel: String,
    pub is_dir: bool,
    /// md5 of the content in sync (files), as on the server.
    pub md5: Option<String>,
    /// Server revision the local copy is based on (If-Match of local changes).
    pub rev: String,
    /// Unix time since which the item is missing from disk (delete grace period).
    pub missing_since: Option<i64>,
    /// A local change was queued and not yet confirmed (placeholder not in sync yet).
    pub dirty: bool,
}

pub struct LocalDb {
    conn: Connection,
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS items (
  ino           INTEGER PRIMARY KEY,
  rel           TEXT NOT NULL,
  is_dir        INTEGER NOT NULL,
  md5           TEXT,
  rev           TEXT NOT NULL DEFAULT '',
  missing_since INTEGER,
  dirty         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS items_rel ON items (rel COLLATE NOCASE);
"#;

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Item> {
    Ok(Item {
        ino: r.get::<_, i64>(0)? as u64,
        rel: r.get(1)?,
        is_dir: r.get(2)?,
        md5: r.get(3)?,
        rev: r.get(4)?,
        missing_since: r.get(5)?,
        dirty: r.get(6)?,
    })
}

const COLS: &str = "ino, rel, is_dir, md5, rev, missing_since, dirty";

impl LocalDb {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        let _: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        // As twake.db (twake-core): WAL + NORMAL survives a crash of the process; FULL flushed
        // the file at every commit: one per placeholder created, 1.2 ms each in the VM (a first
        // sync of 115 000 items spent 2 min there).
        conn.execute_batch("PRAGMA synchronous=NORMAL;")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self { conn })
    }

    pub fn get(&self, ino: u64) -> Result<Option<Item>> {
        Ok(self
            .conn
            .prepare_cached(&format!("SELECT {COLS} FROM items WHERE ino = ?1"))?
            .query_row(params![ino as i64], row)
            .optional()?)
    }

    /// Item recorded at `rel` (case-insensitive, like NTFS).
    pub fn by_rel(&self, rel: &str) -> Result<Option<Item>> {
        Ok(self
            .conn
            .prepare_cached(&format!(
                "SELECT {COLS} FROM items WHERE rel = ?1 COLLATE NOCASE LIMIT 1"
            ))?
            .query_row(params![rel], row)
            .optional()?)
    }

    pub fn all(&self) -> Result<Vec<Item>> {
        let mut st = self
            .conn
            .prepare_cached(&format!("SELECT {COLS} FROM items ORDER BY rel"))?;
        let rows = st.query_map([], row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn dirty(&self) -> Result<Vec<Item>> {
        let mut st = self.conn.prepare_cached(&format!(
            "SELECT {COLS} FROM items WHERE dirty = 1 ORDER BY rel"
        ))?;
        let rows = st.query_map([], row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn upsert(&self, it: &Item) -> Result<()> {
        self.conn.execute(
            "INSERT INTO items (ino, rel, is_dir, md5, rev, missing_since, dirty) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT (ino) DO UPDATE SET rel = excluded.rel, is_dir = excluded.is_dir, \
               md5 = excluded.md5, rev = excluded.rev, missing_since = excluded.missing_since, \
               dirty = excluded.dirty",
            params![
                it.ino as i64,
                it.rel,
                it.is_dir,
                it.md5,
                it.rev,
                it.missing_since,
                it.dirty
            ],
        )?;
        Ok(())
    }

    pub fn set_rel(&self, ino: u64, rel: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET rel = ?2, missing_since = NULL WHERE ino = ?1",
            params![ino as i64, rel],
        )?;
        Ok(())
    }

    /// Renames the subtree recorded under `old` (directory moved on disk by us).
    pub fn move_prefix(&self, old: &str, new: &str) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE items SET rel = ?2 || substr(rel, ?3) WHERE substr(rel, 1, ?4) = ?1",
            params![
                format!("{old}/"),
                format!("{new}/"),
                old.chars().count() as i64 + 2,
                old.chars().count() as i64 + 1
            ],
        )?;
        tx.execute(
            "UPDATE items SET rel = ?2 WHERE rel = ?1",
            params![old, new],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_missing(&self, ino: u64, since: Option<i64>) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET missing_since = ?2 WHERE ino = ?1",
            params![ino as i64, since],
        )?;
        Ok(())
    }

    pub fn set_dirty(&self, ino: u64, dirty: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET dirty = ?2 WHERE ino = ?1",
            params![ino as i64, dirty],
        )?;
        Ok(())
    }

    /// Confirms the item is in sync with the server state (`md5`, `rev`).
    pub fn set_synced(&self, ino: u64, md5: Option<&str>, rev: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET md5 = ?2, rev = ?3, dirty = 0 WHERE ino = ?1",
            params![ino as i64, md5, rev],
        )?;
        Ok(())
    }

    pub fn remove(&self, ino: u64) -> Result<()> {
        self.conn
            .execute("DELETE FROM items WHERE ino = ?1", params![ino as i64])?;
        Ok(())
    }

    /// Forgets an item and everything recorded below it.
    pub fn remove_tree(&self, ino: u64, rel: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM items WHERE ino = ?1", params![ino as i64])?;
        self.conn.execute(
            "DELETE FROM items WHERE substr(rel, 1, ?2) = ?1",
            params![format!("{rel}/"), rel.chars().count() as i64 + 1],
        )?;
        Ok(())
    }
}
