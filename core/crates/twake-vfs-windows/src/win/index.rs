//! Local full-text index (ADR 028, `twake_index`) on Windows: the contents are the files of
//! the sync root that are downloaded (hydrated placeholders), in sync with the server.
//!
//! - Candidates: files of the local base (`vfs.db`) in sync (not dirty, not missing) whose md5
//!   is the visible one of the store (one query: `twake.db` attached read-only).
//! - Before an extraction: the placeholder must be hydrated (attributes only); one that is not
//!   is skipped, nothing recorded, checked again later (`Handle::recheck_absent` after a
//!   hydration, else every 10 min). The extraction opens the file with
//!   `FILE_FLAG_OPEN_NO_RECALL`: never a download.
//! - A local edit not uploaded yet is indexed once uploaded (its md5 is known then).

use super::cf;
use rusqlite::{Connection, OpenFlags};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use twake_core::fulltext::LocalContent;
use twake_core::store::Store;

pub struct SyncRootContents {
    root: PathBuf,
    conn: Mutex<Connection>,
}

impl SyncRootContents {
    pub fn open(root: &Path, local_db: &Path, store_db: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open_with_flags(
            local_db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        // Opened with the flags of the main database: read-only too.
        conn.execute("ATTACH DATABASE ?1 AS s", [store_db.to_string_lossy()])?;
        Ok(Self {
            root: root.to_owned(),
            conn: Mutex::new(conn),
        })
    }

    fn abs(&self, rel: &str) -> PathBuf {
        self.root.join(rel.replace('/', "\\"))
    }
}

/// Downloaded file (not a placeholder waiting for its content, not a folder).
pub fn hydrated_file(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok_and(|m| {
        let a = m.file_attributes();
        a & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE | cf::ATTR_DIRECTORY) == 0
    })
}

impl twake_index::indexer::Contents for SyncRootContents {
    fn candidates(&self, _store: &Store) -> twake_index::Result<Vec<LocalContent>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare_cached(
            "SELECT n.id, n.ino, i.md5, i.rel, coalesce(n.l_name, n.name), n.mime, n.size \
             FROM main.items i CROSS JOIN s.nodes n ON n.ino = i.ino \
             WHERE i.is_dir = 0 AND i.dirty = 0 AND i.missing_since IS NULL \
               AND i.md5 IS NOT NULL AND n.kind = 'file' AND coalesce(n.l_md5, n.md5) = i.md5",
        )?;
        let rows = st.query_map([], |r| {
            let rel: String = r.get(3)?;
            Ok(LocalContent {
                id: r.get(0)?,
                ino: r.get::<_, i64>(1)? as u64,
                md5: r.get(2)?,
                path: self.abs(&rel).to_string_lossy().into_owned(),
                name: r.get(4)?,
                mime: r.get(5)?,
                size: r.get::<_, Option<i64>>(6)?.unwrap_or(0).max(0) as u64,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn present(&self, lc: &LocalContent) -> bool {
        hydrated_file(Path::new(&lc.path))
    }
}
