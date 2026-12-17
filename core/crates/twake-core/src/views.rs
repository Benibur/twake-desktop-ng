//! Read-only views of the store for the UI (JSON-RPC `tree.list`, `cache.list`, status
//! figures): folder sizes and offline state, largest cached files, pinned bytes.

use crate::store::{NODE_COLS, Node, Store, V_TRASHED};
use crate::{PERSONAL_FEED, ROOT_DIR_ID, Result, TRASH_DIR_ID};
use rusqlite::{OptionalExtension, params};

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

/// Memo of [`Store::subtree_stats`]: a folder's aggregates cost a walk of its whole subtree
/// (about 0,3 s for the root of 100 000 items), and `tree.list` of the root asks for every
/// top-level folder, several times when the Drive window opens it (folders, then files, then
/// the folder document). Valid while nothing changed in the database: `PRAGMA data_version`
/// (commits of other connections: the engine, FUSE) and `total_changes()` (writes of this
/// connection) both unchanged.
#[derive(Default)]
pub(crate) struct StatsMemo {
    key: (i64, u64),
    map: std::collections::HashMap<String, SubtreeStats>,
}

/// Entries kept at most (one per folder listed; cleared when full).
const STATS_MEMO_MAX: usize = 50_000;

/// Lists of the Drive window offline (`files.query`, lot 8): the views of Twake Drive that are
/// not a folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilesView {
    /// Files of the personal drive, most recently modified first (`updated_at`, or the local
    /// edit).
    Recent,
    /// Files and folders marked as favourites (`cozyMetadata.favorite`).
    Favorites,
    /// Items with references (`referenced_by`), optionally of one type (`io.cozy.sharings`:
    /// shared folders and files).
    Referenced,
}

impl std::str::FromStr for FilesView {
    type Err = crate::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s {
            "recent" => Ok(Self::Recent),
            "favorites" => Ok(Self::Favorites),
            "referenced" => Ok(Self::Referenced),
            other => Err(crate::Error::Other(format!(
                "unknown view {other:?} (recent | favorites | referenced)"
            ))),
        }
    }
}

/// Attributes kept from the server documents for the Drive window (`file_meta`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FileMeta {
    pub favorite: bool,
    /// `referenced_by` as the server sent it (JSON array), empty when none.
    pub referenced_by: Vec<serde_json::Value>,
}

impl Store {
    fn stats_memo_key(&self) -> Result<(i64, u64)> {
        let v: i64 = self
            .conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        Ok((v, self.conn.total_changes()))
    }

    /// Favourite flag and references of item `id` (`tree.list`, `item.info`, `files.query`).
    pub fn file_meta(&self, id: &str) -> Result<FileMeta> {
        let row: Option<(bool, Option<String>)> = self
            .conn
            .prepare_cached("SELECT favorite, refs FROM file_meta WHERE id = ?1")?
            .query_row(params![id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((favorite, refs)) = row else {
            return Ok(FileMeta::default());
        };
        let referenced_by = refs
            .and_then(|j| serde_json::from_str::<Vec<serde_json::Value>>(&j).ok())
            .unwrap_or_default();
        Ok(FileMeta {
            favorite,
            referenced_by,
        })
    }

    /// Is `n` shown in the personal drive (every ancestor up to the root visible and not in
    /// the trash)? Items of shared drives and local-only folders are not.
    fn in_personal_tree(&self, n: &Node) -> Result<bool> {
        if n.feed != PERSONAL_FEED || n.trashed || n.id.starts_with("local.") {
            return Ok(false);
        }
        let mut pid = n.parent_id.clone();
        let mut guard = 0;
        while let Some(p) = pid {
            if p == ROOT_DIR_ID {
                return Ok(true);
            }
            if p == TRASH_DIR_ID || guard > 4096 {
                return Ok(false);
            }
            match self.node_by_id(&p)? {
                Some(d) if !d.trashed && !d.id.starts_with("local.") => pid = d.parent_id,
                _ => return Ok(false),
            }
            guard += 1;
        }
        Ok(false)
    }

    /// Items of a view of the Drive window (see [`FilesView`]), at most `limit` after skipping
    /// `offset` of them. `ref_type` restricts `Referenced` to one type of reference.
    pub fn files_view(
        &self,
        view: FilesView,
        ref_type: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<Node>> {
        let sql = match view {
            FilesView::Recent => format!(
                "SELECT {NODE_COLS} FROM nodes WHERE kind = 'file' AND {V_TRASHED} = 0 \
                 AND feed = ?1 ORDER BY coalesce(l_mtime, mtime) DESC, id"
            ),
            FilesView::Favorites => format!(
                "SELECT {NODE_COLS} FROM nodes WHERE {V_TRASHED} = 0 AND feed = ?1 \
                 AND id IN (SELECT id FROM file_meta WHERE favorite = 1) ORDER BY vis_name, id"
            ),
            FilesView::Referenced => format!(
                "SELECT {NODE_COLS} FROM nodes WHERE {V_TRASHED} = 0 AND feed = ?1 \
                 AND id IN (SELECT id FROM file_meta WHERE refs IS NOT NULL) ORDER BY vis_name, id"
            ),
        };
        let mut st = self.conn.prepare_cached(&sql)?;
        let mut rows = st.query(params![PERSONAL_FEED])?;
        let (mut out, mut skipped) = (Vec::new(), 0);
        while out.len() < limit {
            let Some(r) = rows.next()? else { break };
            let n = Node::from_row(r)?;
            if !self.in_personal_tree(&n)? {
                continue;
            }
            if let Some(t) = ref_type {
                let m = self.file_meta(&n.id)?;
                if !m.referenced_by.iter().any(|x| x["type"] == t) {
                    continue;
                }
            }
            if skipped < offset {
                skipped += 1;
                continue;
            }
            out.push(n);
        }
        Ok(out)
    }

    /// Sizes and offline state of the subtree rooted at `id`.
    pub fn subtree_stats(&self, id: &str) -> Result<SubtreeStats> {
        let key = self.stats_memo_key()?;
        {
            let mut m = self.stats_memo.borrow_mut();
            if m.key != key {
                m.key = key;
                m.map.clear();
            }
            if let Some(s) = m.map.get(id) {
                return Ok(*s);
            }
        }
        let s = self.subtree_stats_uncached(id)?;
        let mut m = self.stats_memo.borrow_mut();
        if m.map.len() >= STATS_MEMO_MAX {
            m.map.clear();
        }
        m.map.insert(id.to_owned(), s);
        Ok(s)
    }

    fn subtree_stats_uncached(&self, id: &str) -> Result<SubtreeStats> {
        // The walk carries the columns it needs (no second lookup of each row by id: about
        // 30 % less on 100 000 items).
        let sql = "WITH RECURSIVE t(id, kind, size, md5, l_md5, pinned) AS ( \
               SELECT id, kind, coalesce(l_size, size), md5, l_md5, 0 FROM nodes WHERE id = ?1 \
               UNION ALL SELECT n.id, n.kind, coalesce(n.l_size, n.size), n.md5, n.l_md5, n.pinned \
                 FROM t CROSS JOIN nodes n ON n.vis_parent = t.id \
                 WHERE coalesce(n.l_trashed, n.trashed) = 0 AND n.id != ?2 AND t.kind = 'directory') \
             SELECT count(*) FILTER (WHERE kind = 'file'), \
                    coalesce(sum(CASE WHEN kind = 'file' THEN size END), 0), \
                    count(*) FILTER (WHERE kind = 'file' AND (l_md5 IS NOT NULL OR id LIKE 'tmp-%' \
                      OR size = 0 OR EXISTS (SELECT 1 FROM cache c WHERE c.id = t.id AND c.md5 = t.md5))), \
                    count(*) FILTER (WHERE pinned = 1) \
             FROM t";
        let (files, bytes, available, pinned_below) =
            self.conn
                .prepare_cached(sql)?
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

    /// md5 of the cached contents of the children of `dir_id`: one query for a whole folder
    /// (`tree.list`), instead of one per file. Use with [`Store::is_available_among`].
    pub fn cached_md5_of_children(
        &self,
        dir_id: &str,
    ) -> Result<std::collections::HashMap<String, String>> {
        let mut st = self.conn.prepare_cached(
            "SELECT c.id, c.md5 FROM nodes n CROSS JOIN cache c ON c.id = n.id \
             WHERE n.vis_parent = ?1",
        )?;
        let rows = st.query_map(params![dir_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// [`Store::is_available`] for a child of a folder whose cached contents were read by
    /// [`Store::cached_md5_of_children`].
    pub fn is_available_among(
        n: &Node,
        cached: &std::collections::HashMap<String, String>,
    ) -> bool {
        n.local_content
            || n.is_tmp()
            || n.size == 0
            || matches!(cached.get(&n.id), Some(m) if Some(m) == n.remote.md5.as_ref())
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
    fn drive_window_views() {
        use crate::views::FilesView;
        let mut s = Store::open_in_memory().unwrap();
        let docs = serde_json::json!({"last_seq": "9-x", "pending": 0, "results": [
            {"id": "d1", "seq": "1-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "d1", "_rev": "1-a", "type": "directory", "name": "Projets", "dir_id": "io.cozy.files.root-dir", "path": "/Projets",
              "referenced_by": [{"type": "io.cozy.sharings", "id": "s1"}]}},
            {"id": "f1", "seq": "2-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "f1", "_rev": "1-a", "type": "file", "name": "old.txt", "dir_id": "d1", "size": "1", "md5sum": "m", "updated_at": "2026-01-01T00:00:00Z",
              "cozyMetadata": {"favorite": true}}},
            {"id": "f2", "seq": "3-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "f2", "_rev": "1-a", "type": "file", "name": "new.txt", "dir_id": "io.cozy.files.root-dir", "size": "1", "md5sum": "m", "updated_at": "2026-06-01T00:00:00Z",
              "referenced_by": [{"type": "io.cozy.apps", "id": "io.cozy.apps/photos"}]}},
            {"id": "t", "seq": "4-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "t", "_rev": "1-a", "type": "directory", "name": "Gone", "dir_id": "io.cozy.files.trash-dir", "path": "/.cozy_trash/Gone"}},
            {"id": "f3", "seq": "5-x", "changes": [{"rev": "1-a"}], "doc": {"_id": "f3", "_rev": "1-a", "type": "file", "name": "in-trash.txt", "dir_id": "t", "size": "1", "md5sum": "m", "updated_at": "2026-12-01T00:00:00Z",
              "cozyMetadata": {"favorite": true}}}
        ]});
        s.apply_page(crate::PERSONAL_FEED, &page(docs)).unwrap();
        let names = |v: Vec<crate::store::Node>| v.into_iter().map(|n| n.name).collect::<Vec<_>>();
        // Most recent first; a file below a trashed folder is not in the personal tree.
        assert_eq!(
            names(s.files_view(FilesView::Recent, None, 10, 0).unwrap()),
            ["new.txt", "old.txt"]
        );
        assert_eq!(
            names(s.files_view(FilesView::Recent, None, 1, 1).unwrap()),
            ["old.txt"]
        );
        assert_eq!(
            names(s.files_view(FilesView::Favorites, None, 10, 0).unwrap()),
            ["old.txt"]
        );
        assert_eq!(
            names(s.files_view(FilesView::Referenced, None, 10, 0).unwrap()),
            ["Projets", "new.txt"]
        );
        assert_eq!(
            names(
                s.files_view(FilesView::Referenced, Some("io.cozy.sharings"), 10, 0)
                    .unwrap()
            ),
            ["Projets"]
        );
        let m = s.file_meta("d1").unwrap();
        assert!(!m.favorite);
        assert_eq!(m.referenced_by[0]["id"], "s1");
        assert!(s.file_meta("f1").unwrap().favorite);
        // Unfavourited on the server (new revision without the flag): the row goes.
        let docs = serde_json::json!({"last_seq": "10-x", "pending": 0, "results": [
            {"id": "f1", "seq": "10-x", "changes": [{"rev": "2-b"}], "doc": {"_id": "f1", "_rev": "2-b", "type": "file", "name": "old.txt", "dir_id": "d1", "size": "1", "md5sum": "m", "updated_at": "2026-01-01T00:00:00Z"}}
        ]});
        s.apply_page(crate::PERSONAL_FEED, &page(docs)).unwrap();
        assert!(
            s.files_view(FilesView::Favorites, None, 10, 0)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            s.file_meta("f1").unwrap(),
            crate::views::FileMeta::default()
        );
        assert!("other".parse::<FilesView>().is_err());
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
        // Availability of a folder's children in one query, same answer as one by one.
        let cached = s.cached_md5_of_children("d2").unwrap();
        let f2 = s.node_by_id("f2").unwrap().unwrap();
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        assert!(Store::is_available_among(&f2, &cached) && s.is_available(&f2).unwrap());
        let cached = s.cached_md5_of_children("d1").unwrap();
        assert!(!Store::is_available_among(&f1, &cached) && !s.is_available(&f1).unwrap());
    }

    /// The memo of `subtree_stats` follows the writes of another connection (the engine
    /// writes, the JSON-RPC connection reads).
    #[test]
    fn subtree_stats_memo_sees_other_connections() {
        let dir = std::env::temp_dir().join(format!("twake-views-memo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("twake.db");
        let mut w = Store::open(&db).unwrap();
        let r = Store::open(&db).unwrap();
        let doc = |id: &str, kind: &str, parent: &str, seq: &str| {
            serde_json::json!({"id": id, "seq": seq, "changes": [{"rev": "1-a"}], "doc": {"_id": id, "_rev": "1-a",
                "type": kind, "name": id, "dir_id": parent, "size": "5", "md5sum": "m"}})
        };
        let root = serde_json::json!({"id": "io.cozy.files.root-dir", "seq": "1-x", "changes": [{"rev": "1-a"}],
            "doc": {"_id": "io.cozy.files.root-dir", "_rev": "1-a", "type": "directory", "name": "", "path": "/"}});
        let p1 = serde_json::json!({"last_seq": "2-x", "pending": 0, "results": [root,
            doc("d", "directory", "io.cozy.files.root-dir", "2-x"), doc("a", "file", "d", "2-x")]});
        w.apply_page(crate::PERSONAL_FEED, &page(p1)).unwrap();
        assert_eq!(r.subtree_stats("d").unwrap().files, 1);
        assert_eq!(r.subtree_stats("d").unwrap().files, 1); // memo
        let p2 = serde_json::json!({"last_seq": "3-x", "pending": 0, "results": [doc("b", "file", "d", "3-x")]});
        w.apply_page(crate::PERSONAL_FEED, &page(p2)).unwrap();
        assert_eq!(r.subtree_stats("d").unwrap().files, 2);
        drop((w, r));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
