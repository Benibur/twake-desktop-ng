//! What the local full-text index (`twake-index`) needs from the store: the files whose visible
//! content is on the device, and the ids still known. The index itself lives in its own folder
//! (`<data_dir>/index/`) and keeps its own state: no schema change here.

use crate::Result;
use crate::store::Store;
use rusqlite::params;
use std::collections::{HashMap, HashSet};

/// A file whose visible content is on the device.
#[derive(Debug, Clone, PartialEq)]
pub struct LocalContent {
    pub id: String,
    pub ino: u64,
    /// md5 of that content (base64, as on the server): the key of what was indexed.
    pub md5: String,
    /// Absolute path of the content (cache entry or pending upload).
    pub path: String,
    pub name: String,
    pub mime: Option<String>,
    pub size: u64,
}

impl Store {
    /// Files whose **visible** content is on the device: a pending (or parked) upload of the
    /// visible md5 (local edit, not sent yet), else a cached server content when the file has
    /// no local edit. Same rule as [`Store::local_content_path`]; trashed items included
    /// (visibility is decided at query time). One row per file, the upload first.
    pub fn local_contents(&self) -> Result<Vec<LocalContent>> {
        let sql = "SELECT n.id, n.ino, o.md5, o.path, coalesce(n.l_name, n.name), n.mime, o.size \
             FROM ops o CROSS JOIN nodes n ON n.ino = o.ino \
             WHERE o.kind = 'upload' AND o.state IN ('pending', 'conflict', 'failed', 'refused') \
               AND n.kind = 'file' AND o.md5 = coalesce(n.l_md5, n.md5) \
             UNION ALL \
             SELECT n.id, n.ino, c.md5, c.path, coalesce(n.l_name, n.name), n.mime, c.size \
             FROM cache c CROSS JOIN nodes n ON n.id = c.id \
             WHERE n.kind = 'file' AND n.l_md5 IS NULL AND c.md5 = n.md5";
        let mut st = self.conn.prepare_cached(sql)?;
        let rows = st.query_map([], |r| {
            Ok(LocalContent {
                id: r.get(0)?,
                ino: r.get::<_, i64>(1)? as u64,
                md5: r.get(2)?,
                path: r.get(3)?,
                name: r.get(4)?,
                mime: r.get(5)?,
                size: r.get::<_, i64>(6)? as u64,
            })
        })?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for r in rows {
            let r = r?;
            if seen.insert(r.id.clone()) {
                out.push(r);
            }
        }
        Ok(out)
    }

    /// Server id -> inode of every file row (the ids an index entry may still refer to).
    pub fn file_inos(&self) -> Result<HashMap<String, u64>> {
        let mut st = self
            .conn
            .prepare_cached("SELECT id, ino FROM nodes WHERE kind = 'file'")?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Server ids of the files below the folders `dirs` (server ids), at any depth, as they
    /// are seen (local moves included): what `index_exclude` leaves out of the index.
    pub fn file_ids_under(&self, dirs: &[String]) -> Result<HashSet<String>> {
        let mut out = HashSet::new();
        let mut st = self.conn.prepare_cached(
            "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT n.id FROM d CROSS JOIN nodes n \
               ON n.vis_parent = d.id WHERE n.kind = 'directory') \
             SELECT n.id FROM d CROSS JOIN nodes n ON n.vis_parent = d.id WHERE n.kind = 'file'",
        )?;
        for dir in dirs {
            let rows = st.query_map(params![dir], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.insert(r?);
            }
        }
        Ok(out)
    }

    /// Inode of a server id (`None`: unknown).
    pub fn ino_of(&self, id: &str) -> Result<Option<u64>> {
        use rusqlite::OptionalExtension;
        Ok(self
            .conn
            .prepare_cached("SELECT ino FROM nodes WHERE id = ?1")?
            .query_row(params![id], |r| r.get::<_, i64>(0).map(|i| i as u64))
            .optional()?)
    }
}

#[cfg(test)]
mod tests {
    use crate::store::tests::initial;
    use crate::store::{CacheEntry, Store};

    fn entry(md5: &str, path: &str) -> CacheEntry {
        CacheEntry {
            id: "f1".into(),
            rev: "1-f".into(),
            md5: md5.into(),
            size: 3,
            path: path.into(),
        }
    }

    #[test]
    fn local_contents_lists_the_visible_cached_content() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s); // f1 "a.txt", md5 "x"
        assert!(s.local_contents().unwrap().is_empty());
        s.cache_put(&entry("x", "/cache/f1/1-f")).unwrap();
        let l = s.local_contents().unwrap();
        assert_eq!(l.len(), 1);
        assert_eq!(
            (
                l[0].id.as_str(),
                l[0].md5.as_str(),
                l[0].path.as_str(),
                l[0].name.as_str()
            ),
            ("f1", "x", "/cache/f1/1-f", "a.txt")
        );
        assert_eq!(s.file_inos().unwrap().get("f1"), Some(&l[0].ino));
        // A cached content of another md5 (stale) is not the visible content.
        s.cache_put(&entry("old", "/cache/f1/0-z")).unwrap();
        assert!(s.local_contents().unwrap().is_empty());
    }
}
