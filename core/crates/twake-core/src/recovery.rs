//! Nothing lost after a crash or a revoked share (ADR 021).
//!
//! - **Pending folder after a crash** ([`reconcile_pending`], at mount): a work file no op
//!   references is the leftover of a write handle that was never closed (crash between the
//!   first `write` and `release`). If its content equals the item's current content (opened
//!   for writing, nothing changed) it is removed; otherwise it is **recovered**: uploaded as
//!   a new file into the « Récupérés » folder of the personal drive. The content of a save
//!   recorded but not queued (crash between the two) is queued in place. An upload op whose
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
        // A new file (never sent), or a recorded save, without its upload queued: the content
        // goes in place.
        let saved = |n: &Node| n.local_content && n.md5.as_deref() == Some(md5.as_str());
        if let Some(n) = node
            .as_ref()
            .filter(|n| !n.is_dir() && (n.is_tmp() || saved(n)))
            && store.pending_upload(n.ino)?.is_none()
        {
            let (base, reason) = if n.is_tmp() {
                (None, "crash: new file written but never closed")
            } else {
                (Some(n.rev.as_str()), "crash: content saved but not queued")
            };
            store.set_local_content(n.ino, size, &md5)?;
            store.enqueue_upload(n.ino, base, &p, &md5, size)?;
            let path = store.path_of(n)?;
            tracing::warn!(path = %path, "{reason}: kept in place");
            store.log_activity(
                "recovered",
                serde_json::json!({"path": path, "name": n.name, "size": size, "in_place": true,
                    "reason": reason}),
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
            // Drives shown inside this folder (P50): back under « Drives partagés ».
            tx.execute(
                "DELETE FROM drive_links WHERE enclosure = ?1",
                params![format!("folder:{}", share.sharing_id)],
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
    // P50: drives shown inside this one (we are still members) take their subtree back, before
    // anything of this drive goes; a link to this drive (nested in another one) goes.
    store.transaction(|tx| {
        let nested: Vec<String> = {
            let mut st = tx.prepare(
                "SELECT s.sharing_id FROM shares s JOIN nodes n ON n.id = s.root_id \
                 WHERE s.kind = 'drive' AND s.sharing_id != ?1 AND n.feed = ?2",
            )?;
            st.query_map(params![share.sharing_id, feed], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for sid in nested {
            let seq = crate::store::bump_seq(tx)?;
            crate::nested::hand_over(tx, &sid, &feed, seq)?;
        }
        tx.execute(
            "DELETE FROM drive_links WHERE sharing_id = ?1",
            params![share.sharing_id],
        )?;
        Ok(())
    })?;
    // H3: what was moved out of the drive locally (move not sent yet) stays at its
    // destination, as a new item; what was moved into it goes back to its server place.
    let (kept, unavailable, mut obsolete) = keep_moved_out(store, &feed)?;
    let returned = return_moved_in(store, &feed)?;
    // P51: folders created and renames made on this device in the drive, not sent: they go
    // with the drive (their files go to « Récupérés »); said in the activity.
    let dropped = unsent_tree_changes(store, &feed)?;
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
    store.transaction(|tx| {
        tx.execute("DELETE FROM deferred_deletes WHERE feed = ?1", params![feed])?;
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
    if !dropped.is_empty() {
        tracing::warn!(drive = %share.name, folders = dropped.folders.len(),
            renames = dropped.renames.len(), "removed shared drive: unsent folders and renames dropped");
        store.log_activity(
            "drive_changes_dropped",
            serde_json::json!({"drive": share.name, "sharing_id": share.sharing_id,
                "folders": dropped.folders, "renames": dropped.renames,
                "recovered": recovered,
                "recovered_in": format!("/{RECOVERED_DIR_NAME}/{}", share.name),
                "reason": "the shared drive was removed before these changes made on this device \
                           were sent: the folders and new names are gone with it, the files \
                           changed here are in « Récupérés »"}),
        )?;
    }
    tracing::warn!(drive = %share.name, recovered, kept, unavailable, returned,
        rows = inos.len(), "shared drive removed locally");
    store.log_activity(
        "share_removed",
        serde_json::json!({"name": share.name, "kind": share.kind, "recovered": recovered,
            "kept_moved_out": kept, "unavailable": unavailable, "returned": returned}),
    )?;
    let _ = keep_paths;
    Ok((inos, obsolete, recovered))
}

/// Folders created and renames/moves made locally in a drive's feed and not sent yet (P51).
#[derive(Debug, Default)]
struct UnsentTreeChanges {
    /// Paths (Drive paths, local names) of the folders created on this device.
    folders: Vec<String>,
    /// `{path, from}`: current path, and the name on the server before the rename.
    renames: Vec<serde_json::Value>,
}

impl UnsentTreeChanges {
    fn is_empty(&self) -> bool {
        self.folders.is_empty() && self.renames.is_empty()
    }
}

fn unsent_tree_changes(store: &Store, feed: &str) -> Result<UnsentTreeChanges> {
    let rows: Vec<(u64, String, Option<String>, String)> = {
        let mut st = store.conn.prepare(
            "SELECT n.ino, o.kind, n.b_name, n.name FROM ops o JOIN nodes n ON n.ino = o.ino \
             WHERE n.feed = ?1 AND o.kind IN ('mkdir', 'move') \
             AND o.state IN ('pending', 'conflict', 'failed', 'refused') ORDER BY o.id",
        )?;
        st.query_map(params![feed], |r| {
            Ok((r.get::<_, i64>(0)? as u64, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    let mut out = UnsentTreeChanges::default();
    let mut seen = std::collections::HashSet::new();
    for (ino, kind, base_name, remote_name) in rows {
        if !seen.insert((ino, kind.clone())) {
            continue;
        }
        let Some(n) = store.node_by_ino(ino)? else {
            continue;
        };
        let path = store.path_of(&n)?;
        if kind == "mkdir" {
            out.folders.push(path);
        } else if !n.is_tmp() {
            let from = base_name.unwrap_or(remote_name);
            out.renames
                .push(serde_json::json!({"path": path, "from": from}));
        }
    }
    Ok(out)
}

/// H3: items of drive feed `feed` moved locally out of the drive (the move was not sent yet:
/// it can no longer be, the drive is gone) are kept where the user put them, as new items of
/// their destination: folders are created again, files sent with their local content (a
/// pending edit, else the cached copy). A file whose content is not on this device cannot be
/// kept (counted `unavailable`, logged). Returns (items kept, items unavailable, cache files
/// made obsolete).
fn keep_moved_out(store: &mut Store, feed: &str) -> Result<(u64, u64, Vec<String>)> {
    let roots: Vec<u64> = {
        let mut st = store.conn.prepare(
            "SELECT n.ino FROM nodes n JOIN nodes p ON p.id = n.vis_parent WHERE n.feed = ?1 \
             AND p.feed != ?1 AND n.l_parent_id IS NOT NULL AND coalesce(n.l_trashed, n.trashed) = 0",
        )?;
        st.query_map(params![feed], |r| r.get::<_, i64>(0).map(|i| i as u64))?
            .collect::<rusqlite::Result<_>>()?
    };
    let (mut kept, mut unavailable, mut obsolete) = (0u64, 0u64, Vec::new());
    for ino in roots {
        let Some(root) = store.node_by_ino(ino)? else {
            continue;
        };
        let dest_feed = store.feed_of(root.parent_id.as_deref().unwrap_or(ROOT_DIR_ID))?;
        let path = store.path_of(&root)?;
        let (k, u) = keep_subtree(store, &root, &dest_feed, &mut obsolete)?;
        kept += k;
        unavailable += u;
        tracing::warn!(path = %path, kept = k, unavailable = u,
            "moved out of a removed shared drive before the move was sent: kept as new items");
        store.log_activity(
            "moved_out_kept",
            serde_json::json!({"path": path, "kept": k, "unavailable": u,
                "reason": "moved out of a shared drive that was removed before the move was sent: \
                           kept here as a new item"}),
        )?;
    }
    Ok((kept, unavailable, obsolete))
}

/// One node of [`keep_moved_out`] and its visible subtree (top-down).
fn keep_subtree(
    store: &mut Store,
    n: &Node,
    dest_feed: &str,
    obsolete: &mut Vec<String>,
) -> Result<(u64, u64)> {
    let kids = if n.is_dir() {
        store.children(&n.id)?
    } else {
        Vec::new()
    };
    if !n.is_dir() && !n.is_tmp() {
        let cached = store.cache_get(&n.id)?;
        if store.pending_upload(n.ino)?.is_some() {
            // The pending edit is the content to keep; the cached server copy goes.
            if let Some(c) = cached {
                store.cache_remove(&n.id)?;
                obsolete.push(c.path);
            }
        } else if let Some(c) = store
            .cache_valid_for(n)?
            .filter(|c| Path::new(&c.path).exists())
        {
            // The cached copy becomes the content of the new file (not a cache entry any
            // more: the upload moves it back into the cache once sent).
            store.cache_remove(&n.id)?;
            store.set_local_content(n.ino, c.size, &c.md5)?;
            store.enqueue_upload(n.ino, None, &c.path, &c.md5, c.size)?;
        } else {
            tracing::warn!(id = %n.id, name = %n.name, "content not on this device: cannot be kept");
            return Ok((0, 1)); // stays in the drive's feed: removed with it
        }
    }
    if !n.is_tmp() && !store.recreate_as_new(n.ino)? {
        return Ok((0, 1));
    }
    store.transaction(|tx| {
        tx.execute(
            "UPDATE nodes SET feed = ?2 WHERE ino = ?1",
            params![n.ino as i64, dest_feed],
        )?;
        Ok(())
    })?;
    let (mut kept, mut unavailable) = (1u64, 0u64);
    for k in kids {
        // Re-read: the parent's identity changed.
        if let Some(k) = store.node_by_ino(k.ino)?
            && k.feed == n.feed
        {
            let (a, b) = keep_subtree(store, &k, dest_feed, obsolete)?;
            kept += a;
            unavailable += b;
        }
    }
    Ok((kept, unavailable))
}

/// H3, other way: items moved locally into drive feed `feed` (move not sent yet) go back to
/// their place on the server (a rename is kept); new items created elsewhere then moved into
/// the drive follow the drive's local changes (recovered into « Récupérés »). Returns how
/// many items went back.
fn return_moved_in(store: &mut Store, feed: &str) -> Result<u64> {
    store.transaction(|tx| {
        // Not sent yet anywhere: treated as the drive's own local creations.
        tx.execute(
            "UPDATE nodes SET feed = ?1 WHERE id LIKE 'tmp-%' AND feed != ?1 \
               AND parent_id IN (SELECT id FROM nodes WHERE feed = ?1)",
            params![feed],
        )?;
        let seq = crate::store::bump_seq(tx)?;
        let n = tx.execute(
            "UPDATE nodes SET l_parent_id = NULL, local_seq = ?2 WHERE feed != ?1 AND l_parent_id IN \
               (SELECT id FROM nodes WHERE feed = ?1)",
            params![feed, seq],
        )?;
        Ok(n as u64)
    })
}

/// « Annuler » on the alert of a shared drive that refuses our writes (P35): the refused
/// changes are given up there, nothing is lost: contents (edits, new files) go to
/// « Récupérés/<drive> » in the personal drive (ADR 021), the items come back to the server
/// version (moves and `chmod` undone, deletions cancelled, folders created here dropped once
/// their content is recovered). Returns (changes given up, contents recovered).
pub fn cancel_refused(store: &mut Store, sharing_id: &str) -> Result<(u64, u64)> {
    let Some(share) = store
        .shares()?
        .into_iter()
        .find(|s| s.sharing_id == sharing_id)
    else {
        return Ok((0, 0));
    };
    let feed = drive_feed(sharing_id);
    let refused: Vec<crate::store::Op> = store
        .due_refused_ops(f64::INFINITY)?
        .into_iter()
        .filter(|o| {
            store
                .node_by_ino(o.ino)
                .ok()
                .flatten()
                .is_some_and(|n| n.feed == feed)
        })
        .collect();
    let (mut given_up, mut recovered) = (0u64, 0u64);
    for op in refused {
        let Some(n) = store.node_by_ino(op.ino)? else {
            continue;
        };
        given_up += 1;
        match op.kind.as_str() {
            "upload" => {
                if Path::new(&op.path).exists() {
                    recover_file(
                        store,
                        Some(&share.name),
                        &n.name,
                        &op.path,
                        &op.md5,
                        op.size,
                    )?;
                    recovered += 1;
                }
                store.op_done(op.id)?;
                if n.is_tmp() {
                    drop_local_subtree(store, &n, &share.name, &mut recovered)?;
                } else {
                    store.transaction(|tx| {
                        let seq = crate::store::bump_seq(tx)?;
                        tx.execute(
                            "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL,                              local_seq = ?2 WHERE ino = ?1",
                            params![n.ino as i64, seq],
                        )?;
                        Ok(())
                    })?;
                }
            }
            "mkdir" => {
                store.op_done(op.id)?;
                drop_local_subtree(store, &n, &share.name, &mut recovered)?;
            }
            "move" => {
                store.op_done(op.id)?;
                store.transaction(|tx| {
                    let seq = crate::store::bump_seq(tx)?;
                    tx.execute(
                        "UPDATE nodes SET l_parent_id = NULL, l_name = NULL, local_seq = ?2                          WHERE ino = ?1",
                        params![n.ino as i64, seq],
                    )?;
                    Ok(())
                })?;
            }
            "meta" => {
                store.op_done(op.id)?;
                store.transaction(|tx| {
                    let seq = crate::store::bump_seq(tx)?;
                    tx.execute(
                        "UPDATE nodes SET l_executable = NULL, local_seq = ?2 WHERE ino = ?1",
                        params![n.ino as i64, seq],
                    )?;
                    Ok(())
                })?;
            }
            _ => {
                store.op_done(op.id)?;
                if n.local_trashed == Some(true) {
                    store.untrash_local(n.ino)?;
                }
            }
        }
        if store.node_by_ino(n.ino)?.is_some() {
            store.clean_if_synced(n.ino)?;
        }
    }
    store.clear_refused_alerts()?;
    tracing::warn!(drive = %share.name, given_up, recovered, "refused changes given up (contents recovered)");
    store.log_activity(
        "refused_cancelled",
        serde_json::json!({"drive": share.name, "sharing_id": sharing_id, "changes": given_up,
            "recovered": recovered,
            "reason": "changes refused by the shared drive given up: contents kept in « Récupérés »"}),
    )?;
    Ok((given_up, recovered))
}

/// Drops a local creation (never sent) and its local subtree, after recovering the contents
/// of the new files under it into « Récupérés/<sub> ».
fn drop_local_subtree(store: &mut Store, n: &Node, sub: &str, recovered: &mut u64) -> Result<()> {
    for k in store.children(&n.id)? {
        if k.is_tmp() {
            if let Some(up) = store.pending_upload(k.ino)?
                && Path::new(&up.path).exists()
            {
                recover_file(store, Some(sub), &k.name, &up.path, &up.md5, up.size)?;
                *recovered += 1;
            }
            drop_local_subtree(store, &k, sub, recovered)?;
        }
    }
    store.transaction(|tx| {
        // The recovered files reference the same content files: only the ops go.
        tx.execute("DELETE FROM ops WHERE ino = ?1", params![n.ino as i64])?;
        tx.execute("DELETE FROM nodes WHERE ino = ?1", params![n.ino as i64])?;
        Ok(())
    })?;
    store.extend_gone(&[n.ino]);
    Ok(())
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

    /// Killed after a save was recorded and before it was queued: the item shows the new
    /// content, the server must get it.
    #[test]
    fn a_save_recorded_but_not_queued_is_sent() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d = tmpdir("half-save");
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        let (p, md5) = (d.join(format!("{}-3-999", f1.ino)), md5_base64(b"saved"));
        std::fs::write(&p, b"saved").unwrap();
        // Another handle opened on the same content, never closed: nothing new in it.
        std::fs::write(d.join(format!("{}-4-999", f1.ino)), b"saved").unwrap();
        s.set_local_content(f1.ino, 5, &md5).unwrap();
        let r = reconcile_pending(&mut s, &d).unwrap();
        assert_eq!((r.removed, r.recovered, r.lost), (1, 1, 0), "{r:?}");
        let up = s.pending_upload(f1.ino).unwrap().expect("queued");
        assert_eq!((up.md5, up.size), (md5, 5));
        assert_eq!(up.base_rev, Some(f1.rev));
        assert!(p.exists() && up.path == p.to_string_lossy());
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

    fn member_drive(s: &mut Store, read_only: bool) -> Share {
        let share = Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "Équipe".into(),
            read_only,
            owner: None,
            instance: Some("https://a.example".into()),
        };
        s.upsert_share(&share).unwrap();
        s.ensure_drive_root("S1", "droot", "Équipe").unwrap();
        s.apply_page(
            "drive:S1",
            &page(&format!(
                r#"{{"last_seq":"3-d","pending":0,"results":[{},{},{}]}}"#,
                dir("dsub", "1-s", "droot", "Sub", "/E/Sub", "1-d"),
                file("dfile", "1-x", "dsub", "plan.txt", "2-d"),
                file("dnot", "1-y", "dsub", "absent.txt", "3-d"),
            )),
        )
        .unwrap();
        share
    }

    /// H3 (EDGE-SD-04): a cached file moved out of a drive (move not sent), then the drive
    /// removed: it stays where the user put it, as a new file with the cached content; a
    /// folder moved out comes with its cached files (the others cannot be kept); an item
    /// moved into the drive goes back to its server place.
    #[test]
    fn removed_drive_keeps_what_was_moved_out() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let share = member_drive(&mut s, false);
        let d = tmpdir("moved-out");
        let cached = d.join("cached");
        std::fs::write(&cached, b"abc").unwrap();
        s.cache_put(&crate::store::CacheEntry {
            id: "dfile".into(),
            rev: "1-x".into(),
            md5: "x".into(),
            size: 3,
            path: cached.to_str().unwrap().into(),
        })
        .unwrap();
        // Listed, without a file to send: the system keeps the contents itself (macOS), or someone emptied the cache.
        s.cache_put(&crate::store::CacheEntry {
            id: "dnot".into(),
            rev: "1-y".into(),
            md5: "x".into(),
            size: 3,
            path: String::new(),
        })
        .unwrap();
        // Out: the folder Sub (with plan.txt cached, absent.txt not) into the personal Docs.
        let sub = s.node_by_id("dsub").unwrap().unwrap();
        s.local_move(sub.ino, "d1", "Sub").unwrap();
        // In: the personal a.txt into the drive's root.
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f1.ino, "droot", "a.txt").unwrap();
        let (_gone, obsolete, _) = retire_share(&mut s, &share).unwrap();
        assert!(!obsolete.contains(&cached.to_str().unwrap().to_owned()));
        let sub2 = s.node_by_ino(sub.ino).unwrap().expect("folder kept");
        assert!(sub2.is_tmp() && sub2.feed == "personal");
        assert_eq!(s.path_of(&sub2).unwrap(), "/Docs/Sub");
        let kids = s.children(&sub2.id).unwrap();
        assert_eq!(kids.len(), 1, "only the cached file: {kids:?}");
        let up = s.pending_upload(kids[0].ino).unwrap().expect("sent as new");
        assert_eq!(up.path, cached.to_str().unwrap());
        assert!(s.cache_get("dfile").unwrap().is_none());
        let kinds: Vec<String> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert!(kinds.contains(&"mkdir".to_owned()), "{kinds:?}");
        let f1 = s.node_by_ino(f1.ino).unwrap().unwrap();
        assert_eq!(
            s.path_of(&f1).unwrap(),
            "/Docs/a.txt",
            "back to its server place"
        );
        let a = &s.activity_recent(1).unwrap()[0];
        assert_eq!(
            (
                a.kind.as_str(),
                a.data["kept_moved_out"].as_u64(),
                a.data["unavailable"].as_u64()
            ),
            ("share_removed", Some(2), Some(1))
        );
        std::fs::remove_dir_all(d).ok();
    }

    /// P51: a folder created and a rename made offline in a drive, then the drive removed:
    /// both are named in the activity (before `share_removed`).
    #[test]
    fn removed_drive_names_the_dropped_folders_and_renames() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let share = member_drive(&mut s, false);
        s.create_local_dir("dsub", "Nouveau").unwrap();
        let f = s.node_by_id("dnot").unwrap().unwrap();
        s.local_move(f.ino, "dsub", "renommé.txt").unwrap();
        retire_share(&mut s, &share).unwrap();
        let recent = s.activity_recent(2).unwrap();
        assert_eq!(recent[0].kind, "share_removed");
        let a = &recent[1];
        assert_eq!(a.kind, "drive_changes_dropped");
        assert_eq!(a.data["drive"], "Équipe");
        assert_eq!(
            a.data["folders"],
            serde_json::json!(["/Drives partagés/Équipe/Sub/Nouveau"])
        );
        assert_eq!(
            a.data["renames"],
            serde_json::json!([{"path": "/Drives partagés/Équipe/Sub/renommé.txt", "from": "absent.txt"}])
        );
        assert_eq!(a.data["recovered_in"], "/Récupérés/Équipe");
    }

    /// P35 + P6 b: a drive seen read-only in the sharings holds its pending changes as
    /// refused at once (deletions excepted); P49: what waits for a drive does not count for
    /// the rest.
    #[test]
    fn read_only_drive_holds_its_pending_changes() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        member_drive(&mut s, false);
        let f = s.node_by_id("dfile").unwrap().unwrap();
        s.set_local_content(f.ino, 4, &md5_base64(b"mine")).unwrap();
        s.enqueue_upload(f.ino, Some("1-x"), "/nowhere", &md5_base64(b"mine"), 4)
            .unwrap();
        s.create_local_dir("dsub", "Nouveau").unwrap();
        s.create_local_dir("d1", "Perso").unwrap();
        assert_eq!(s.pending_ops().unwrap(), 3);
        assert_eq!(
            s.pending_ops_outside(&["drive:S1".to_owned()]).unwrap(),
            (1, 0)
        );
        let (k, first) = s.refuse_pending_of_drive("S1", f64::MAX).unwrap();
        assert_eq!((k, first), (2, true));
        assert_eq!((s.refused_ops().unwrap(), s.pending_ops().unwrap()), (2, 1));
        let by = s.refused_by_drive().unwrap();
        assert_eq!(by[0]["ops"], 2);
        // Already alerted: no second alert for this drive.
        s.create_local_dir("dsub", "Autre").unwrap();
        assert_eq!(
            s.refuse_pending_of_drive("S1", f64::MAX).unwrap(),
            (1, false)
        );
    }

    /// P35 (EDGE-SD-08): « Annuler » on refused writes of a drive: contents go to
    /// « Récupérés/<drive> », the item shows the server version again.
    #[test]
    fn cancelled_refused_writes_are_recovered() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        member_drive(&mut s, true);
        let d = tmpdir("refused");
        let w = d.join("w");
        std::fs::write(&w, b"mine").unwrap();
        let f = s.node_by_id("dfile").unwrap().unwrap();
        s.set_local_content(f.ino, 4, &md5_base64(b"mine")).unwrap();
        s.enqueue_upload(
            f.ino,
            Some("1-x"),
            w.to_str().unwrap(),
            &md5_base64(b"mine"),
            4,
        )
        .unwrap();
        let op = s.pending_upload(f.ino).unwrap().unwrap();
        assert!(
            s.refuse_op(op.id, "S1", "403", f64::MAX).unwrap(),
            "first: alert"
        );
        assert_eq!(s.refused_ops().unwrap(), 1);
        assert_eq!(
            s.pending_ops().unwrap(),
            0,
            "not « pending »: up to date otherwise"
        );
        assert!(s.due_refused_ops(crate::store::now_f()).unwrap().is_empty());
        s.requeue_refused(Some("S1")).unwrap();
        assert_eq!(s.due_refused_ops(crate::store::now_f()).unwrap().len(), 1);
        let by = s.refused_by_drive().unwrap();
        assert_eq!(by[0]["name"], "Équipe");
        assert_eq!(by[0]["items"][0], "/Drives partagés/Équipe/Sub/plan.txt");
        let (n, rec) = cancel_refused(&mut s, "S1").unwrap();
        assert_eq!((n, rec), (1, 1));
        assert_eq!(s.refused_ops().unwrap(), 0);
        let f = s.node_by_id("dfile").unwrap().unwrap();
        assert!(!f.local_content && f.base.is_none(), "server version");
        let r = s
            .resolve(&format!("/{RECOVERED_DIR_NAME}/Équipe"))
            .unwrap()
            .expect("Récupérés/Équipe");
        let kids = s.children(&r.id).unwrap();
        assert!(kids[0].name.starts_with("plan (récupéré "));
        assert_eq!(
            s.pending_upload(kids[0].ino).unwrap().unwrap().path,
            w.to_str().unwrap()
        );
        std::fs::remove_dir_all(d).ok();
    }
}
