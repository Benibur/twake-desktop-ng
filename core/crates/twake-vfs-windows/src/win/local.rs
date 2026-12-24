//! Local state of the sync root (`vfs.db`, separate from the shared `twake.db`): what we
//! last placed or saw on disk for each node, keyed by `ino` (= placeholder identity).
//!
//! It is the *local base* of the two-way comparison:
//! - disk vs `items` → local changes (moved, renamed, modified, created, deleted);
//! - `nodes` (remote tree in twake.db) vs `items` → remote changes to apply on disk.
//!
//! Without it, a node that could not be materialized (name invalid on Windows) would look
//! "deleted locally" and be trashed on the server.
//!
//! `meta` holds the engine's progress markers (`applied_seq`: the `local_seq` of twake.db up
//! to which the remote tree has been applied on disk).

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;

#[derive(Debug, Clone, Default)]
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
    /// Fingerprint of the on-disk entry (`cf::DirEntry::stamp`: NTFS file id, times, size)
    /// recorded when it was last seen as this item's placeholder, in sync, at `rel`. A walk
    /// that lists the same stamp at the same path knows the entry is unchanged without opening
    /// it. None: unknown (an upsert or a new local change resets it).
    pub stamp: Option<i64>,
    /// NTFS file id of the entry when `stamp` was recorded (finds a moved item whose move
    /// was not notified, before taking it for deleted).
    pub fid: Option<i64>,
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
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Hydrated files and their last use (content cache eviction, cache.rs).
CREATE TABLE IF NOT EXISTS hydrated (ino INTEGER PRIMARY KEY, size INTEGER NOT NULL, used_at INTEGER NOT NULL);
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
        stamp: r.get(7)?,
        fid: r.get(8)?,
    })
}

/// Rows below a folder (`move_prefix`): `?1` = `dir/`, `?4` = its length in characters, `?5` =
/// `dir0` (end of the range). The range on the NOCASE index (instead of scanning every row: a
/// server move of a folder cost 65 ms on 115 000 items), then the exact prefix.
const UNDER: &str =
    "rel >= ?1 COLLATE NOCASE AND rel < ?5 COLLATE NOCASE AND substr(rel, 1, ?4) = ?1";

const COLS: &str = "ino, rel, is_dir, md5, rev, missing_since, dirty, stamp, fid";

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
        // Columns added on 2026-12-22 (P52): bases of earlier versions get them, empty.
        if conn
            .prepare("SELECT stamp, fid FROM items LIMIT 0")
            .is_err()
        {
            conn.execute_batch(
                "ALTER TABLE items ADD COLUMN stamp INTEGER; ALTER TABLE items ADD COLUMN fid INTEGER;",
            )?;
        }
        Ok(Self { conn })
    }

    /// Opens a write transaction (a walk records thousands of stamps: one commit instead of
    /// one per row). No-op inside a transaction; [`LocalDb::commit`] ends it.
    pub fn begin(&self) -> Result<()> {
        if self.conn.is_autocommit() {
            self.conn.execute_batch("BEGIN")?;
        }
        Ok(())
    }

    pub fn commit(&self) -> Result<()> {
        if !self.conn.is_autocommit() {
            self.conn.execute_batch("COMMIT")?;
        }
        Ok(())
    }

    pub fn meta_get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .prepare_cached("SELECT value FROM meta WHERE key = ?1")?
            .query_row(params![key], |r| r.get(0))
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

    /// Items whose path is directly inside `dir` (relative, `""` = the root).
    pub fn children_of(&self, dir: &str) -> Result<Vec<Item>> {
        // Range of the NOCASE index on the prefix `dir/` ('0' sorts right after '/'), then
        // the direct children only.
        let (lo, hi) = if dir.is_empty() {
            (String::new(), "\u{10ffff}".to_owned())
        } else {
            (format!("{dir}/"), format!("{dir}0"))
        };
        let mut st = self.conn.prepare_cached(&format!(
            "SELECT {COLS} FROM items WHERE rel >= ?1 COLLATE NOCASE AND rel < ?2 COLLATE NOCASE"
        ))?;
        let n = lo.len();
        let rows = st.query_map(params![lo, hi], row)?;
        let mut out = Vec::new();
        for r in rows {
            let it = r?;
            if it.rel.len() > n && it.rel.is_char_boundary(n) && !it.rel[n..].contains('/') {
                out.push(it);
            }
        }
        Ok(out)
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
        self.conn
            .prepare_cached(
                "INSERT INTO items (ino, rel, is_dir, md5, rev, missing_since, dirty, stamp, fid) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
                 ON CONFLICT (ino) DO UPDATE SET rel = excluded.rel, is_dir = excluded.is_dir, \
                   md5 = excluded.md5, rev = excluded.rev, missing_since = excluded.missing_since, \
                   dirty = excluded.dirty, stamp = excluded.stamp, fid = excluded.fid",
            )?
            .execute(params![
                it.ino as i64,
                it.rel,
                it.is_dir,
                it.md5,
                it.rev,
                it.missing_since,
                it.dirty,
                it.stamp,
                it.fid
            ])?;
        Ok(())
    }

    pub fn set_rel(&self, ino: u64, rel: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET rel = ?2, missing_since = NULL WHERE ino = ?1",
            params![ino as i64, rel],
        )?;
        Ok(())
    }

    /// Records the fingerprint of the entry seen in sync at the item's path (`Item::stamp`).
    pub fn set_stamp(&self, ino: u64, fid: i64, stamp: i64) -> Result<()> {
        self.conn
            .prepare_cached("UPDATE items SET stamp = ?2, fid = ?3 WHERE ino = ?1")?
            .execute(params![ino as i64, stamp, fid])?;
        Ok(())
    }

    /// Renames the subtree recorded under `old` (directory moved on disk by us).
    pub fn move_prefix(&self, old: &str, new: &str) -> Result<()> {
        // Its own transaction, unless the engine already opened one (`begin`).
        let own = self.conn.is_autocommit();
        if own {
            self.conn.execute_batch("BEGIN")?;
        }
        let tx = &self.conn;
        tx.execute(
            &format!("UPDATE items SET rel = ?2 || substr(rel, ?3) WHERE {UNDER}"),
            params![
                format!("{old}/"),
                format!("{new}/"),
                old.chars().count() as i64 + 2,
                old.chars().count() as i64 + 1,
                format!("{old}0"),
            ],
        )?;
        tx.execute(
            "UPDATE items SET rel = ?2 WHERE rel = ?1 COLLATE NOCASE AND rel = ?1",
            params![old, new],
        )?;
        if own {
            self.conn.execute_batch("COMMIT")?;
        }
        Ok(())
    }

    pub fn set_missing(&self, ino: u64, since: Option<i64>) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET missing_since = ?2 WHERE ino = ?1",
            params![ino as i64, since],
        )?;
        Ok(())
    }

    /// A local change was queued (or confirmed): a queued change also forgets the stamp,
    /// so the next walk looks at the entry again.
    pub fn set_dirty(&self, ino: u64, dirty: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE items SET dirty = ?2, stamp = CASE WHEN ?2 THEN NULL ELSE stamp END \
             WHERE ino = ?1",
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

    /// Hydrated files saved by [`LocalDb::save_hydrated`].
    pub fn load_hydrated(&self) -> Result<Vec<(u64, super::cache::Use)>> {
        let mut st = self
            .conn
            .prepare("SELECT ino, size, used_at FROM hydrated")?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)? as u64,
                super::cache::Use {
                    size: r.get::<_, i64>(1)? as u64,
                    at: r.get(2)?,
                },
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Replaces the saved hydrated files (one transaction).
    pub fn save_hydrated(&self, rows: &[(u64, super::cache::Use)]) -> Result<()> {
        self.begin()?;
        self.conn.execute("DELETE FROM hydrated", [])?;
        {
            let mut st = self
                .conn
                .prepare_cached("INSERT INTO hydrated (ino, size, used_at) VALUES (?1, ?2, ?3)")?;
            for (ino, u) in rows {
                st.execute(params![*ino as i64, u.size as i64, u.at])?;
            }
        }
        self.commit()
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
            "DELETE FROM items WHERE rel >= ?1 COLLATE NOCASE AND rel < ?3 COLLATE NOCASE \
             AND substr(rel, 1, ?2) = ?1",
            params![
                format!("{rel}/"),
                rel.chars().count() as i64 + 1,
                format!("{rel}0")
            ],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(ino: u64, rel: &str) -> Item {
        Item {
            ino,
            rel: rel.into(),
            ..Default::default()
        }
    }

    #[test]
    fn children_stamps_meta() {
        let dir = std::env::temp_dir().join(format!("tdesk-localdb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = LocalDb::open(&dir.join("vfs.db")).unwrap();
        for (i, r) in ["a", "a/b", "a/b/c", "a/d", "A0", "a b", "z"]
            .iter()
            .enumerate()
        {
            db.upsert(&item(i as u64 + 1, r)).unwrap();
        }
        let names = |d: &str| -> Vec<String> {
            let mut v: Vec<String> = db
                .children_of(d)
                .unwrap()
                .into_iter()
                .map(|i| i.rel)
                .collect();
            v.sort();
            v
        };
        assert_eq!(names(""), ["A0", "a", "a b", "z"]);
        assert_eq!(names("a"), ["a/b", "a/d"]);
        assert_eq!(names("A"), ["a/b", "a/d"]); // case-insensitive, like NTFS
        assert_eq!(names("a/b"), ["a/b/c"]);
        db.begin().unwrap();
        db.set_stamp(2, 77, 1234).unwrap();
        db.commit().unwrap();
        let it = db.get(2).unwrap().unwrap();
        assert_eq!((it.fid, it.stamp), (Some(77), Some(1234)));
        db.set_dirty(2, false).unwrap();
        assert_eq!(db.get(2).unwrap().unwrap().stamp, Some(1234));
        db.set_dirty(2, true).unwrap();
        assert_eq!(db.get(2).unwrap().unwrap().stamp, None);
        assert_eq!(db.meta_get("applied_seq").unwrap(), None);
        db.meta_set("applied_seq", "12").unwrap();
        db.meta_set("applied_seq", "13").unwrap();
        assert_eq!(db.meta_get("applied_seq").unwrap().as_deref(), Some("13"));
        // Subtree moves and removals touch the subtree only (not "A0", not "a b").
        db.move_prefix("a", "x").unwrap();
        let mut all: Vec<String> = db.all().unwrap().into_iter().map(|i| i.rel).collect();
        all.sort();
        assert_eq!(all, ["A0", "a b", "x", "x/b", "x/b/c", "x/d", "z"]);
        db.remove_tree(2, "x/b").unwrap();
        let mut all: Vec<String> = db.all().unwrap().into_iter().map(|i| i.rel).collect();
        all.sort();
        assert_eq!(all, ["A0", "a b", "x", "x/d", "z"]);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
