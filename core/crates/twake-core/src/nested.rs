//! Nested shared drives (P50, analysis M3): a shared drive whose root lies inside another
//! place the account sees is shown **once**, at that place, like cozy-desktop and Drive web do;
//! « Drives partagés » gets a local, read-only **link** to it instead of a second copy.
//!
//! Two enclosures:
//! - **another shared drive** we are a member of (same owner, same ids): the enclosing drive's
//!   changes feed already reports the nested drive's root and content (it filters by path).
//!   The rows stay attributed to the enclosing feed (one row per id, one download); the nested
//!   drive's own feed is not read while it is enclosed. Writes inside go through the
//!   enclosing drive's routes, which cozy-stack authorizes on the *effective* access (rights of
//!   every drive on the path added up), so a writable drive nested in a read-only one stays
//!   writable ([`Store::is_read_only`]).
//! - **a folder shared with us** (synchronized sharing): its content is replicated into the
//!   personal drive under ids XORed with the sharing's key (`cozy-stack model/sharing/files.go`,
//!   `XorID`). The replica of the drive's root is recognized by that relation (a 64-bit check,
//!   no network): the drive's own rows are then dropped (once they have no local change) and
//!   its feed is not read; the replica is the one representation.
//!
//! The enclosure ends when the enclosing drive is left ([`crate::recovery::retire_share`]) or
//! when the owner moves the nested root out of it (its deletion reported by the enclosing feed):
//! the subtree is then **handed over** to the nested drive (same rows, inodes, cache and pins),
//! its root goes back under « Drives partagés », and its feed is read again from where it
//! stopped (or from the start). For a folder enclosure, the drive is pulled again from the start.
//!
//! The links are recomputed after each pull ([`Store::refresh_drive_links`]) and kept in
//! `drive_links`, read by the mount (Linux: symbolic links, never uploaded: they are not rows of
//! `nodes`) and by the local API (`drives.links`, for the other platforms' file systems).

use crate::store::Store;
use crate::{PERSONAL_FEED, Result, SHARED_DRIVES_DIR_ID, drive_feed, drive_of};
use rusqlite::{Connection, OptionalExtension, params};

/// Inode numbers of the links in the mount: this bit set on the inode of the link's target
/// (row inodes come from an AUTOINCREMENT counter, far below).
pub const LINK_INO_FLAG: u64 = 1 << 60;

/// A link in « Drives partagés » to a shared drive shown inside another place.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DriveLink {
    pub sharing_id: String,
    /// Local name of the link in « Drives partagés » (the drive's name, made unique).
    pub name: String,
    /// Server id of the row shown for the drive's root (the root itself for a drive in a
    /// drive, its replica for a drive in a shared folder).
    pub target_id: String,
    /// `drive:<sharing id>` (enclosing shared drive) or `folder:<sharing id>` (folder sharing).
    pub enclosure: String,
}

/// What [`Store::refresh_drive_links`] changed.
#[derive(Debug, Default)]
pub struct LinksRefresh {
    pub changed: bool,
    /// Inodes of the rows dropped (a drive found inside a shared folder).
    pub gone: Vec<u64>,
    /// Cache files made obsolete by those rows.
    pub obsolete: Vec<String>,
}

/// True when `replica` is `owner` XORed with some sharing key: cozy-stack transforms every
/// hexadecimal digit of an id with a 16-nibble key (position modulo 16) and leaves the other
/// characters. With 32-digit ids, the second half must agree with the key the first half
/// gives: a chance match is 1 in 2^64.
pub fn xor_related(owner: &str, replica: &str) -> bool {
    let (a, b) = (owner.as_bytes(), replica.as_bytes());
    if a.len() != b.len() || a.len() < 32 || owner == replica {
        return false;
    }
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut key: [Option<u8>; 16] = [None; 16];
    let mut checked = 0;
    for (i, (&x, &y)) in a.iter().zip(b).enumerate() {
        match (hex(x), hex(y)) {
            (Some(x), Some(y)) => {
                let k = x ^ y;
                match key[i % 16] {
                    None => key[i % 16] = Some(k),
                    Some(prev) if prev == k => checked += 1,
                    Some(_) => return false,
                }
            }
            (None, None) if x == y => {}
            _ => return false,
        }
    }
    checked >= 16
}

/// Local name for the root of drive `root_id` under « Drives partagés »: see
/// [`Store::drive_local_name`].
pub(crate) fn drive_local_name_in(
    conn: &Connection,
    root_id: &str,
    desired: &str,
) -> Result<String> {
    let mut st = conn
        .prepare_cached("SELECT id, name FROM nodes WHERE parent_id = ?1 AND kind = 'directory'")?;
    let rows: Vec<(String, String)> = st
        .query_map(params![SHARED_DRIVES_DIR_ID], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut current = None;
    let mut taken = std::collections::HashSet::new();
    for (id, name) in rows {
        if id == root_id {
            current = Some(name);
        } else {
            taken.insert(crate::names::fold_key(&name));
        }
    }
    Ok(unique_name(desired, current.as_deref(), &taken))
}

/// `desired`, or `current` when it is still `desired` or one of its numbered forms, unless
/// taken (compared with [`crate::names::fold_key`]); else « desired (2) », « (3) »…
fn unique_name(
    desired: &str,
    current: Option<&str>,
    taken: &std::collections::HashSet<String>,
) -> String {
    let derived = |c: &str| {
        c == desired
            || c.strip_prefix(desired)
                .and_then(|r| r.strip_prefix(" ("))
                .and_then(|r| r.strip_suffix(')'))
                .is_some_and(|n| n.parse::<u32>().is_ok())
    };
    if let Some(c) = current
        && derived(c)
        && !taken.contains(&crate::names::fold_key(c))
    {
        return c.to_owned();
    }
    if !taken.contains(&crate::names::fold_key(desired)) {
        return desired.to_owned();
    }
    let mut i = 2;
    loop {
        let c = format!("{desired} ({i})");
        if !taken.contains(&crate::names::fold_key(&c)) {
            return c;
        }
        i += 1;
    }
}

/// Drive whose root is row `id`, when it is another drive than `feed`'s and the row is still
/// attributed to `feed` (a drive nested in the drive of `feed`).
pub(crate) fn nested_root_of(conn: &Connection, id: &str, feed: &str) -> Result<Option<String>> {
    let Some(outer) = drive_of(feed) else {
        return Ok(None);
    };
    Ok(conn
        .query_row(
            "SELECT s.sharing_id FROM shares s JOIN nodes n ON n.id = s.root_id \
             WHERE s.root_id = ?1 AND s.kind = 'drive' AND s.sharing_id != ?2 AND n.feed = ?3",
            params![id, outer, feed],
            |r| r.get(0),
        )
        .optional()?)
}

/// Hands the subtree of the root of drive `sid` (nested until now in the drive of
/// `from_feed`) over to the drive itself: same rows (inodes, cache, pins), attributed to the
/// drive's feed, the root under « Drives partagés » with the drive's local name. `seq` is the
/// `local_seq` given to the rows written (the caller keeps the counter).
pub(crate) fn hand_over(
    conn: &Connection,
    sid: &str,
    from_feed: &str,
    seq: i64,
) -> Result<Option<String>> {
    let share: Option<(String, String)> = conn
        .query_row(
            "SELECT root_id, name FROM shares WHERE sharing_id = ?1 AND kind = 'drive'",
            params![sid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((root, desired)) = share else {
        return Ok(None);
    };
    let feed = drive_feed(sid);
    conn.execute(
        "INSERT OR IGNORE INTO nodes (id, parent_id, name, kind, rev, local_seq, feed) \
         VALUES (?1, ?2, ?3, 'directory', 'local', ?4, 'local')",
        params![
            SHARED_DRIVES_DIR_ID,
            crate::ROOT_DIR_ID,
            crate::SHARED_DRIVES_DIR_NAME,
            seq
        ],
    )?;
    let name = drive_local_name_in(conn, &root, &desired)?;
    let moved = conn.execute(
        "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT n.id FROM d CROSS JOIN nodes n \
           ON n.parent_id = d.id WHERE n.kind = 'directory') \
         UPDATE nodes SET feed = ?2, local_seq = ?4 \
         WHERE (id = ?1 OR parent_id IN (SELECT id FROM d)) AND feed = ?3",
        params![root, feed, from_feed, seq],
    )?;
    conn.execute(
        "UPDATE nodes SET parent_id = ?2, name = ?3, trashed = 0, local_seq = ?4 WHERE id = ?1",
        params![root, SHARED_DRIVES_DIR_ID, name, seq],
    )?;
    conn.execute(
        "DELETE FROM drive_links WHERE sharing_id = ?1",
        params![sid],
    )?;
    tracing::info!(drive = %desired, rows = moved, from = from_feed,
        "nested shared drive no longer inside the other drive: shown under « Drives partagés »");
    Ok(Some(root))
}

impl Store {
    /// The place a shared drive is shown in when it lies inside another one we see (P50):
    /// `drive:<id>` of the enclosing drive, `folder:<id>` of an enclosing folder sharing;
    /// None for a drive shown under « Drives partagés ».
    pub fn drive_enclosure(&self, sid: &str) -> Result<Option<String>> {
        if let Some(feed) = self.enclosing_drive(sid)? {
            return Ok(Some(feed));
        }
        Ok(self
            .conn
            .query_row(
                "SELECT enclosure FROM drive_links WHERE sharing_id = ?1 AND enclosure LIKE 'folder:%'",
                params![sid],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Feed of the drive that brought the root of drive `sid` (another drive we are a member
    /// of), if any.
    fn enclosing_drive(&self, sid: &str) -> Result<Option<String>> {
        let feed: Option<String> = self
            .conn
            .query_row(
                "SELECT n.feed FROM shares s JOIN nodes n ON n.id = s.root_id \
                 WHERE s.sharing_id = ?1 AND s.kind = 'drive'",
                params![sid],
                |r| r.get(0),
            )
            .optional()?;
        let Some(feed) = feed else {
            return Ok(None);
        };
        let Some(outer) = drive_of(&feed) else {
            return Ok(None);
        };
        if outer == sid {
            return Ok(None);
        }
        let recorded: bool = self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM shares WHERE sharing_id = ?1 AND kind = 'drive')",
            params![outer],
            |r| r.get(0),
        )?;
        Ok(recorded.then_some(feed))
    }

    /// The links of « Drives partagés » to nested drives, by name.
    pub fn drive_links(&self) -> Result<Vec<DriveLink>> {
        let mut st = self.conn.prepare_cached(
            "SELECT sharing_id, name, target_id, enclosure FROM drive_links ORDER BY name",
        )?;
        let rows = st.query_map([], |r| {
            Ok(DriveLink {
                sharing_id: r.get(0)?,
                name: r.get(1)?,
                target_id: r.get(2)?,
                enclosure: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Path (from the root of the mount, "/a/b") of the target of a link, if it is visible.
    pub fn link_target_path(&self, link: &DriveLink) -> Result<Option<String>> {
        let Some(n) = self.node_by_id(&link.target_id)? else {
            return Ok(None);
        };
        let chain = self.ancestors(&n)?;
        if n.trashed || chain.iter().any(|a| a.trashed) {
            return Ok(None);
        }
        let reached_root = chain
            .last()
            .map_or(n.parent_id.as_deref(), |a| a.parent_id.as_deref())
            == Some(crate::ROOT_DIR_ID);
        if !reached_root {
            return Ok(None);
        }
        Ok(Some(self.path_of(&n)?))
    }

    /// Recomputes which shared drives lie inside another place we see, and their links in
    /// « Drives partagés » (module doc). A drive found inside a folder shared with us loses
    /// its own rows (once none has a local change: until then it stays where it is).
    pub fn refresh_drive_links(&mut self) -> Result<LinksRefresh> {
        let drives: Vec<(String, String, String)> = {
            let mut st = self.conn.prepare_cached(
                "SELECT sharing_id, root_id, name FROM shares WHERE kind = 'drive' ORDER BY sharing_id",
            )?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        let folders: Vec<(String, String)> = {
            let mut st = self
                .conn
                .prepare_cached("SELECT sharing_id, root_id FROM shares WHERE kind = 'folder'")?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        // (sharing id, target id, enclosure, desired name)
        let mut want: Vec<(String, String, String, String)> = Vec::new();
        let mut replica_dirs: Option<Vec<String>> = None;
        let mut out = LinksRefresh::default();
        for (sid, root, name) in drives {
            if let Some(feed) = self.enclosing_drive(&sid)? {
                want.push((sid, root, feed, name));
                continue;
            }
            if folders.is_empty() {
                continue;
            }
            let dirs = match &replica_dirs {
                Some(d) => d,
                None => {
                    let mut st = self.conn.prepare_cached(
                        "SELECT id FROM nodes WHERE kind = 'directory' AND feed = ?1 AND length(id) = ?2",
                    )?;
                    let v = st
                        .query_map(params![PERSONAL_FEED, root.len() as i64], |r| r.get(0))?
                        .collect::<rusqlite::Result<Vec<String>>>()?;
                    replica_dirs.insert(v)
                }
            };
            let Some(replica) = dirs.iter().find(|d| xor_related(&root, d)).cloned() else {
                continue;
            };
            let chain = self.ancestors_by_id(&replica)?;
            let Some((fsid, _)) = folders
                .iter()
                .find(|(_, froot)| chain.iter().any(|a| a.id == *froot))
            else {
                continue;
            };
            let feed = drive_feed(&sid);
            let has_rows: bool = self.conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM nodes WHERE feed = ?1)",
                params![feed],
                |r| r.get(0),
            )?;
            if has_rows {
                let busy: bool = self.conn.query_row(
                    "SELECT EXISTS (SELECT 1 FROM nodes n WHERE n.feed = ?1 AND (n.id LIKE 'tmp-%' \
                       OR n.l_parent_id IS NOT NULL OR n.l_name IS NOT NULL OR n.l_md5 IS NOT NULL \
                       OR n.l_trashed IS NOT NULL OR EXISTS (SELECT 1 FROM ops o WHERE o.ino = n.ino)))",
                    params![feed],
                    |r| r.get(0),
                )?;
                if busy {
                    tracing::info!(drive = %name, "shared drive inside a shared folder: kept apart until its local changes are sent");
                    continue;
                }
                let (gone, obsolete) = self.transaction(|tx| {
                    let obsolete: Vec<String> = {
                        let mut st = tx.prepare(
                            "DELETE FROM cache WHERE id IN (SELECT id FROM nodes WHERE feed = ?1) RETURNING path",
                        )?;
                        st.query_map(params![feed], |r| r.get(0))?
                            .collect::<rusqlite::Result<_>>()?
                    };
                    let gone: Vec<u64> = {
                        let mut st = tx.prepare("DELETE FROM nodes WHERE feed = ?1 RETURNING ino")?;
                        st.query_map(params![feed], |r| r.get::<_, i64>(0).map(|i| i as u64))?
                            .collect::<rusqlite::Result<_>>()?
                    };
                    tx.execute("DELETE FROM feeds WHERE feed = ?1", params![feed])?;
                    tx.execute("DELETE FROM deferred_deletes WHERE feed = ?1", params![feed])?;
                    crate::store::bump_seq(tx)?;
                    Ok((gone, obsolete))
                })?;
                tracing::info!(drive = %name, rows = gone.len(),
                    "shared drive inside a folder shared with us: shown there only");
                out.gone.extend(gone);
                out.obsolete.extend(obsolete);
            } else {
                // Its feed position too: read again from the start if it comes out.
                self.conn
                    .execute("DELETE FROM feeds WHERE feed = ?1", params![feed])?;
            }
            want.push((sid, replica, format!("folder:{fsid}"), name));
        }
        let before = self.drive_links()?;
        // Names: unique among the drives shown in « Drives partagés » and the other links;
        // a link keeps its name while it fits.
        let mut taken: std::collections::HashSet<String> = {
            let mut st = self
                .conn
                .prepare_cached("SELECT name FROM nodes WHERE parent_id = ?1")?;
            st.query_map(params![SHARED_DRIVES_DIR_ID], |r| r.get::<_, String>(0))?
                .map(|r| r.map(|n| crate::names::fold_key(&n)))
                .collect::<rusqlite::Result<_>>()?
        };
        want.sort_by_key(|w| !before.iter().any(|b| b.sharing_id == w.0));
        let mut links = Vec::new();
        for (sid, target, enclosure, desired) in want {
            let current = before
                .iter()
                .find(|b| b.sharing_id == sid)
                .map(|b| b.name.as_str());
            let name = unique_name(&desired, current, &taken);
            taken.insert(crate::names::fold_key(&name));
            links.push(DriveLink {
                sharing_id: sid,
                name,
                target_id: target,
                enclosure,
            });
        }
        links.sort_by(|a, b| a.name.cmp(&b.name));
        if links != before {
            out.changed = true;
            let has_links = !links.is_empty();
            self.transaction(|tx| {
                tx.execute("DELETE FROM drive_links", [])?;
                for l in &links {
                    tx.execute(
                        "INSERT INTO drive_links (sharing_id, name, target_id, enclosure) \
                         VALUES (?1, ?2, ?3, ?4)",
                        params![l.sharing_id, l.name, l.target_id, l.enclosure],
                    )?;
                }
                let seq = crate::store::bump_seq(tx)?;
                if has_links {
                    tx.execute(
                        "INSERT OR IGNORE INTO nodes (id, parent_id, name, kind, rev, local_seq, feed) \
                         VALUES (?1, ?2, ?3, 'directory', 'local', ?4, 'local')",
                        params![
                            SHARED_DRIVES_DIR_ID,
                            crate::ROOT_DIR_ID,
                            crate::SHARED_DRIVES_DIR_NAME,
                            seq
                        ],
                    )?;
                }
                // The listing of « Drives partagés » changed (kernel cache, UI).
                tx.execute(
                    "UPDATE nodes SET local_seq = ?2 WHERE id = ?1",
                    params![SHARED_DRIVES_DIR_ID, seq],
                )?;
                Ok(())
            })?;
            for l in &links {
                if !before.iter().any(|b| b.sharing_id == l.sharing_id) {
                    tracing::info!(drive = %l.name, enclosure = %l.enclosure,
                        "shared drive inside another place: shown there, link in « Drives partagés »");
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Change, ChangesPage, FileDoc};
    use crate::store::Share;

    fn change(doc: serde_json::Value) -> Change {
        let id = doc["_id"].as_str().unwrap().to_owned();
        Change {
            id,
            seq: "1".into(),
            deleted: false,
            doc: Some(serde_json::from_value::<FileDoc>(doc).unwrap()),
            changes: Vec::new(),
        }
    }

    fn dir(id: &str, parent: &str, name: &str, rev: &str) -> Change {
        change(
            serde_json::json!({"_id": id, "_rev": rev, "type": "directory", "name": name,
            "dir_id": parent, "path": format!("/{name}")}),
        )
    }

    fn file(id: &str, parent: &str, name: &str) -> Change {
        change(
            serde_json::json!({"_id": id, "_rev": "1-f", "type": "file", "name": name,
            "dir_id": parent, "size": 3, "md5sum": "aaaa"}),
        )
    }

    fn deleted(id: &str) -> Change {
        Change {
            id: id.into(),
            seq: "9".into(),
            deleted: true,
            doc: None,
            changes: Vec::new(),
        }
    }

    fn page(results: Vec<Change>, seq: &str) -> ChangesPage {
        ChangesPage {
            last_seq: seq.into(),
            pending: 0,
            results,
        }
    }

    fn drive(s: &mut Store, sid: &str, root: &str, name: &str, ro: bool) {
        s.upsert_share(&Share {
            sharing_id: sid.into(),
            kind: "drive".into(),
            root_id: root.into(),
            name: name.into(),
            read_only: ro,
            owner: Some("Alice".into()),
            instance: Some("https://alice.example".into()),
        })
        .unwrap();
        if s.drive_enclosure(sid).unwrap().is_none() {
            let local = s.drive_local_name(root, name).unwrap();
            s.ensure_drive_root(sid, root, &local).unwrap();
        }
    }

    /// Outer drive O (root "oroot") with folder "Équipe/Compta" = root of drive N.
    fn outer_page() -> ChangesPage {
        page(
            vec![
                dir("oroot", "alice-root", "Équipe", "1-o"),
                dir("nroot", "oroot", "Compta", "1-n"),
                file("f1", "nroot", "budget.ods"),
                dir("sub", "nroot", "2026", "1-s"),
                file("f2", "sub", "bilan.ods"),
                file("f3", "oroot", "charte.txt"),
            ],
            "10-o",
        )
    }

    fn nested_page() -> ChangesPage {
        page(
            vec![
                dir("nroot", "oroot", "Compta", "1-n"),
                file("f1", "nroot", "budget.ods"),
                dir("sub", "nroot", "2026", "1-s"),
                file("f2", "sub", "bilan.ods"),
                deleted("f3"), // outside the nested drive: reported as deleted
            ],
            "10-n",
        )
    }

    fn names_under(s: &Store, id: &str) -> Vec<String> {
        s.children(id)
            .unwrap()
            .into_iter()
            .map(|n| n.name)
            .collect()
    }

    fn setup(order_nested_first: bool) -> Store {
        let mut s = Store::open_in_memory().unwrap();
        drive(&mut s, "O", "oroot", "Drive Équipe", true);
        drive(&mut s, "N", "nroot", "Drive Compta", false);
        let pulls: Vec<(&str, ChangesPage)> = if order_nested_first {
            vec![("drive:N", nested_page()), ("drive:O", outer_page())]
        } else {
            vec![("drive:O", outer_page()), ("drive:N", nested_page())]
        };
        for (feed, p) in pulls {
            // What pull_feed does: a nested drive's feed is not read.
            if s.drive_enclosure(drive_of(feed).unwrap())
                .unwrap()
                .is_some()
            {
                continue;
            }
            s.apply_page(feed, &p).unwrap();
        }
        s.apply_deferred_deletes(&Default::default()).unwrap();
        s.refresh_drive_links().unwrap();
        s
    }

    #[test]
    fn xor_relation_of_replica_ids() {
        let owner = "aae62886e79611ef8381fb83ff72e425";
        let key = [3u8, 9, 0, 15, 1, 2, 7, 4, 5, 6, 8, 10, 11, 12, 13, 14];
        let xored: String = owner
            .chars()
            .enumerate()
            .map(|(i, c)| {
                let v = c.to_digit(16).unwrap() as u8 ^ key[i % 16];
                std::char::from_digit(v as u32, 16).unwrap()
            })
            .collect();
        assert!(xor_related(owner, &xored));
        assert!(xor_related(&xored, owner));
        // Another id, or a broken second half: no.
        assert!(!xor_related(owner, "bbe62886e79611ef8381fb83ff72e425"));
        let mut broken = xored.clone().into_bytes();
        broken[20] = if broken[20] == b'0' { b'1' } else { b'0' };
        assert!(!xor_related(owner, std::str::from_utf8(&broken).unwrap()));
        assert!(!xor_related(owner, owner));
        assert!(!xor_related("short", "shore"));
    }

    #[test]
    fn nested_drive_shown_once_inside_the_enclosing_drive() {
        for nested_first in [false, true] {
            let s = setup(nested_first);
            // One representation: inside « Drive Équipe », not under « Drives partagés ».
            assert_eq!(
                names_under(&s, SHARED_DRIVES_DIR_ID),
                vec!["Drive Équipe".to_owned()],
                "nested first: {nested_first}"
            );
            let n = s.node_by_id("nroot").unwrap().unwrap();
            assert_eq!(n.parent_id.as_deref(), Some("oroot"));
            assert_eq!(n.name, "Compta");
            // Every row of the nested drive belongs to the enclosing feed (one row per id).
            for id in ["nroot", "f1", "sub", "f2", "f3"] {
                assert_eq!(s.node_by_id(id).unwrap().unwrap().feed, "drive:O", "{id}");
            }
            assert_eq!(s.drive_enclosure("N").unwrap().as_deref(), Some("drive:O"));
            assert!(s.drive_enclosure("O").unwrap().is_none());
            // The nested drive's feed is no longer read.
            assert_eq!(s.feeds_to_pull().unwrap(), vec!["personal", "drive:O"]);
            // The link.
            let links = s.drive_links().unwrap();
            assert_eq!(links.len(), 1);
            assert_eq!(links[0].name, "Drive Compta");
            assert_eq!(links[0].target_id, "nroot");
            assert_eq!(
                s.link_target_path(&links[0]).unwrap().as_deref(),
                Some("/Drives partagés/Drive Équipe/Compta")
            );
        }
    }

    #[test]
    fn writable_nested_drive_inside_a_read_only_one() {
        let s = setup(false);
        let f3 = s.node_by_id("f3").unwrap().unwrap();
        let f2 = s.node_by_id("f2").unwrap().unwrap();
        let nroot = s.node_by_id("nroot").unwrap().unwrap();
        assert!(s.is_read_only(&f3).unwrap(), "outer drive: read-only");
        assert!(
            !s.is_read_only(&f2).unwrap(),
            "inside the writable nested drive"
        );
        assert!(!s.is_read_only(&nroot).unwrap());
    }

    #[test]
    fn root_moved_out_of_the_enclosing_drive_is_handed_over() {
        let mut s = setup(false);
        let ino_f2 = s.node_by_id("f2").unwrap().unwrap().ino;
        s.set_pinned(ino_f2, true).unwrap();
        // The owner moves « Compta » out of « Équipe »: the outer feed reports the folders
        // (paths rewritten) as deleted, not the files.
        s.apply_page(
            "drive:O",
            &page(vec![deleted("sub"), deleted("nroot")], "11-o"),
        )
        .unwrap();
        s.apply_deferred_deletes(&Default::default()).unwrap();
        s.refresh_drive_links().unwrap();
        assert!(s.drive_links().unwrap().is_empty());
        assert_eq!(
            names_under(&s, SHARED_DRIVES_DIR_ID),
            vec!["Drive Compta".to_owned(), "Drive Équipe".to_owned()]
        );
        for id in ["nroot", "f1", "sub", "f2"] {
            assert_eq!(s.node_by_id(id).unwrap().unwrap().feed, "drive:N", "{id}");
        }
        let f2 = s
            .resolve("/Drives partagés/Drive Compta/2026/bilan.ods")
            .unwrap()
            .unwrap();
        assert_eq!(f2.ino, ino_f2, "same row: inode and pin kept");
        assert!(f2.pinned);
        assert_eq!(
            s.feeds_to_pull().unwrap(),
            vec!["personal", "drive:N", "drive:O"]
        );
        // Its feed goes on from where it stopped: nothing changes.
        s.apply_page("drive:N", &nested_page()).unwrap();
        s.apply_deferred_deletes(&Default::default()).unwrap();
        assert_eq!(
            s.resolve("/Drives partagés/Drive Compta/2026/bilan.ods")
                .unwrap()
                .unwrap()
                .ino,
            ino_f2
        );
    }

    #[test]
    fn leaving_the_enclosing_drive_keeps_the_nested_one() {
        let mut s = setup(true);
        let ino_f1 = s.node_by_id("f1").unwrap().unwrap().ino;
        let share = s
            .shares()
            .unwrap()
            .into_iter()
            .find(|x| x.sharing_id == "O")
            .unwrap();
        crate::recovery::retire_share(&mut s, &share).unwrap();
        s.refresh_drive_links().unwrap();
        assert!(
            s.node_by_id("f3").unwrap().is_none(),
            "the outer drive's own file goes"
        );
        let f1 = s
            .resolve("/Drives partagés/Drive Compta/budget.ods")
            .unwrap()
            .unwrap();
        assert_eq!(f1.ino, ino_f1);
        assert_eq!(f1.feed, "drive:N");
        assert!(s.drive_links().unwrap().is_empty());
        assert_eq!(s.feeds_to_pull().unwrap(), vec!["personal", "drive:N"]);
    }

    #[test]
    fn leaving_the_nested_drive_keeps_its_content_in_the_enclosing_one() {
        let mut s = setup(false);
        let share = s
            .shares()
            .unwrap()
            .into_iter()
            .find(|x| x.sharing_id == "N")
            .unwrap();
        crate::recovery::retire_share(&mut s, &share).unwrap();
        s.refresh_drive_links().unwrap();
        assert!(s.drive_links().unwrap().is_empty());
        assert!(
            s.resolve("/Drives partagés/Drive Équipe/Compta/2026/bilan.ods")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn drive_inside_a_folder_shared_with_us() {
        let mut s = Store::open_in_memory().unwrap();
        let owner_root = "aae62886e79611ef8381fb83ff72e425";
        let key = [1u8, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 0];
        let x = |id: &str| -> String {
            id.chars()
                .enumerate()
                .map(|(i, c)| {
                    std::char::from_digit(c.to_digit(16).unwrap() ^ key[i % 16] as u32, 16).unwrap()
                })
                .collect()
        };
        let shared = x("0123456789abcdef0123456789abcdef");
        let replica = x(owner_root);
        s.apply_page(
            "personal",
            &page(
                vec![
                    dir(&shared, crate::ROOT_DIR_ID, "Dossier partagé", "1-a"),
                    dir(&replica, &shared, "Sous-drive", "1-b"),
                    file("rf1", &replica, "note.txt"),
                ],
                "5-p",
            ),
        )
        .unwrap();
        s.upsert_share(&Share {
            sharing_id: "F".into(),
            kind: "folder".into(),
            root_id: shared.clone(),
            name: "Dossier partagé".into(),
            read_only: false,
            owner: None,
            instance: None,
        })
        .unwrap();
        drive(&mut s, "D", owner_root, "Drive interne", false);
        // First pull of the drive, before the relation is known.
        s.apply_page(
            "drive:D",
            &page(
                vec![
                    dir(owner_root, "x", "Sous-drive", "1-b"),
                    file("df1", owner_root, "note.txt"),
                ],
                "3-d",
            ),
        )
        .unwrap();
        assert!(
            s.resolve("/Drives partagés/Drive interne/note.txt")
                .unwrap()
                .is_some()
        );
        let r = s.refresh_drive_links().unwrap();
        assert!(r.changed);
        assert_eq!(r.gone.len(), 2, "the drive's own rows are dropped");
        assert!(
            s.resolve("/Drives partagés/Drive interne")
                .unwrap()
                .is_none()
        );
        let links = s.drive_links().unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].target_id, replica);
        assert_eq!(links[0].enclosure, "folder:F");
        assert_eq!(
            s.link_target_path(&links[0]).unwrap().as_deref(),
            Some("/Dossier partagé/Sous-drive")
        );
        assert_eq!(s.drive_enclosure("D").unwrap().as_deref(), Some("folder:F"));
        assert_eq!(s.feeds_to_pull().unwrap(), vec!["personal"]);
        assert!(s.last_seq("drive:D").unwrap().is_none());
        // Discovery again: no placeholder comes back.
        drive(&mut s, "D", owner_root, "Drive interne", false);
        assert!(
            s.resolve("/Drives partagés/Drive interne")
                .unwrap()
                .is_none()
        );
        // Stable: nothing changes on the next refresh.
        assert!(!s.refresh_drive_links().unwrap().changed);
        // The folder sharing goes: the drive comes back under « Drives partagés ».
        let f = s
            .shares()
            .unwrap()
            .into_iter()
            .find(|x| x.sharing_id == "F")
            .unwrap();
        crate::recovery::retire_share(&mut s, &f).unwrap();
        s.refresh_drive_links().unwrap();
        assert!(s.drive_links().unwrap().is_empty());
        assert_eq!(s.feeds_to_pull().unwrap(), vec!["personal", "drive:D"]);
        drive(&mut s, "D", owner_root, "Drive interne", false);
        assert!(
            s.resolve("/Drives partagés/Drive interne")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn drive_inside_a_shared_folder_with_a_local_change_waits() {
        let mut s = Store::open_in_memory().unwrap();
        let owner_root = "aae62886e79611ef8381fb83ff72e425";
        let replica: String = owner_root
            .chars()
            .map(|c| std::char::from_digit(c.to_digit(16).unwrap() ^ 5, 16).unwrap())
            .collect();
        s.apply_page(
            "personal",
            &page(
                vec![
                    dir("sharedroot", crate::ROOT_DIR_ID, "Dossier", "1-a"),
                    dir(&replica, "sharedroot", "Sous-drive", "1-b"),
                ],
                "5-p",
            ),
        )
        .unwrap();
        s.upsert_share(&Share {
            sharing_id: "F".into(),
            kind: "folder".into(),
            root_id: "sharedroot".into(),
            name: "Dossier".into(),
            read_only: false,
            owner: None,
            instance: None,
        })
        .unwrap();
        drive(&mut s, "D", owner_root, "Drive interne", false);
        s.apply_page(
            "drive:D",
            &page(vec![dir(owner_root, "x", "Sous-drive", "1-b")], "3-d"),
        )
        .unwrap();
        let d = s
            .resolve("/Drives partagés/Drive interne")
            .unwrap()
            .unwrap();
        let f = s.create_local_file(&d.id, "nouveau.txt").unwrap();
        s.set_local_content(f.ino, 0, "1B2M2Y8AsgTpgAmY7PhCfg==")
            .unwrap();
        let r = s.refresh_drive_links().unwrap();
        assert!(r.gone.is_empty() && s.drive_links().unwrap().is_empty());
        assert!(
            s.resolve("/Drives partagés/Drive interne/nouveau.txt")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn link_names_are_unique_in_shared_drives() {
        let mut s = Store::open_in_memory().unwrap();
        drive(&mut s, "O", "oroot", "Équipe", false);
        drive(&mut s, "N", "nroot", "équipe", false);
        s.apply_page("drive:O", &outer_page()).unwrap();
        s.apply_deferred_deletes(&Default::default()).unwrap();
        s.refresh_drive_links().unwrap();
        let links = s.drive_links().unwrap();
        assert_eq!(links[0].name, "équipe (2)");
        assert_eq!(
            LINK_INO_FLAG & s.node_by_id("nroot").unwrap().unwrap().ino,
            0
        );
    }
}
