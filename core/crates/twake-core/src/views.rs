//! Read-only views of the store for the UI (JSON-RPC `tree.list`, `cache.list`, status
//! figures): folder sizes and offline state, largest cached files, pinned bytes.

use crate::store::{Node, Store, V_TRASHED};
use crate::{Result, TRASH_DIR_ID};
use rusqlite::params;

/// Aggregates of a subtree (visible items only).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SubtreeStats {
    pub files: u64,
    pub bytes: u64,
    /// Files whose content is on this device (valid cache, local edit, empty file).
    pub available: u64,
    /// Pinned items strictly below the root.
    pub pinned_below: u64,
    /// The root has visible sub-directories.
    pub has_dirs: bool,
}

/// A cached file (`cache.list`).
#[derive(Debug, Clone, serde::Serialize)]
pub struct CachedFile {
    pub id: String,
    pub path: String,
    pub size: u64,
    pub last_open_at: i64,
    pub pinned: bool,
}

/// "On this device" condition for a file row `n` (same rules as the pinned prefetch).
const AVAILABLE: &str = "(n.l_md5 IS NOT NULL OR n.id LIKE 'tmp-%' OR n.size = 0 \
    OR EXISTS (SELECT 1 FROM cache c WHERE c.id = n.id AND c.md5 = n.md5))";

impl Store {
    /// Sizes and offline state of the subtree rooted at `id`.
    pub fn subtree_stats(&self, id: &str) -> Result<SubtreeStats> {
        let sql = format!(
            "WITH RECURSIVE t(id, kind) AS ( \
               SELECT id, kind FROM nodes WHERE id = ?1 \
               UNION ALL SELECT n.id, n.kind FROM t CROSS JOIN nodes n ON n.vis_parent = t.id \
                 WHERE coalesce(n.l_trashed, n.trashed) = 0 AND n.id != ?2 AND t.kind = 'directory') \
             SELECT count(*) FILTER (WHERE n.kind = 'file'), \
                    coalesce(sum(CASE WHEN n.kind = 'file' THEN coalesce(n.l_size, n.size) END), 0), \
                    count(*) FILTER (WHERE n.kind = 'file' AND {AVAILABLE}), \
                    count(*) FILTER (WHERE n.pinned = 1 AND n.id != ?1) \
             FROM t CROSS JOIN nodes n ON n.id = t.id"
        );
        let (files, bytes, available, pinned_below) =
            self.conn
                .prepare_cached(&sql)?
                .query_row(params![id, TRASH_DIR_ID], |r| {
                    Ok((
                        r.get::<_, i64>(0)? as u64,
                        r.get::<_, i64>(1)? as u64,
                        r.get::<_, i64>(2)? as u64,
                        r.get::<_, i64>(3)? as u64,
                    ))
                })?;
        let has_dirs = self
            .conn
            .prepare_cached(&format!(
                "SELECT EXISTS (SELECT 1 FROM nodes WHERE vis_parent = ?1 AND kind = 'directory' \
               AND {V_TRASHED} = 0 AND id != ?2)"
            ))?
            .query_row(params![id, TRASH_DIR_ID], |r| r.get::<_, bool>(0))?;
        Ok(SubtreeStats {
            files,
            bytes,
            available,
            pinned_below,
            has_dirs,
        })
    }

    /// Is the content of file `n` on this device?
    pub fn is_available(&self, n: &Node) -> Result<bool> {
        Ok(n.local_content || n.is_tmp() || n.size == 0 || self.cache_valid_for(n)?.is_some())
    }

    /// Largest cached files first (`cache.list`).
    pub fn cache_largest(&self, limit: usize) -> Result<Vec<CachedFile>> {
        let mut st = self.conn.prepare_cached(
            "SELECT c.id, c.size, c.last_access FROM cache c ORDER BY c.size DESC, c.id LIMIT ?1",
        )?;
        let rows: Vec<(String, i64, i64)> = st
            .query_map(params![limit as i64], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut out = Vec::new();
        for (id, size, at) in rows {
            let Some(n) = self.node_by_id(&id)? else {
                continue;
            };
            out.push(CachedFile {
                path: self.path_of(&n)?,
                pinned: self.is_pinned(&n)?,
                id,
                size: size as u64,
                last_open_at: at,
            });
        }
        Ok(out)
    }

    /// Cached bytes kept because they are pinned (explicitly or through an ancestor).
    pub fn pinned_bytes(&self) -> Result<u64> {
        let sql = format!(
            "WITH RECURSIVE p(id) AS ( \
               SELECT id FROM nodes WHERE pinned = 1 AND {V_TRASHED} = 0 \
               UNION SELECT n.id FROM p CROSS JOIN nodes n ON n.vis_parent = p.id \
                 WHERE coalesce(n.l_trashed, n.trashed) = 0) \
             SELECT coalesce(sum(c.size), 0) FROM cache c WHERE c.id IN (SELECT id FROM p)"
        );
        Ok(self.conn.query_row(&sql, [], |r| r.get::<_, i64>(0))? as u64)
    }

    /// Full re-check (`resync`): every feed is pulled again from the start at the next cycle
    /// (changes already applied are no-ops; the planner compares everything again).
    pub fn reset_feeds(&self) -> Result<()> {
        self.conn.execute("UPDATE feeds SET last_seq = '0'", [])?;
        Ok(())
    }

    /// Cache entries `(id, path, size)` of the files under `id` (or of `id` itself). Local
    /// edits waiting to be sent are not in the cache (pending folder): never returned.
    pub fn cache_entries_under(&self, id: &str) -> Result<Vec<(String, String, u64)>> {
        let sql = "WITH RECURSIVE t(id, kind) AS ( \
               SELECT id, kind FROM nodes WHERE id = ?1 \
               UNION ALL SELECT n.id, n.kind FROM t CROSS JOIN nodes n ON n.vis_parent = t.id \
                 WHERE coalesce(n.l_trashed, n.trashed) = 0 AND t.kind = 'directory') \
             SELECT c.id, c.path, c.size FROM cache c WHERE c.id IN (SELECT id FROM t)";
        let mut st = self.conn.prepare(sql)?;
        let rows = st.query_map(params![id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u64))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[cfg(test)]
mod tests {
    use crate::store::{CacheEntry, Store};

    fn page(json: serde_json::Value) -> crate::model::ChangesPage {
        let mut p: crate::model::ChangesPage = serde_json::from_value(json).unwrap();
        p.fill_ids();
        p
    }

    #[test]
    fn subtree_stats_and_cache_views() {
        let mut s = Store::open_in_memory().unwrap();
        let docs = serde_json::json!({"last_seq": "3-x", "pending": 0, "results": [
            {"id": "io.cozy.files.root-dir", "seq": "1-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "io.cozy.files.root-dir", "_rev": "1-a", "type": "directory", "name": "", "path": "/"}},
            {"id": "d1", "seq": "2-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "d1", "_rev": "1-a", "type": "directory", "name": "Projets", "dir_id": "io.cozy.files.root-dir", "path": "/Projets"}},
            {"id": "d2", "seq": "2-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "d2", "_rev": "1-a", "type": "directory", "name": "Sous", "dir_id": "d1", "path": "/Projets/Sous"}},
            {"id": "f1", "seq": "3-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "f1", "_rev": "1-a", "type": "file", "name": "a.txt", "dir_id": "d1", "size": "10", "md5sum": "m1"}},
            {"id": "f2", "seq": "3-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "f2", "_rev": "1-a", "type": "file", "name": "b.txt", "dir_id": "d2", "size": "30", "md5sum": "m2"}}
        ]});
        s.apply_page(crate::PERSONAL_FEED, &page(docs)).unwrap();
        let st = s.subtree_stats("d1").unwrap();
        assert_eq!(
            (
                st.files,
                st.bytes,
                st.available,
                st.pinned_below,
                st.has_dirs
            ),
            (2, 40, 0, 0, true)
        );
        s.cache_put(&CacheEntry {
            id: "f2".into(),
            rev: "1-a".into(),
            md5: "m2".into(),
            size: 30,
            path: "/c/f2".into(),
        })
        .unwrap();
        let d2 = s.node_by_id("d2").unwrap().unwrap();
        s.set_pinned(d2.ino, true).unwrap();
        let st = s.subtree_stats("d1").unwrap();
        assert_eq!((st.available, st.pinned_below), (1, 1));
        assert!(!s.subtree_stats("d2").unwrap().has_dirs);
        assert_eq!(s.pinned_bytes().unwrap(), 30);
        let big = s.cache_largest(5).unwrap();
        assert_eq!(big.len(), 1);
        assert_eq!(big[0].path, "/Projets/Sous/b.txt");
        assert!(big[0].pinned);
        assert_eq!(s.cache_entries_under("d1").unwrap().len(), 1);
        assert!(s.cache_entries_under("f1").unwrap().is_empty());
    }
}
