//! Undoing a local change the server refused for good (`ops.revert`), without losing anything
//! (ADR 021: local content that would be discarded goes to « Récupérés »).
//!
//! An op parked `failed` (403 on a read-only share or drive, 404, other 4xx: see
//! [`crate::ops`]) is either sent again (`ops.retry`) or reverted here: the local change is
//! undone, the item goes back to the server state, and the op leaves the queue. Per kind:
//!
//! - `upload` of a new file (never on the server): the file moves into « Récupérés » as
//!   « name (récupéré AAAA-MM-JJ).ext » (same inode and content, its creation queued again,
//!   now in the personal drive);
//! - `upload` of a new version: the local content is uploaded as a new file into
//!   « Récupérés », the item shows the server version again;
//! - `mkdir` (a folder created locally, with whatever was created in it): the folder moves
//!   into « Récupérés » as « name (récupéré AAAA-MM-JJ) » with its content (their queued
//!   creations follow it); server items moved into it locally go back to their server place;
//! - `move` (rename, move, move across shared drives): the item goes back to its server
//!   name and folder; a local item that took that name meanwhile gets a conflict suffix from
//!   the planner (any name clash does);
//! - `trash`: the item comes back, with the content deleted along with it (`rm -r`); the
//!   trash of a server item replaced by a rename-over (no local row left) is dropped and the
//!   feeds are pulled again from the start, so that the item shows up again;
//! - `restore` (an item deleted on the server but changed here): the server's deletion wins,
//!   the item (and its subtree) goes back to the Twake trash; local contents not sent yet are
//!   uploaded into « Récupérés » (« Récupérés/<folder name> » for a folder), the other local
//!   changes of the subtree are dropped, its open conflicts closed;
//! - `meta` (executable bit): the server's bit comes back.
//!
//! Not revertible (retry them instead): a creation inside « Récupérés » itself (it would be
//! recovered into itself), the restore of « Récupérés », an unknown op kind.

use crate::recovery::{RECOVERED_DIR_NAME, recover_file, recovered_dir, recovered_name};
use crate::store::{Node, Op, Store, bump_seq, clean_if_synced};
use crate::{Error, ROOT_DIR_ID, Result};
use rusqlite::params;
use std::path::Path;

/// Op kinds this module knows how to revert.
pub const REVERTIBLE_KINDS: &[&str] = &["upload", "mkdir", "move", "trash", "restore", "meta"];

/// Result of [`revert_op`].
#[derive(Debug, Clone, Default)]
pub struct Reverted {
    pub id: i64,
    pub kind: String,
    /// Path of the item before the revert (None: no local row).
    pub path: Option<String>,
    /// Where the local content went: the recovered file or folder (path in the mount).
    pub recovered_path: Option<String>,
    /// Inodes of the rows removed (kernel cache invalidation).
    pub gone: Vec<u64>,
    /// The feeds are pulled again from the start (an item with no local row comes back).
    pub resync: bool,
}

/// Why op `op` cannot be reverted, None when it can.
pub fn revert_blocker(store: &Store, op: &Op) -> Result<Option<String>> {
    if op.state != "failed" {
        return Ok(Some(format!(
            "only a change refused by the server (state failed) can be reverted, this one is {}",
            op.state
        )));
    }
    if !REVERTIBLE_KINDS.contains(&op.kind.as_str()) {
        return Ok(Some(format!("unknown op kind {}", op.kind)));
    }
    let Some(n) = store.node_by_ino(op.ino)? else {
        return Ok(None);
    };
    match op.kind.as_str() {
        "upload" | "mkdir" if n.is_tmp() && in_recovered(store, &n)? => Ok(Some(format!(
            "a creation inside « {RECOVERED_DIR_NAME} » cannot be reverted (it would be recovered \
             into itself): retry it"
        ))),
        "restore" if is_recovered_dir(&n) => Ok(Some(format!(
            "the restore of « {RECOVERED_DIR_NAME} » cannot be reverted: retry it"
        ))),
        _ => Ok(None),
    }
}

fn is_recovered_dir(n: &Node) -> bool {
    n.is_dir() && n.parent_id.as_deref() == Some(ROOT_DIR_ID) && n.name == RECOVERED_DIR_NAME
}

/// `n` is « Récupérés » or inside it.
fn in_recovered(store: &Store, n: &Node) -> Result<bool> {
    Ok(is_recovered_dir(n) || store.ancestors(n)?.iter().any(is_recovered_dir))
}

/// Reverts the `failed` op `id` (see module doc). Errors: [`Error::NotFound`] when there is
/// no such op, [`Error::Other`] when it cannot be reverted. Logs `sync_reverted`.
pub fn revert_op(store: &mut Store, id: i64) -> Result<Reverted> {
    let op = store
        .op(id)?
        .ok_or_else(|| Error::NotFound(format!("op {id}")))?;
    if let Some(why) = revert_blocker(store, &op)? {
        return Err(Error::Other(format!("op {id} cannot be reverted: {why}")));
    }
    let node = store.node_by_ino(op.ino)?;
    let path = node.as_ref().map(|n| store.path_of(n)).transpose()?;
    let mut r = Reverted {
        id,
        kind: op.kind.clone(),
        path: path.clone(),
        ..Default::default()
    };
    match (op.kind.as_str(), node) {
        ("trash", node) => revert_trash(store, &op, node, &mut r)?,
        ("upload", None) => {
            r.recovered_path = recover_content(store, &op, "fichier", None)?;
            store.op_done(op.id)?;
        }
        (_, None) => store.op_done(op.id)?,
        ("upload", Some(n)) if n.is_tmp() => revert_new_file(store, &op, &n, &mut r)?,
        ("upload", Some(n)) => revert_new_version(store, &op, &n, &mut r)?,
        ("mkdir", Some(n)) if n.is_tmp() => revert_mkdir(store, &op, &n, &mut r)?,
        ("mkdir", Some(_)) => store.op_done(op.id)?, // already created
        ("move", Some(n)) => {
            store.op_done(op.id)?;
            if !n.is_tmp() {
                undo_move(store, n.ino)?;
            }
        }
        ("restore", Some(n)) => revert_restore(store, &n, &mut r)?, // its op goes with the subtree's
        ("meta", Some(n)) => {
            store.transaction(|tx| {
                let seq = bump_seq(tx)?;
                tx.execute(
                    "UPDATE nodes SET l_executable = NULL, local_seq = ?2 WHERE ino = ?1",
                    params![n.ino as i64, seq],
                )?;
                tx.execute(
                    "DELETE FROM ops WHERE ino = ?1 AND kind = 'meta'",
                    params![n.ino as i64],
                )?;
                clean_if_synced(tx, n.ino)?;
                Ok(())
            })?;
        }
        (k, _) => return Err(Error::Other(format!("op kind {k} cannot be reverted"))),
    }
    tracing::warn!(op = id, kind = %op.kind, path = ?path, recovered = ?r.recovered_path,
        "refused change reverted: back to the server state");
    store.log_activity(
        "sync_reverted",
        serde_json::json!({"path": path, "kind": op.kind, "recovered_path": r.recovered_path,
            "reason": "change refused by the server undone: back to the server version"}),
    )?;
    Ok(r)
}

/// Queues the content of upload `op` as a new file in « Récupérés[/sub] »; its path, None
/// when the content file is gone.
fn recover_content(
    store: &mut Store,
    op: &Op,
    name: &str,
    sub: Option<&str>,
) -> Result<Option<String>> {
    if op.path.is_empty() || !Path::new(&op.path).exists() {
        return Ok(None);
    }
    let ino = recover_file(store, sub, name, &op.path, &op.md5, op.size)?;
    store
        .node_by_ino(ino)?
        .map(|n| store.path_of(&n))
        .transpose()
}

/// Removes a content file no op references any more.
fn remove_if_unreferenced(store: &Store, path: &str) -> Result<()> {
    if !path.is_empty() && !store.path_referenced(path)? {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

/// Moves local creation `ino` (and what was created in it) into folder `dir` as `name`, in
/// the feed of `dir`.
fn move_tmp_into(store: &mut Store, ino: u64, dir: &str, name: &str) -> Result<()> {
    let feed = store.feed_of(dir)?;
    store.transaction(|tx| {
        let seq = bump_seq(tx)?;
        tx.execute(
            "UPDATE nodes SET parent_id = ?2, name = ?3, local_seq = ?4 WHERE ino = ?1",
            params![ino as i64, dir, name, seq],
        )?;
        tx.execute(
            "WITH RECURSIVE t(id) AS (SELECT id FROM nodes WHERE ino = ?1 \
               UNION SELECT n.id FROM t CROSS JOIN nodes n ON n.parent_id = t.id \
               WHERE n.id LIKE 'tmp-%') \
             UPDATE nodes SET feed = ?2 WHERE id IN (SELECT id FROM t)",
            params![ino as i64, feed],
        )?;
        Ok(())
    })
}

/// A server item goes back to its server name and folder; its move ops are void.
fn undo_move(store: &mut Store, ino: u64) -> Result<()> {
    store.transaction(|tx| {
        let seq = bump_seq(tx)?;
        tx.execute(
            "UPDATE nodes SET l_parent_id = NULL, l_name = NULL, local_seq = ?2 WHERE ino = ?1",
            params![ino as i64, seq],
        )?;
        tx.execute(
            "DELETE FROM ops WHERE ino = ?1 AND kind = 'move'",
            params![ino as i64],
        )?;
        clean_if_synced(tx, ino)?;
        Ok(())
    })
}

fn revert_new_file(store: &mut Store, op: &Op, n: &Node, r: &mut Reverted) -> Result<()> {
    if op.path.is_empty() || !Path::new(&op.path).exists() {
        // Nothing left to keep (content file gone): the creation is dropped.
        for p in store.local_trash(n.ino, 0.0, false)? {
            remove_if_unreferenced(store, &p)?;
        }
        r.gone.push(n.ino);
        return Ok(());
    }
    let dir = recovered_dir(store, None)?;
    let name = recovered_name(store, &dir, &n.name, false)?;
    move_tmp_into(store, n.ino, &dir, &name)?;
    store.op_done(op.id)?;
    store.enqueue_upload(n.ino, None, &op.path, &op.md5, op.size)?;
    r.recovered_path = store
        .node_by_ino(n.ino)?
        .map(|n| store.path_of(&n))
        .transpose()?;
    Ok(())
}

fn revert_new_version(store: &mut Store, op: &Op, n: &Node, r: &mut Reverted) -> Result<()> {
    if n.remote.md5.as_deref() != Some(op.md5.as_str()) {
        r.recovered_path = recover_content(store, op, &n.name, None)?;
    }
    store.op_done(op.id)?;
    store.transaction(|tx| {
        let seq = bump_seq(tx)?;
        tx.execute(
            "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL, local_seq = ?2 \
             WHERE ino = ?1",
            params![n.ino as i64, seq],
        )?;
        clean_if_synced(tx, n.ino)?;
        Ok(())
    })?;
    remove_if_unreferenced(store, &op.path)
}

fn revert_mkdir(store: &mut Store, op: &Op, n: &Node, r: &mut Reverted) -> Result<()> {
    // The folder and what was created in it (local creations only).
    let subtree: Vec<(u64, String)> = {
        let mut st = store.conn.prepare(
            "WITH RECURSIVE t(id) AS (SELECT ?1 \
               UNION SELECT n.id FROM t CROSS JOIN nodes n ON n.parent_id = t.id \
               WHERE n.id LIKE 'tmp-%') \
             SELECT n.ino, n.id FROM nodes n WHERE n.id IN (SELECT id FROM t)",
        )?;
        st.query_map(params![n.id], |r| {
            Ok((r.get::<_, i64>(0)? as u64, r.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    // Server items moved into it locally go back to their server place.
    for (_, id) in &subtree {
        let moved_in: Vec<u64> = {
            let mut st = store
                .conn
                .prepare("SELECT ino FROM nodes WHERE l_parent_id = ?1 AND id NOT LIKE 'tmp-%'")?;
            st.query_map(params![id], |r| r.get::<_, i64>(0).map(|i| i as u64))?
                .collect::<rusqlite::Result<_>>()?
        };
        for ino in moved_in {
            undo_move(store, ino)?;
        }
    }
    let dir = recovered_dir(store, None)?;
    let name = recovered_name(store, &dir, &n.name, true)?;
    move_tmp_into(store, n.ino, &dir, &name)?;
    store.transaction(|tx| {
        tx.execute("DELETE FROM ops WHERE id = ?1", params![op.id])?;
        tx.execute(
            "INSERT INTO ops (kind, ino, path, md5, size, created_at) VALUES ('mkdir', ?1, '', '', 0, ?2)",
            params![n.ino as i64, crate::store::now()],
        )?;
        // The content goes to a new place: whatever was refused there is tried again.
        for (ino, _) in &subtree {
            tx.execute(
                "UPDATE ops SET state = 'pending', attempts = 0, not_before = 0 \
                 WHERE ino = ?1 AND state = 'failed'",
                params![*ino as i64],
            )?;
        }
        Ok(())
    })?;
    r.recovered_path = store
        .node_by_ino(n.ino)?
        .map(|n| store.path_of(&n))
        .transpose()?;
    Ok(())
}

fn revert_trash(store: &mut Store, op: &Op, node: Option<Node>, r: &mut Reverted) -> Result<()> {
    store.op_done(op.id)?;
    if op.remote_id.is_some() {
        // A server item whose local row was replaced (rename-over): it stays on the server;
        // pull everything again so that it shows up here too.
        store.reset_feeds()?;
        r.resync = true;
        return Ok(());
    }
    let Some(n) = node else { return Ok(()) };
    store.untrash_local(n.ino)?;
    // rm -r: the content deleted along with the folder (its trash ops were collapsed into
    // this one) comes back too; items deleted on their own keep their own trash op.
    store.transaction(|tx| {
        let inos: Vec<u64> = {
            let mut st = tx.prepare(
                "WITH RECURSIVE d(id) AS (SELECT ?1 \
                   UNION SELECT n.id FROM d CROSS JOIN nodes n ON n.vis_parent = d.id \
                   WHERE n.l_trashed = 1 AND NOT EXISTS (SELECT 1 FROM ops o \
                     WHERE o.ino = n.ino AND o.kind = 'trash')) \
                 SELECT ino FROM nodes WHERE id IN (SELECT id FROM d) AND id != ?1",
            )?;
            st.query_map(params![n.id], |r| r.get::<_, i64>(0).map(|i| i as u64))?
                .collect::<rusqlite::Result<_>>()?
        };
        let seq = bump_seq(tx)?;
        for ino in inos {
            tx.execute(
                "UPDATE nodes SET l_trashed = NULL, local_seq = ?2 WHERE ino = ?1",
                params![ino as i64, seq],
            )?;
            clean_if_synced(tx, ino)?;
        }
        Ok(())
    })
}

fn revert_restore(store: &mut Store, n: &Node, r: &mut Reverted) -> Result<()> {
    // The item and its visible subtree.
    let subtree: Vec<Node> = {
        let mut v = vec![n.clone()];
        let mut i = 0;
        while i < v.len() {
            if v[i].is_dir() {
                let id = v[i].id.clone();
                let kids: Vec<Node> = {
                    let sql = format!(
                        "SELECT {} FROM nodes WHERE vis_parent = ?1",
                        crate::store::NODE_COLS
                    );
                    let mut st = store.conn.prepare(&sql)?;
                    st.query_map(params![id], Node::from_row)?
                        .collect::<rusqlite::Result<_>>()?
                };
                v.extend(kids);
            }
            i += 1;
        }
        v
    };
    // Local contents not sent yet: into « Récupérés » (a sub-folder for a folder).
    let sub = n.is_dir().then(|| n.name.clone());
    let mut recovered = 0;
    let mut last = None;
    for x in &subtree {
        if let Some(up) = store.pending_upload(x.ino)? {
            if !x.is_tmp() && x.remote.md5.as_deref() == Some(up.md5.as_str()) {
                continue; // nothing new in it
            }
            if let Some(p) = recover_content(store, &up, &x.name, sub.as_deref())? {
                recovered += 1;
                last = Some(p);
            }
        }
    }
    r.recovered_path = match (&sub, recovered) {
        (_, 0) => None,
        (None, _) => last,
        (Some(s), _) => {
            let dir = recovered_dir(store, Some(s))?;
            store
                .node_by_id(&dir)?
                .map(|d| store.path_of(&d))
                .transpose()?
        }
    };
    let obsolete: Vec<String> = store.transaction(|tx| {
        let mut obsolete = Vec::new();
        let seq = bump_seq(tx)?;
        for x in &subtree {
            {
                let mut st = tx.prepare("DELETE FROM ops WHERE ino = ?1 RETURNING path")?;
                obsolete.extend(
                    st.query_map(params![x.ino as i64], |r| r.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()?,
                );
            }
            tx.execute(
                "UPDATE conflicts SET state = 'resolved', resolution = 'server' \
                 WHERE state = 'open' AND (orig_ino = ?1 OR copy_ino = ?1)",
                params![x.ino as i64],
            )?;
            if x.is_tmp() {
                tx.execute("DELETE FROM nodes WHERE ino = ?1", params![x.ino as i64])?;
            } else {
                tx.execute(
                    "UPDATE nodes SET l_parent_id = NULL, l_name = NULL, l_size = NULL, \
                     l_md5 = NULL, l_mtime = NULL, l_trashed = NULL, l_executable = NULL, \
                     local_seq = ?2 WHERE ino = ?1",
                    params![x.ino as i64, seq],
                )?;
                clean_if_synced(tx, x.ino)?;
            }
        }
        Ok(obsolete)
    })?;
    r.gone
        .extend(subtree.iter().filter(|x| x.is_tmp()).map(|x| x.ino));
    for p in obsolete {
        remove_if_unreferenced(store, &p)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::{dir, file, initial, page};
    use crate::util::md5_base64;

    fn tmpdir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("twake-revert-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Parks the only op of `ino` of kind `kind` as `failed` (what `fail_permanently` and
    /// `on_forbidden` do); returns its id.
    fn fail(s: &Store, ino: u64, kind: &str) -> i64 {
        let op = s
            .ops(false)
            .unwrap()
            .into_iter()
            .find(|o| o.ino == ino && o.kind == kind)
            .unwrap_or_else(|| panic!("no {kind} op for {ino}"));
        s.op_error(op.id, "failed", "403: read-only").unwrap();
        op.id
    }

    fn last_activity(s: &Store) -> crate::store::Activity {
        s.activity_recent(1).unwrap().remove(0)
    }

    fn write(d: &Path, name: &str, data: &[u8]) -> String {
        let p = d.join(name);
        std::fs::write(&p, data).unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn errors_and_blockers() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        assert!(matches!(revert_op(&mut s, 999), Err(Error::NotFound(_))));
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "d1", "b.txt").unwrap();
        let op = s.ops(true).unwrap().remove(0);
        // Pending: not revertible.
        assert!(revert_blocker(&s, &op).unwrap().is_some());
        let e = revert_op(&mut s, op.id).unwrap_err();
        assert!(
            matches!(e, Error::Other(_)) && e.to_string().contains("failed"),
            "{e}"
        );
        // Unknown kind.
        s.transaction(|tx| {
            tx.execute("UPDATE ops SET kind = 'frobnicate', state = 'failed'", [])?;
            Ok(())
        })
        .unwrap();
        let op = s.op(op.id).unwrap().unwrap();
        assert!(
            revert_blocker(&s, &op)
                .unwrap()
                .unwrap()
                .contains("unknown")
        );
    }

    #[test]
    fn new_file_goes_to_recovered() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d = tmpdir("newfile");
        let n = s.create_local_file("d1", "rapport.odt").unwrap();
        let w = write(&d, "w1", b"draft");
        s.set_local_content(n.ino, 5, &md5_base64(b"draft"))
            .unwrap();
        s.enqueue_upload(n.ino, None, &w, &md5_base64(b"draft"), 5)
            .unwrap();
        let id = fail(&s, n.ino, "upload");
        let r = revert_op(&mut s, id).unwrap();
        let rp = r.recovered_path.clone().unwrap();
        assert!(
            rp.starts_with(&format!("/{RECOVERED_DIR_NAME}/rapport (récupéré "))
                && rp.ends_with(").odt"),
            "{rp}"
        );
        assert_eq!(r.path.as_deref(), Some("/Docs/rapport.odt"));
        assert!(s.resolve("/Docs/rapport.odt").unwrap().is_none());
        let moved = s.resolve(&rp).unwrap().unwrap();
        assert_eq!(moved.ino, n.ino, "same inode");
        assert!(s.op(id).unwrap().is_none(), "op removed");
        assert_eq!(s.failed_ops().unwrap(), 0);
        let up = s.pending_upload(n.ino).unwrap().unwrap();
        assert_eq!(
            (up.state.as_str(), up.path.as_str()),
            ("pending", w.as_str())
        );
        let kinds: Vec<String> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, vec!["mkdir", "upload"], "Récupérés created first");
        let a = last_activity(&s);
        assert_eq!(a.kind, "sync_reverted");
        assert_eq!(a.data["kind"], "upload");
        assert_eq!(a.data["path"], "/Docs/rapport.odt");
        assert_eq!(a.data["recovered_path"], rp.as_str());
        // A creation inside « Récupérés » is not revertible.
        let id = fail(&s, n.ino, "upload");
        let op = s.op(id).unwrap().unwrap();
        assert!(revert_blocker(&s, &op).unwrap().is_some());
        assert!(revert_op(&mut s, id).is_err());
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn new_version_back_to_server_content() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d = tmpdir("newversion");
        let f = s.node_by_id("f1").unwrap().unwrap();
        let w = write(&d, "w1", b"local edit");
        s.set_local_content(f.ino, 10, &md5_base64(b"local edit"))
            .unwrap();
        s.enqueue_upload(f.ino, Some("1-f"), &w, &md5_base64(b"local edit"), 10)
            .unwrap();
        let id = fail(&s, f.ino, "upload");
        let r = revert_op(&mut s, id).unwrap();
        let rp = r.recovered_path.unwrap();
        assert!(
            rp.starts_with(&format!("/{RECOVERED_DIR_NAME}/a (récupéré ")),
            "{rp}"
        );
        let f2 = s.node_by_ino(f.ino).unwrap().unwrap();
        assert!(
            !f2.local_content && f2.base.is_none(),
            "server version: {f2:?}"
        );
        assert_eq!((f2.md5.as_deref(), f2.size), (Some("x"), 3));
        assert!(s.pending_upload(f.ino).unwrap().is_none());
        let rec = s.resolve(&rp).unwrap().unwrap();
        let up = s.pending_upload(rec.ino).unwrap().unwrap();
        assert_eq!(up.path, w, "same content file, sent as a new file");
        assert!(Path::new(&w).exists());
        assert_eq!(s.failed_ops().unwrap(), 0);
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn mkdir_with_content_goes_to_recovered() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"7-a","pending":0,"results":[{},{}]}}"#,
                dir("d2", "1-d", ROOT_DIR_ID, "Autre", "/Autre", "6-a"),
                file("f2", "1-g", "d2", "b.txt", "7-a"),
            )),
        )
        .unwrap();
        let d = tmpdir("mkdir");
        let top = s.create_local_dir("d1", "Projet").unwrap();
        let sub = s.create_local_dir(&top.id, "Sous").unwrap();
        let n = s.create_local_file(&sub.id, "n.txt").unwrap();
        let w = write(&d, "w1", b"new");
        s.set_local_content(n.ino, 3, &md5_base64(b"new")).unwrap();
        s.enqueue_upload(n.ino, None, &w, &md5_base64(b"new"), 3)
            .unwrap();
        // A server file moved into the new folder.
        let f2 = s.node_by_id("f2").unwrap().unwrap();
        s.local_move(f2.ino, &sub.id, "b.txt").unwrap();
        let id = fail(&s, top.ino, "mkdir");
        let r = revert_op(&mut s, id).unwrap();
        let rp = r.recovered_path.unwrap();
        assert!(
            rp.starts_with(&format!("/{RECOVERED_DIR_NAME}/Projet (récupéré ")),
            "{rp}"
        );
        assert!(s.resolve("/Docs/Projet").unwrap().is_none());
        let moved = s.resolve(&format!("{rp}/Sous/n.txt")).unwrap().unwrap();
        assert_eq!(moved.ino, n.ino);
        assert_eq!(moved.feed, crate::PERSONAL_FEED);
        // The server file is back where the server has it, its move dropped.
        assert_eq!(s.resolve("/Autre/b.txt").unwrap().unwrap().ino, f2.ino);
        assert!(s.ops_of(f2.ino).unwrap().is_empty());
        // The folder's creation is queued again (new op), its content's too.
        assert!(s.op(id).unwrap().is_none());
        let mk: Vec<Op> = s
            .ops(true)
            .unwrap()
            .into_iter()
            .filter(|o| o.kind == "mkdir" && o.ino == top.ino)
            .collect();
        assert_eq!(mk.len(), 1);
        assert!(s.pending_upload(n.ino).unwrap().is_some());
        assert_eq!(s.failed_ops().unwrap(), 0);
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn move_goes_back_to_server_place() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, ROOT_DIR_ID, "renamed.txt").unwrap();
        let id = fail(&s, f.ino, "move");
        let r = revert_op(&mut s, id).unwrap();
        assert_eq!(r.recovered_path, None);
        assert_eq!(r.path.as_deref(), Some("/renamed.txt"));
        let f2 = s.node_by_ino(f.ino).unwrap().unwrap();
        assert!(!f2.local_moved && f2.base.is_none(), "{f2:?}");
        assert_eq!(s.resolve("/Docs/a.txt").unwrap().unwrap().ino, f.ino);
        assert!(s.ops(false).unwrap().is_empty());
        assert_eq!(last_activity(&s).data["kind"], "move");
    }

    #[test]
    fn trash_brings_the_folder_and_its_content_back() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        let f = s.node_by_id("f1").unwrap().unwrap();
        // rm -r Docs: the file first, then the folder (its trash collapses the file's).
        s.local_trash(f.ino, 5.0, false).unwrap();
        s.local_trash(d1.ino, 5.0, false).unwrap();
        assert_eq!(s.ops(true).unwrap().len(), 1);
        let id = fail(&s, d1.ino, "trash");
        assert!(s.resolve("/Docs").unwrap().is_none());
        let r = revert_op(&mut s, id).unwrap();
        assert!(r.recovered_path.is_none() && !r.resync);
        assert_eq!(s.resolve("/Docs/a.txt").unwrap().unwrap().ino, f.ino);
        let (d, f) = (
            s.node_by_ino(d1.ino).unwrap().unwrap(),
            s.node_by_ino(f.ino).unwrap().unwrap(),
        );
        assert!(d.base.is_none() && f.base.is_none() && f.local_trashed.is_none());
        assert!(s.ops(false).unwrap().is_empty());
    }

    #[test]
    fn trash_of_a_replaced_item_resyncs() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.transaction(|tx| {
            tx.execute(
                "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at, remote_id, state) \
                 VALUES ('trash', 0, '1-z', '', '', 0, 0, 'gone-id', 'failed')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let id = s.ops(false).unwrap()[0].id;
        let r = revert_op(&mut s, id).unwrap();
        assert!(r.resync);
        assert_eq!(s.last_seq("personal").unwrap().as_deref(), Some("0"));
        assert!(s.ops(false).unwrap().is_empty());
    }

    #[test]
    fn restore_lets_the_server_deletion_win_and_recovers_content() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d = tmpdir("restore");
        let f = s.node_by_id("f1").unwrap().unwrap();
        let w = write(&d, "w1", b"edited");
        s.set_local_content(f.ino, 6, &md5_base64(b"edited"))
            .unwrap();
        s.enqueue_upload(f.ino, Some("1-f"), &w, &md5_base64(b"edited"), 6)
            .unwrap();
        // Trashed on the server meanwhile: the planner keeps it visible and queues a restore.
        s.apply_page(
            "personal",
            &page(
                r#"{"last_seq":"9-a","pending":0,"results":[{"id":"f1","seq":"9-a","doc":
                {"_id":"f1","_rev":"2-f","type":"file","name":"a.txt","dir_id":"io.cozy.files.trash-dir",
                "restore_path":"/Docs","size":"3","md5sum":"x","trashed":true}}]}"#,
            ),
        )
        .unwrap();
        s.plan("").unwrap();
        assert!(s.resolve("/Docs/a.txt").unwrap().is_some(), "kept visible");
        let id = fail(&s, f.ino, "restore");
        let r = revert_op(&mut s, id).unwrap();
        let rp = r.recovered_path.unwrap();
        assert!(
            rp.starts_with(&format!("/{RECOVERED_DIR_NAME}/a (récupéré ")),
            "{rp}"
        );
        assert!(
            s.resolve("/Docs/a.txt").unwrap().is_none(),
            "back in the trash"
        );
        assert!(s.ops_of(f.ino).unwrap().is_empty() && s.pending_upload(f.ino).unwrap().is_none());
        assert!(s.conflicts(true).unwrap().is_empty(), "conflict closed");
        let rec = s.resolve(&rp).unwrap().unwrap();
        assert_eq!(s.pending_upload(rec.ino).unwrap().unwrap().path, w);
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn meta_back_to_server_bit() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.set_local_executable(f.ino, true).unwrap();
        assert!(s.node_by_ino(f.ino).unwrap().unwrap().executable);
        let id = fail(&s, f.ino, "meta");
        revert_op(&mut s, id).unwrap();
        let f2 = s.node_by_ino(f.ino).unwrap().unwrap();
        assert!(!f2.executable && f2.base.is_none());
        assert!(s.ops(false).unwrap().is_empty());
    }
}
