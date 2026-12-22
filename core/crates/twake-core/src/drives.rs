//! Moves across shared drive boundaries (personal drive ↔ shared drive, drive ↔ drive).
//!
//! cozy-stack refuses a `PATCH` that crosses a drive boundary (422): such moves go through
//! `POST /sharings/drives/move` (ADR 019). The local side does not change: `rename(2)` in the
//! mount is an ordinary local move (visible at once, offline included) and queues the usual
//! `move` op; when the op runs, the executor compares the **drive zone** of the item's
//! remote parent with the one of its visible parent and picks the route.
//!
//! - Same instance (our own drive, or two drives of the same owner): the server only
//!   changes `dir_id`: same id, same version history.
//! - Across instances (member of a drive hosted by another account): the server copies the
//!   content and deletes the source; the item gets a **new id**. The local row keeps its
//!   inode and takes the new identity (its cached content follows, same md5). For a
//!   directory, the descendants get new ids too: their rows are dropped and come back from
//!   the destination drive's changes feed (the move waits until none of them has a pending
//!   op). Version history does not follow (server limitation).

use crate::store::{Node, Store, TMP_ID_PREFIX, bump_seq};
use crate::{PERSONAL_FEED, ROOT_DIR_ID, Result, drive_feed, drive_of};
use rusqlite::{OptionalExtension, params};

/// One side of a drive move: `None` = personal drive (outside any drive), else the drive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Zone {
    pub sharing_id: String,
    /// Instance hosting the drive (owner).
    pub instance: String,
    /// A drive of another account (own changes feed `drive:<id>`), not one we own.
    pub member: bool,
}

impl Store {
    /// Drive zone of directory `dir_id`: the shared drive it belongs to (a drive we are a
    /// member of, or a folder of our personal drive we share as a drive), None otherwise.
    pub fn drive_zone(&self, dir_id: &str) -> Result<Option<Zone>> {
        let Some(dir) = self.node_by_id(dir_id)? else {
            return Ok(None);
        };
        if let Some(sid) = drive_of(&dir.feed) {
            let instance: Option<Option<String>> = self
                .conn
                .query_row(
                    "SELECT instance FROM shares WHERE sharing_id = ?1",
                    params![sid],
                    |r| r.get(0),
                )
                .optional()?;
            return Ok(Some(Zone {
                sharing_id: sid.to_owned(),
                instance: instance.flatten().unwrap_or_default(),
                member: true,
            }));
        }
        if dir.feed != PERSONAL_FEED {
            return Ok(None);
        }
        let owned: Vec<(String, String, Option<String>)> = {
            let mut st = self.conn.prepare_cached(
                "SELECT sharing_id, root_id, instance FROM shares WHERE kind = 'owned_drive'",
            )?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        if owned.is_empty() {
            return Ok(None);
        }
        let mut chain = vec![dir.id.clone()];
        chain.extend(self.ancestors(&dir)?.into_iter().map(|a| a.id));
        for id in chain {
            if let Some((sid, _, inst)) = owned.iter().find(|(_, root, _)| *root == id) {
                return Ok(Some(Zone {
                    sharing_id: sid.clone(),
                    instance: inst.clone().unwrap_or_default(),
                    member: false,
                }));
            }
        }
        Ok(None)
    }

    /// True when moving `node` from its remote parent to its visible parent crosses a drive
    /// boundary (`(source zone, destination zone)` then).
    #[allow(clippy::type_complexity)]
    pub fn drive_crossing(&self, node: &Node) -> Result<Option<(Option<Zone>, Option<Zone>)>> {
        let (Some(from), Some(to)) = (node.remote.parent_id.as_deref(), node.parent_id.as_deref())
        else {
            return Ok(None);
        };
        if from == to {
            return Ok(None);
        }
        let (a, b) = (self.drive_zone(from)?, self.drive_zone(to)?);
        let key = |z: &Option<Zone>| z.as_ref().map(|z| z.sharing_id.clone());
        Ok((key(&a) != key(&b)).then_some((a, b)))
    }

    /// Feed a row inside `zone` belongs to.
    fn zone_feed(zone: &Option<Zone>) -> String {
        match zone {
            Some(z) if z.member => drive_feed(&z.sharing_id),
            _ => PERSONAL_FEED.to_owned(),
        }
    }

    /// Server descendants of directory `id` that still have pending ops (a move across
    /// instances must wait for them: their ids are about to change).
    pub fn descendants_with_ops(&self, id: &str) -> Result<u64> {
        Ok(self.conn.query_row(
            "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT n.id FROM d CROSS JOIN nodes n \
               ON n.vis_parent = d.id WHERE n.kind = 'directory') \
             SELECT count(*) FROM d CROSS JOIN nodes n ON n.vis_parent = d.id \
             WHERE n.id NOT LIKE 'tmp-%' AND EXISTS (SELECT 1 FROM ops WHERE ops.ino = n.ino \
               AND ops.state = 'pending')",
            params![id],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// Applies the answer of `POST /sharings/drives/move` to node `ino` (see module doc).
    /// Returns true when a rename is still to send (the local name differs from the one the
    /// server kept: the move keeps the name, adding a suffix on a clash).
    pub fn adopt_drive_move(
        &mut self,
        ino: u64,
        doc: &crate::model::FileDoc,
        dest: &Option<Zone>,
    ) -> Result<bool> {
        let node = self
            .node_by_ino(ino)?
            .ok_or_else(|| crate::Error::NotFound(format!("ino {ino}")))?;
        let feed = Self::zone_feed(dest);
        let new_identity = node.id != doc.id;
        let mut dropped: Vec<u64> = Vec::new();
        {
            let tx = self.conn.transaction()?;
            if new_identity && node.is_dir() {
                // Descendants were copied under new ids: dropped here, brought back by
                // the destination feed. Items created locally (tmp) stay and follow.
                let mut st = tx.prepare(
                    "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT n.id FROM d CROSS JOIN \
                           nodes n ON n.vis_parent = d.id WHERE n.kind = 'directory' \
                           AND n.id NOT LIKE 'tmp-%') \
                         DELETE FROM nodes WHERE id IN (SELECT n.id FROM d CROSS JOIN nodes n \
                           ON n.vis_parent = d.id WHERE n.id NOT LIKE 'tmp-%') RETURNING ino, id",
                )?;
                let rows: Vec<(i64, String)> = st
                    .query_map(params![node.id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                drop(st);
                for (i, id) in rows {
                    dropped.push(i as u64);
                    tx.execute("DELETE FROM cache WHERE id = ?1", params![id])?;
                }
            }
            // Feed of the row and of its same-identity descendants (and local creations).
            tx.execute(
                "WITH RECURSIVE d(ino) AS (SELECT ?1 UNION SELECT n.ino FROM d JOIN nodes p \
                   ON p.ino = d.ino CROSS JOIN nodes n ON n.vis_parent = p.id) \
                 UPDATE nodes SET feed = ?2 WHERE ino IN (SELECT ino FROM d)",
                params![ino as i64, feed],
            )?;
            bump_seq(&tx)?;
            tx.commit()?;
        }
        self.extend_gone(&dropped);
        // Identity, remote state, base, rebased ops (and children of a re-identified dir).
        let wanted = node.name.clone();
        self.adopt_remote(ino, doc)?;
        if new_identity {
            // Same content under the new id: the cached copy follows.
            self.conn.execute(
                "UPDATE cache SET id = ?2, rev = ?3 WHERE id = ?1",
                params![node.id, doc.id, doc.rev],
            )?;
        }
        let after = self
            .node_by_ino(ino)?
            .ok_or_else(|| crate::Error::NotFound(format!("ino {ino}")))?;
        let rename = after.name != wanted || after.local_moved;
        if rename && !self.ops_of(ino)?.iter().any(|o| o.kind == "move") {
            self.conn.execute(
                "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) \
                 VALUES ('move', ?1, ?2, '', '', 0, ?3)",
                params![ino as i64, after.rev, crate::store::now()],
            )?;
        }
        Ok(rename)
    }

    /// The feed a new item created in `parent_id` goes to (shared drive or personal),
    /// following the parent even when it was moved locally across drives.
    pub fn creation_drive(&self, parent_id: &str) -> Result<Option<String>> {
        if parent_id.starts_with(TMP_ID_PREFIX) || parent_id == ROOT_DIR_ID {
            return Ok(None);
        }
        Ok(match self.drive_zone(parent_id)? {
            Some(z) if z.member => Some(z.sharing_id),
            _ => None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Share;
    use crate::store::tests::{dir, doc, file, initial, page};

    fn member_drive(s: &mut Store) {
        s.upsert_share(&Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "Drive".into(),
            read_only: false,
            owner: Some("Alice".into()),
            instance: Some("https://alice.example".into()),
        })
        .unwrap();
        s.ensure_drive_root("S1", "droot", "Drive").unwrap();
        let p = page(&format!(
            r#"{{"last_seq":"3-d","pending":0,"results":[{},{}]}}"#,
            dir("dsub", "1-s", "droot", "Sub", "/Drive/Sub", "1-d"),
            file("dfile", "1-x", "droot", "in-drive.txt", "2-d"),
        ));
        s.apply_page("drive:S1", &p).unwrap();
    }

    #[test]
    fn zones_and_crossing() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        member_drive(&mut s);
        assert_eq!(s.drive_zone("d1").unwrap(), None);
        let z = s.drive_zone("dsub").unwrap().unwrap();
        assert!(z.member && z.sharing_id == "S1" && z.instance == "https://alice.example");
        // Personal file moved into the drive: crossing (personal -> S1).
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "dsub", "a.txt").unwrap();
        let f = s.node_by_id("f1").unwrap().unwrap();
        let (a, b) = s.drive_crossing(&f).unwrap().expect("crossing");
        assert!(a.is_none() && b.unwrap().sharing_id == "S1");
        // A rename inside the personal drive is no crossing.
        let g = s.node_by_id("d1").unwrap().unwrap();
        s.local_move(g.ino, ROOT_DIR_ID, "Docs2").unwrap();
        assert!(
            s.drive_crossing(&s.node_by_id("d1").unwrap().unwrap())
                .unwrap()
                .is_none()
        );
        // Owned drive: a folder of the personal drive.
        s.upsert_share(&Share {
            sharing_id: "S2".into(),
            kind: "owned_drive".into(),
            root_id: "d1".into(),
            name: "Docs".into(),
            read_only: false,
            owner: None,
            instance: Some("https://me.example".into()),
        })
        .unwrap();
        let z = s.drive_zone("d1").unwrap().unwrap();
        assert!(!z.member && z.sharing_id == "S2");
        assert_eq!(s.creation_drive("dsub").unwrap().as_deref(), Some("S1"));
        assert_eq!(
            s.creation_drive("d1").unwrap(),
            None,
            "owned drive: personal routes"
        );
    }

    #[test]
    fn adopt_cross_instance_file_move() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        member_drive(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.cache_put(&crate::store::CacheEntry {
            id: "f1".into(),
            rev: "1-f".into(),
            md5: "x".into(),
            size: 3,
            path: "/tmp/c".into(),
        })
        .unwrap();
        s.local_move(f.ino, "dsub", "renamed.txt").unwrap();
        for o in s.ops(true).unwrap() {
            s.op_done(o.id).unwrap(); // the executor acknowledges the move op first
        }
        let zone = s.drive_zone("dsub").unwrap();
        let d = doc(
            r#"{"_id":"new1","_rev":"1-n","type":"file","name":"a.txt","dir_id":"dsub","size":"3","md5sum":"x"}"#,
        );
        assert!(
            s.adopt_drive_move(f.ino, &d, &zone).unwrap(),
            "rename still to send"
        );
        let n = s.node_by_ino(f.ino).unwrap().unwrap();
        assert_eq!((n.id.as_str(), n.feed.as_str()), ("new1", "drive:S1"));
        assert_eq!(n.name, "renamed.txt");
        assert_eq!(n.remote.name, "a.txt");
        assert_eq!(s.cache_get("new1").unwrap().unwrap().path, "/tmp/c");
        let ops = s.ops(true).unwrap();
        assert_eq!((ops.len(), ops[0].kind.as_str()), (1, "move"), "{ops:?}"); // the rename
        assert!(s.node_by_id("f1").unwrap().is_none());
    }

    #[test]
    fn adopt_cross_instance_dir_move_drops_descendants() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        member_drive(&mut s);
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        s.local_move(d1.ino, "droot", "Docs").unwrap();
        for o in s.ops(true).unwrap() {
            s.op_done(o.id).unwrap();
        }
        let tmp = s.create_local_file("d1", "new.txt").unwrap();
        let zone = s.drive_zone("droot").unwrap();
        let d =
            doc(r#"{"_id":"nd1","_rev":"1-n","type":"directory","name":"Docs","dir_id":"droot"}"#);
        assert!(!s.adopt_drive_move(d1.ino, &d, &zone).unwrap());
        assert!(s.node_by_id("f1").unwrap().is_none(), "old child dropped");
        assert!(s.take_gone().len() == 1);
        let t = s.node_by_ino(tmp.ino).unwrap().unwrap();
        assert_eq!(
            (t.parent_id.as_deref(), t.feed.as_str()),
            (Some("nd1"), "drive:S1")
        );
        let n = s.node_by_ino(d1.ino).unwrap().unwrap();
        assert_eq!(
            (n.id.as_str(), n.feed.as_str(), n.local_moved),
            ("nd1", "drive:S1", false)
        );
    }

    /// Two drives of the same owner (moves between them keep the id).
    fn two_drives(s: &mut Store) {
        for (sid, root, name) in [("S1", "r1", "Un"), ("S2", "r2", "Deux")] {
            s.upsert_share(&Share {
                sharing_id: sid.into(),
                kind: "drive".into(),
                root_id: root.into(),
                name: name.into(),
                read_only: false,
                owner: Some("Alice".into()),
                instance: Some("https://alice.example".into()),
            })
            .unwrap();
            s.ensure_drive_root(sid, root, name).unwrap();
        }
        let p = page(&format!(
            r#"{{"last_seq":"3-a","pending":0,"results":[{},{},{}]}}"#,
            dir("dD", "1-d", "r1", "D", "/Un/D", "1-a"),
            file("fD", "1-x", "dD", "in.txt", "2-a"),
            file("g", "1-g", "r1", "g.txt", "3-a"),
        ));
        s.apply_page("drive:S1", &p).unwrap();
    }

    fn deleted(id: &str, seq: &str) -> String {
        format!(r#"{{"id":"{id}","seq":"{seq}","deleted":true}}"#)
    }

    /// H2 (EDGE-SD-02/03): a file and a folder (with a file the destination feed does not
    /// report) moved from S1 to S2 by another client keep their rows, inodes, pin and cache,
    /// whichever feed is read first; the folder's content follows it into S2.
    #[test]
    fn move_between_two_drives_keeps_the_rows_whatever_the_feed_order() {
        for source_first in [true, false] {
            let mut s = Store::open_in_memory().unwrap();
            two_drives(&mut s);
            let g = s.node_by_id("g").unwrap().unwrap();
            let (d, f) = (
                s.node_by_id("dD").unwrap().unwrap(),
                s.node_by_id("fD").unwrap().unwrap(),
            );
            s.set_pinned(g.ino, true).unwrap();
            s.cache_put(&crate::store::CacheEntry {
                id: "g".into(),
                rev: "1-g".into(),
                md5: "x".into(),
                size: 3,
                path: "/tmp/g".into(),
            })
            .unwrap();
            let from = page(&format!(
                r#"{{"last_seq":"5-a","pending":0,"results":[{},{}]}}"#,
                deleted("g", "4-a"),
                deleted("dD", "5-a")
            ));
            let to = page(&format!(
                r#"{{"last_seq":"2-b","pending":0,"results":[{},{}]}}"#,
                file("g", "2-g", "r2", "g.txt", "1-b"),
                dir("dD", "2-d", "r2", "D", "/Deux/D", "2-b"),
            ));
            if source_first {
                s.apply_page("drive:S1", &from).unwrap();
                s.apply_page("drive:S2", &to).unwrap();
            } else {
                s.apply_page("drive:S2", &to).unwrap();
                s.apply_page("drive:S1", &from).unwrap();
            }
            s.apply_deferred_deletes(&Default::default()).unwrap();
            let g2 = s.node_by_id("g").unwrap().expect("g kept");
            assert_eq!(
                (g2.ino, g2.feed.as_str(), g2.pinned),
                (g.ino, "drive:S2", true),
                "{source_first}"
            );
            assert!(s.cache_get("g").unwrap().is_some(), "cache kept");
            let d2 = s.node_by_id("dD").unwrap().expect("folder kept");
            assert_eq!((d2.ino, d2.feed.as_str()), (d.ino, "drive:S2"));
            let f2 = s.node_by_id("fD").unwrap().expect("its file kept");
            assert_eq!(
                (f2.ino, f2.feed.as_str()),
                (f.ino, "drive:S2"),
                "content follows the folder"
            );
            assert_eq!(s.deferred_deletes().unwrap(), 0);
            assert_eq!(s.path_of(&f2).unwrap(), "/Drives partagés/Deux/D/in.txt");
        }
    }

    /// H4 (EDGE-SD-05): while a drive of the same owner cannot be read, the deletions
    /// reported by its other drives wait (the item may have moved into it).
    #[test]
    fn deletions_wait_while_a_drive_of_the_same_owner_is_unreadable() {
        let mut s = Store::open_in_memory().unwrap();
        two_drives(&mut s);
        let p = page(&format!(
            r#"{{"last_seq":"4-a","pending":0,"results":[{}]}}"#,
            deleted("g", "4-a")
        ));
        s.apply_page("drive:S1", &p).unwrap();
        let blocked: std::collections::HashSet<String> =
            ["https://alice.example".to_owned()].into();
        s.apply_deferred_deletes(&blocked).unwrap();
        assert!(
            s.node_by_id("g").unwrap().is_some(),
            "kept while S2 is down"
        );
        assert_eq!(s.deferred_deletes().unwrap(), 1);
        let (st, _) = s.apply_deferred_deletes(&Default::default()).unwrap();
        assert_eq!(st.deletes, 1);
        assert!(
            s.node_by_id("g").unwrap().is_none(),
            "applied once readable"
        );
        assert_eq!(s.take_gone().len(), 1, "kernel entry dropped");
    }

    /// The personal feed is applied at once (no other feed shares its ids).
    #[test]
    fn personal_deletions_are_not_deferred() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let p = page(&format!(
            r#"{{"last_seq":"6-a","pending":0,"results":[{}]}}"#,
            deleted("f1", "6-a")
        ));
        s.apply_page("personal", &p).unwrap();
        assert!(s.node_by_id("f1").unwrap().is_none());
        assert_eq!(s.deferred_deletes().unwrap(), 0);
    }

    /// M1 (EDGE-SD-07): two drives with the same name (or differing by case) get distinct
    /// local names, the first recorded keeps the plain one, stable across discoveries; the
    /// feed does not rename the root after the owner's folder.
    #[test]
    fn drives_with_the_same_name_get_distinct_local_names() {
        let mut s = Store::open_in_memory().unwrap();
        let n1 = s.drive_local_name("r1", "Projet").unwrap();
        s.ensure_drive_root("S1", "r1", &n1).unwrap();
        let n2 = s.drive_local_name("r2", "Projet").unwrap();
        s.ensure_drive_root("S2", "r2", &n2).unwrap();
        let n3 = s.drive_local_name("r3", "projet").unwrap();
        assert_eq!(
            (n1.as_str(), n2.as_str(), n3.as_str()),
            ("Projet", "Projet (2)", "projet (3)")
        );
        // Next discovery: same names.
        assert_eq!(s.drive_local_name("r2", "Projet").unwrap(), "Projet (2)");
        assert_eq!(s.drive_local_name("r1", "Projet").unwrap(), "Projet");
        // Renamed by its owner: follows.
        assert_eq!(s.drive_local_name("r2", "Autre").unwrap(), "Autre");
        // The drive's feed reports its root under the owner's folder name: kept local.
        s.upsert_share(&Share {
            sharing_id: "S2".into(),
            kind: "drive".into(),
            root_id: "r2".into(),
            name: "Projet".into(),
            read_only: false,
            owner: None,
            instance: Some("https://b.example".into()),
        })
        .unwrap();
        let p = page(&format!(
            r#"{{"last_seq":"1-a","pending":0,"results":[{}]}}"#,
            dir(
                "r2",
                "3-r",
                "io.cozy.files.root-dir",
                "Projet deux",
                "/Projet deux",
                "1-a"
            )
        ));
        s.apply_page("drive:S2", &p).unwrap();
        let r = s.node_by_id("r2").unwrap().unwrap();
        assert_eq!(s.path_of(&r).unwrap(), "/Drives partagés/Projet (2)");
    }
}
