//! What was done for each file (`<data_dir>/index/state.db`): the md5 of the content indexed
//! (or that failed), so that a restart resumes where it stopped (P2) and a content that did not
//! change is never extracted again. Kept next to the index, not in the service's database: wiping
//! the `index/` folder resets everything.

use crate::Result;
use rusqlite::{Connection, params};
use std::collections::HashMap;
use std::path::Path;

/// Outcome of the indexing of one content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Text indexed.
    Indexed,
    /// No text (format known, nothing to read), or a format that is not read (images...).
    Empty,
    /// Over the size limit, not read.
    TooBig,
    /// The extractor failed, crashed or ran out of time or memory: set aside, retried only when
    /// the content changes (or after [`MAX_ATTEMPTS`] failures of the service itself).
    Failed,
}

/// Attempts before a content is set aside.
pub const MAX_ATTEMPTS: i64 = 2;

impl Outcome {
    fn as_str(self) -> &'static str {
        match self {
            Outcome::Indexed => "indexed",
            Outcome::Empty => "empty",
            Outcome::TooBig => "too_big",
            Outcome::Failed => "failed",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "indexed" => Outcome::Indexed,
            "empty" => Outcome::Empty,
            "too_big" => Outcome::TooBig,
            _ => Outcome::Failed,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub md5: String,
    pub outcome: Outcome,
    pub attempts: i64,
    /// When it was last indexed or tried (Unix seconds).
    pub at: f64,
    pub text_len: u64,
    pub error: Option<String>,
}

pub struct State {
    conn: Connection,
}

/// Counts for `search.status`.
#[derive(Debug, Default, Clone, PartialEq, serde::Serialize)]
pub struct Counts {
    pub indexed: u64,
    pub empty: u64,
    pub too_big: u64,
    pub failed: u64,
    pub text_bytes: u64,
}

impl State {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS docs (
               id       TEXT PRIMARY KEY,
               md5      TEXT NOT NULL,
               outcome  TEXT NOT NULL,
               attempts INTEGER NOT NULL DEFAULT 0,
               at       REAL NOT NULL,
               text_len INTEGER NOT NULL DEFAULT 0,
               error    TEXT
             );",
        )?;
        Ok(Self { conn })
    }

    pub fn all(&self) -> Result<HashMap<String, Entry>> {
        let mut st = self
            .conn
            .prepare("SELECT id, md5, outcome, attempts, at, text_len, error FROM docs")?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Entry {
                    md5: r.get(1)?,
                    outcome: Outcome::parse(&r.get::<_, String>(2)?),
                    attempts: r.get(3)?,
                    at: r.get(4)?,
                    text_len: r.get::<_, i64>(5)? as u64,
                    error: r.get(6)?,
                },
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn get(&self, id: &str) -> Result<Option<Entry>> {
        Ok(self.all_where(id)?.remove(id))
    }

    fn all_where(&self, id: &str) -> Result<HashMap<String, Entry>> {
        let mut st = self.conn.prepare_cached(
            "SELECT id, md5, outcome, attempts, at, text_len, error FROM docs WHERE id = ?1",
        )?;
        let rows = st.query_map(params![id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Entry {
                    md5: r.get(1)?,
                    outcome: Outcome::parse(&r.get::<_, String>(2)?),
                    attempts: r.get(3)?,
                    at: r.get(4)?,
                    text_len: r.get::<_, i64>(5)? as u64,
                    error: r.get(6)?,
                },
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn set(&self, id: &str, e: &Entry) -> Result<()> {
        self.conn.execute(
            "INSERT INTO docs (id, md5, outcome, attempts, at, text_len, error) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (id) DO UPDATE SET \
             md5 = excluded.md5, outcome = excluded.outcome, attempts = excluded.attempts, \
             at = excluded.at, text_len = excluded.text_len, error = excluded.error",
            params![
                id,
                e.md5,
                e.outcome.as_str(),
                e.attempts,
                e.at,
                e.text_len as i64,
                e.error
            ],
        )?;
        Ok(())
    }

    /// Starts a batch of writes (made durable by [`State::commit`], with the index commit).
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

    /// Drops the writes of the batch (its index changes were not committed either).
    pub fn rollback(&self) {
        if !self.conn.is_autocommit() {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM docs WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        self.conn.execute("DELETE FROM docs", [])?;
        Ok(())
    }

    pub fn counts(&self) -> Result<Counts> {
        let mut c = Counts::default();
        let mut st = self.conn.prepare(
            "SELECT outcome, count(*), coalesce(sum(text_len), 0) FROM docs GROUP BY outcome",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)? as u64,
                r.get::<_, i64>(2)? as u64,
            ))
        })?;
        for r in rows {
            let (o, n, len) = r?;
            match Outcome::parse(&o) {
                Outcome::Indexed => c.indexed = n,
                Outcome::Empty => c.empty = n,
                Outcome::TooBig => c.too_big = n,
                Outcome::Failed => c.failed = n,
            }
            c.text_bytes += len;
        }
        Ok(c)
    }

    /// Ids of indexed documents, oldest first (to trim the index under its size limit).
    pub fn indexed_oldest_first(&self) -> Result<Vec<String>> {
        let mut st = self
            .conn
            .prepare("SELECT id FROM docs WHERE outcome = 'indexed' ORDER BY at")?;
        let rows = st.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Failures, newest first (`search.status`).
    pub fn failures(&self, limit: usize) -> Result<Vec<(String, String)>> {
        let mut st = self.conn.prepare(
            "SELECT id, coalesce(error, '') FROM docs WHERE outcome = 'failed' ORDER BY at DESC LIMIT ?1",
        )?;
        let rows = st.query_map(params![limit as i64], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}
