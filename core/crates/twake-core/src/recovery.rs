//! Nothing lost after a crash or a revoked share (ADR 021).
//!
//! - **Pending folder after a crash** ([`reconcile_pending`], at mount): a work file no op
//!   references is the leftover of a write handle that was never closed (crash between the
//!   first `write` and `release`). If its content equals the item's current content (opened
//!   for writing, nothing changed) it is removed; otherwise it is **recovered**: uploaded as
//!   a new file into the « Récupérés » folder of the personal drive. An upload op whose
//!   content file vanished (pending folder emptied by hand) is dropped and the item goes
//!   back to the server version, with an `upload_lost` activity entry.
//! - **Revoked shares and removed shared drives** ([`retire_share`], at share discovery):
//!   the drive's rows, feed position and cached contents are removed; local changes not sent
//!   yet (pending uploads, conflict copies, failed uploads) are recovered into
//!   « Récupérés/<drive name> » first.
//!
//! « Récupérés » is an ordinary folder of the personal drive (created by an op, offline
//! included): recovered contents reach the server like any local creation, so they are
//! safe even if this device is lost, and the user sees them in every client.

use crate::store::{Node, Share, Store, TMP_ID_PREFIX};
use crate::{ROOT_DIR_ID, Result, drive_feed};
use rusqlite::params;
use std::path::Path;

/// Name of the folder holding recovered contents (personal drive root).
pub const RECOVERED_DIR_NAME: &str = "Récupérés";

#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct Report {
    /// Unreferenced work files with nothing new in them, removed.
    pub removed: u64,
    /// Unreferenced work files with new content, uploaded into « Récupérés ».
    pub recovered: u64,
    /// Upload ops whose content file is gone (dropped, item back to the server version).
    pub lost: u64,
}

impl Report {
    pub fn changed(&self) -> bool {
        self.removed + self.recovered + self.lost > 0
    }
}

fn file_md5(path: &Path) -> std::io::Result<(String, u64)> {
    let mut f = std::fs::File::open(path)?;
    let mut w = crate::util::Md5Writer::new(std::io::sink());
    std::io::copy(&mut f, &mut w)?;
    let size = w.written;
    Ok((w.finish().1, size))
}

/// Inode encoded in a work file name (`<ino>-<fh>-<pid>`).
fn work_file_ino(name: &str) -> Option<u64> {
    let mut it = name.split('-');
    let ino = it.next()?.parse().ok()?;
    it.next()?.parse::<u64>().ok()?;
    it.next()?.parse::<u32>().ok()?;
    Some(ino)
}

/// Reconciles the pending folder with the ops at start (see module doc). Must run before
/// the mount serves requests (no handle can be open yet).
pub fn reconcile_pending(store: &mut Store, pending_dir: &Path) -> Result<Report> {
    let mut report = Report::default();
    // Ops whose content vanished.
    for op in store.ops(false)? {
        if op.kind != "upload" || op.path.is_empty() || Path::new(&op.path).exists() {
            continue;
        }
        let node = store.node_by_ino(op.ino)?;
        let path = node.as_ref().map(|n| store.path_of(n)).transpose()?;
        tracing::error!(op = op.id, path = ?path, "content of a queued upload is gone: dropped");
        store.op_done(op.id)?;
        if let Some(n) = node {
            if n.is_tmp() {
                if !store.has_pending_ops(n.ino)? {
                    store.local_trash(n.ino, 0.0, false)?;
                }
            } else {
                store.transaction(|tx| {
                    tx.execute(
                        "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL WHERE ino = ?1",
                        params![n.ino as i64],
                    )?;
                    Ok(())
                })?;
                store.clean_if_synced(n.ino)?;
            }
        }
        store.log_activity(
            "upload_lost",
            serde_json::json!({"path": path,
                "reason": "the content waiting to be sent was removed from the pending folder"}),
        )?;
        report.lost += 1;
    }
    let Ok(dir) = std::fs::read_dir(pending_dir) else {
        return Ok(report);
    };
    let mut files: Vec<std::path::PathBuf> = dir
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.path())
        .collect();
    files.sort();
    for path in files {
        let p = path.to_string_lossy().into_owned();
        if store.path_referenced(&p)? {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let node = work_file_ino(&name)
            .map(|ino| store.node_by_ino(ino))
            .transpose()?
            .flatten();
        let (md5, size) = match file_md5(&path) {
            Ok(x) => x,
            Err(e) => {
                tracing::warn!(path = %p, "pending folder: unreadable leftover kept: {e}");
                continue;
            }
        };
        // A new file (never sent) without its upload queued: the content goes in place.
        if let Some(n) = node.as_ref().filter(|n| n.is_tmp() && !n.is_dir())
            && store.pending_upload(n.ino)?.is_none()
        {
            store.set_local_content(n.ino, size, &md5)?;
            store.enqueue_upload(n.ino, None, &p, &md5, size)?;
            let path = store.path_of(n)?;
            tracing::warn!(path = %path, "new file never closed before a crash: kept in place");
            store.log_activity(
                "recovered",
                serde_json::json!({"path": path, "name": n.name, "size": size, "in_place": true,
                    "reason": "crash: new file written but never closed"}),
            )?;
            report.recovered += 1;
            continue;
        }
        let unchanged = match &node {
            Some(n) => n.md5.as_deref() == Some(md5.as_str()) || (size == 0 && n.size == 0),
            None => size == 0,
        };
        if unchanged {
            let _ = std::fs::remove_file(&path);
            report.removed += 1;
            continue;
        }
        let base = node
            .as_ref()
            .map(|n| n.name.clone())
            .unwrap_or_else(|| "fichier".into());
        let ino = recover_file(store, None, &base, &p, &md5, size)?;
        let rpath = store
            .node_by_ino(ino)?
            .map(|n| store.path_of(&n))
            .transpose()?;
        tracing::warn!(from = %p, to = ?rpath, "unsaved content found after a crash: recovered");
        store.log_activity(
            "recovered",
            serde_json::json!({"path": rpath, "name": base, "size": size,
                "reason": "crash: content written but never saved"}),
        )?;
        report.recovered += 1;
    }
    // New files whose creation never got an upload (crash before the first write): sent
    // empty, as created.
    let orphans: Vec<u64> = {
        let mut st = store.conn.prepare(
            "SELECT ino FROM nodes WHERE id LIKE 'tmp-%' AND kind = 'file' AND trashed = 0 \
             AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.ino = nodes.ino)",
        )?;
        st.query_map([], |r| r.get::<_, i64>(0).map(|i| i as u64))?
            .collect::<rusqlite::Result<_>>()?
    };
    for ino in orphans {
        std::fs::create_dir_all(pending_dir)?;
        let p = pending_dir.join(format!("{ino}-0-0"));
        std::fs::write(&p, b"")?;
        let md5 = crate::util::md5_base64(b"");
        store.set_local_content(ino, 0, &md5)?;
        store.enqueue_upload(ino, None, &p.to_string_lossy(), &md5, 0)?;
        report.recovered += 1;
    }
    Ok(report)
}

/// The « Récupérés » folder (and an optional sub-folder), created locally if missing.
pub fn recovered_dir(store: &mut Store, sub: Option<&str>) -> Result<String> {
    let dir = match store.child(ROOT_DIR_ID, RECOVERED_DIR_NAME)? {
        Some(n) if n.is_dir() => n.id,
        _ => store.create_local_dir(ROOT_DIR_ID, RECOVERED_DIR_NAME)?.id,
    };
    let Some(sub) = sub else { return Ok(dir) };
    Ok(match store.child(&dir, sub)? {
        Some(n) if n.is_dir() => n.id,
        _ => store.create_local_dir(&dir, sub)?.id,
    })
}

/// Free name for a recovered item in folder `dir`: `name` with the suffix
/// « (récupéré AAAA-MM-JJ) » (before the extension of a file), then « … AAAA-MM-JJ 2) »…
pub fn recovered_name(store: &Store, dir: &str, name: &str, is_dir: bool) -> Result<String> {
    let date = crate::util::today_local();
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && !is_dir => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    let mut candidate = format!("{stem} (récupéré {date}){ext}");
    let mut n = 2;
    while store.child(dir, &candidate)?.is_some() {
        candidate = format!("{stem} (récupéré {date} {n}){ext}");
        n += 1;
    }
    Ok(candidate)
}

/// Queues the upload of content `path` as a new file named after `name` (suffix
/// « (récupéré AAAA-MM-JJ) », free name) in « Récupérés[/sub] ». Returns its inode.
pub fn recover_file(
    store: &mut Store,
    sub: Option<&str>,
    name: &str,
    path: &str,
    md5: &str,
    size: u64,
) -> Result<u64> {
    let dir = recovered_dir(store, sub)?;
    let candidate = recovered_name(store, &dir, name, false)?;
    let node = store.create_local_file(&dir, &candidate)?;
    store.set_local_content(node.ino, size, md5)?;
    store.enqueue_upload(node.ino, None, path, md5, size)?;
    Ok(node.ino)
}

/// Removes a sharing that disappeared (revoked, left, or drive deleted). For a shared
/// drive: local changes not sent yet are recovered into « Récupérés/<name> », then the
/// drive's rows, feed position, ops and cached contents go. Returns the inodes removed
/// (kernel invalidation) and the cache files to delete.
pub fn retire_share(store: &mut Store, share: &Share) -> Result<(Vec<u64>, Vec<String>, u64)> {
    let mut recovered = 0u64;
    if share.kind != "drive" {
        store.transaction(|tx| {
            tx.execute(
                "DELETE FROM shares WHERE sharing_id = ?1",
                params![share.sharing_id],
            )?;
            Ok(())
        })?;
        store.log_activity(
            "share_removed",
            serde_json::json!({"name": share.name, "kind": share.kind, "recovered": 0}),
        )?;
        return Ok((Vec::new(), Vec::new(), 0));
    }
    let feed = drive_feed(&share.sharing_id);
    // Local changes of the drive: contents of uploads in any state (pending, conflict,
    // failed: a read-only refusal too), newest per item.
    let pending: Vec<(u64, String, String, String, u64)> = {
        let mut st = store.conn.prepare(
            "SELECT n.ino, coalesce(n.l_name, n.name), o.path, o.md5, o.size FROM ops o \
             JOIN nodes n ON n.ino = o.ino WHERE n.feed = ?1 AND o.kind = 'upload' \
             AND o.path != '' ORDER BY o.id DESC",
        )?;
        st.query_map(params![feed], |r| {
            Ok((
                r.get::<_, i64>(0)? as u64,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get::<_, i64>(4)? as u64,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    let mut seen = std::collections::HashSet::new();
    let mut keep_paths: Vec<String> = Vec::new();
    for (ino, name, path, md5, size) in pending {
        if !seen.insert(ino) || !Path::new(&path).exists() {
            continue;
        }
        recover_file(store, Some(&share.name), &name, &path, &md5, size)?;
        keep_paths.push(path);
        recovered += 1;
    }
    let inos: Vec<u64> = {
        let mut st = store
            .conn
            .prepare("SELECT ino FROM nodes WHERE feed = ?1")?;
        st.query_map(params![feed], |r| r.get::<_, i64>(0).map(|i| i as u64))?
            .collect::<rusqlite::Result<_>>()?
    };
    let mut obsolete = Vec::new();
    store.transaction(|tx| {
        // Ops of the drive's items (their contents were taken over by the recovered files).
        tx.execute(
            "DELETE FROM ops WHERE ino IN (SELECT ino FROM nodes WHERE feed = ?1)",
            params![feed],
        )?;
        tx.execute(
            "UPDATE conflicts SET state = 'resolved', resolution = 'share_removed' \
             WHERE state = 'open' AND (orig_ino IN (SELECT ino FROM nodes WHERE feed = ?1) \
               OR copy_ino IN (SELECT ino FROM nodes WHERE feed = ?1))",
            params![feed],
        )?;
        {
            let mut st = tx.prepare(
                "DELETE FROM cache WHERE id IN (SELECT id FROM nodes WHERE feed = ?1) RETURNING path",
            )?;
            obsolete.extend(
                st.query_map(params![feed], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
            );
        }
        tx.execute("DELETE FROM nodes WHERE feed = ?1", params![feed])?;
        tx.execute("DELETE FROM feeds WHERE feed = ?1", params![feed])?;
        tx.execute(
            "DELETE FROM shares WHERE sharing_id = ?1",
            params![share.sharing_id],
        )?;
        crate::store::bump_seq(tx)?;
        Ok(())
    })?;
    // The « Drives partagés » folder goes with the last drive.
    if store.shares()?.iter().all(|s| s.kind != "drive") {
        store.transaction(|tx| {
            tx.execute(
                "DELETE FROM nodes WHERE id = ?1 AND NOT EXISTS \
                 (SELECT 1 FROM nodes WHERE parent_id = ?1)",
                params![crate::SHARED_DRIVES_DIR_ID],
            )?;
            Ok(())
        })?;
    }
    tracing::warn!(drive = %share.name, recovered, rows = inos.len(), "shared drive removed locally");
    store.log_activity(
        "share_removed",
        serde_json::json!({"name": share.name, "kind": share.kind, "recovered": recovered}),
    )?;
    let _ = keep_paths;
    Ok((inos, obsolete, recovered))
}

/// True when a node is a local creation not sent yet.
pub fn is_local_only(n: &Node) -> bool {
    n.id.starts_with(TMP_ID_PREFIX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::{dir, file, initial, page};
    use crate::util::md5_base64;

    fn tmpdir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("twake-recovery-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn crash_leftovers_are_removed_or_recovered() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d = tmpdir("crash");
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        // f1's remote md5 is "x": a leftover with other bytes is new content.
        std::fs::write(d.join(format!("{}-3-999", f1.ino)), b"edited, never saved").unwrap();
        std::fs::write(d.join("4242-9-999"), b"").unwrap(); // empty, unknown: removed
        // Referenced by an op: kept as is.
        let n = s.create_local_file(ROOT_DIR_ID, "q.txt").unwrap();
        let q = d.join(format!("{}-1-999", n.ino));
        std::fs::write(&q, b"q").unwrap();
        s.enqueue_upload(n.ino, None, q.to_str().unwrap(), &md5_base64(b"q"), 1)
            .unwrap();
        // A new file never closed (no op): its content goes in place.
        let t = s.create_local_file(ROOT_DIR_ID, "neuf.txt").unwrap();
        std::fs::write(d.join(format!("{}-5-999", t.ino)), b"brouillon").unwrap();
        // A new file created, then crash before any write: sent empty.
        let e = s.create_local_file(ROOT_DIR_ID, "vide.txt").unwrap();
        // An op whose content vanished.
        let m = s.create_local_file(ROOT_DIR_ID, "gone.txt").unwrap();
        s.enqueue_upload(m.ino, None, "/nonexistent/x", &md5_base64(b"z"), 1)
            .unwrap();
        let r = reconcile_pending(&mut s, &d).unwrap();
        assert_eq!((r.removed, r.recovered, r.lost), (1, 3, 1), "{r:?}");
        let up = s.pending_upload(t.ino).unwrap().expect("in place");
        assert_eq!(up.md5, md5_base64(b"brouillon"));
        assert_eq!(s.pending_upload(e.ino).unwrap().unwrap().size, 0);
        assert!(q.exists());
        let rec = s
            .resolve(&format!("/{RECOVERED_DIR_NAME}"))
            .unwrap()
            .unwrap();
        let kids = s.children(&rec.id).unwrap();
        assert_eq!(kids.len(), 1);
        assert!(kids[0].name.starts_with("a (récupéré "), "{}", kids[0].name);
        let kinds: Vec<String> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert!(
            kinds.contains(&"mkdir".to_string())
                && kinds.iter().filter(|k| *k == "upload").count() == 4,
            "{kinds:?}"
        );
        assert!(s.resolve("/gone.txt").unwrap().is_none());
        // Second run: nothing left to do.
        assert!(!reconcile_pending(&mut s, &d).unwrap().changed());
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn removed_drive_keeps_unsent_changes() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let share = Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "Équipe".into(),
            read_only: false,
            owner: None,
            instance: Some("https://a.example".into()),
        };
        s.upsert_share(&share).unwrap();
        s.ensure_drive_root("S1", "droot", "Équipe").unwrap();
        s.apply_page(
            "drive:S1",
            &page(&format!(
                r#"{{"last_seq":"2-d","pending":0,"results":[{},{}]}}"#,
                dir("dsub", "1-s", "droot", "Sub", "/E/Sub", "1-d"),
                file("dfile", "1-x", "dsub", "plan.txt", "2-d"),
            )),
        )
        .unwrap();
        let d = tmpdir("drive");
        let f = s.node_by_id("dfile").unwrap().unwrap();
        let w = d.join("w");
        std::fs::write(&w, b"local edit").unwrap();
        s.set_local_content(f.ino, 10, &md5_base64(b"local edit"))
            .unwrap();
        s.enqueue_upload(
            f.ino,
            Some("1-x"),
            w.to_str().unwrap(),
            &md5_base64(b"local edit"),
            10,
        )
        .unwrap();
        let (gone, _obsolete, rec) = retire_share(&mut s, &share).unwrap();
        assert_eq!(rec, 1);
        assert_eq!(gone.len(), 3, "root, Sub, plan.txt");
        assert!(s.node_by_id("dfile").unwrap().is_none());
        assert!(s.last_seq("drive:S1").unwrap().is_none());
        assert!(s.shares().unwrap().is_empty());
        let r = s
            .resolve(&format!("/{RECOVERED_DIR_NAME}/Équipe"))
            .unwrap()
            .expect("Récupérés/Équipe");
        let kids = s.children(&r.id).unwrap();
        assert!(kids[0].name.starts_with("plan (récupéré "));
        let up = s.pending_upload(kids[0].ino).unwrap().unwrap();
        assert_eq!(
            up.path,
            w.to_str().unwrap(),
            "same content file, now sent as a new file"
        );
        assert!(s.resolve("/Drives partagés").unwrap().is_none());
        std::fs::remove_dir_all(d).ok();
    }
}
