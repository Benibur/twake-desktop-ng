//! Planner (architecture § 4.4 and § 4.5): compares the three states of the nodes that
//! diverged on both sides and decides, without date heuristics. Runs after every pull, on
//! the dirty set only (nodes with a base, i.e. a local change not yet acknowledged).
//!
//! | local (vs base)      | remote (vs base)         | action                                   |
//! |----------------------|--------------------------|------------------------------------------|
//! | content modified     | content modified, same md5 | nothing to send, new base              |
//! | content modified     | content modified         | conflict copy "Nom (conflit X date).ext" uploaded as a new file; the server version keeps the name |
//! | modified (any)       | trashed / deleted        | restore (POST /files/trash/:id), then send the local change; recreate if gone for good |
//! | deleted              | modified                 | local delete cancelled: the remote version comes back |
//! | renamed / moved      | renamed / moved          | the server name wins (local name in the activity log) |
//! | anything else        | anything else            | no overlap: rebase the pending ops on the new revision |
//!
//! Plus: a locally created/renamed item whose name is taken by a remote item gets a conflict
//! suffix; a dirty item whose parent was trashed on the server gets its parent restored.
//! Nothing is ever lost: discarded versions stay in the Twake trash.

use crate::store::{Node, Store, TMP_ID_PREFIX, now, now_f, snapshot_base};
use crate::{Error, Result};
use rusqlite::params;
use std::path::Path;

#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct PlanStats {
    pub examined: u64,
    pub rebased: u64,
    pub content_conflicts: u64,
    pub same_content: u64,
    pub restores: u64,
    pub redownloads: u64,
    pub server_wins: u64,
    pub name_clashes: u64,
    /// Items left as they are because they could not be reconciled (logged as errors).
    pub skipped: u64,
}

impl PlanStats {
    pub fn changed(&self) -> bool {
        self.content_conflicts
            + self.same_content
            + self.restores
            + self.redownloads
            + self.server_wins
            + self.name_clashes
            + self.rebased
            > 0
    }
}

/// Name and extension (a leading dot is not one).
fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 && i < name.len() - 1 => name.split_at(i),
        _ => (name, ""),
    }
}

/// "Nom (conflit Claire 2026-12-14).ext" (extension kept).
pub fn conflict_name(name: &str, who: &str, date: &str) -> String {
    let (stem, ext) = split_ext(name);
    format!("{stem} (conflit {who} {date}){ext}")
}

/// "Nom (version écartée 2026-12-14).ext": the server version replaced by
/// [`Resolution::Mine`], in the Twake trash. A long name is cut: the server refuses more than
/// 255 bytes, and may add " (2)".
pub fn set_aside_name(name: &str, date: &str) -> String {
    let (stem, ext) = split_ext(name);
    let end = format!(" (version écartée {date}){ext}");
    let stem = &stem[..stem.floor_char_boundary(250usize.saturating_sub(end.len()))];
    format!("{stem}{end}")
}

/// Choice of the user for an open conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    /// Keep both files: the conflict mark is removed.
    KeepBoth,
    /// The local version (conflict copy) becomes a new version of the original file; the server
    /// version it replaces and the copy go to the Twake trash.
    Mine,
    /// The server version stays; the copy goes to the Twake trash (restorable).
    Server,
}

impl std::str::FromStr for Resolution {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        match s {
            "keep_both" => Ok(Self::KeepBoth),
            "mine" => Ok(Self::Mine),
            "server" => Ok(Self::Server),
            other => Err(Error::Other(format!(
                "unknown resolution {other:?} (keep_both | mine | server)"
            ))),
        }
    }
}

impl Store {
    /// Free name in `parent_id` derived from `name` with a conflict suffix.
    pub fn free_conflict_name(&self, parent_id: &str, name: &str, who: &str) -> Result<String> {
        let date = crate::util::today_local();
        let base = conflict_name(name, who, &date);
        let mut candidate = base.clone();
        let mut i = 2;
        while self.child(parent_id, &candidate)?.is_some() {
            candidate = conflict_name(name, who, &format!("{date} {i}"));
            i += 1;
        }
        Ok(candidate)
    }

    /// Runs the planner over the dirty set. `who` is the public name used in conflict
    /// copies. Returns the stats and the pending content files made obsolete.
    pub fn plan(&mut self, who: &str) -> Result<(PlanStats, Vec<String>)> {
        let mut stats = PlanStats::default();
        let mut obsolete = Vec::new();
        let diverged: Vec<Node> = {
            let sql = format!(
                // Also an item trashed on the server before its local change started (its
                // base is then the trashed revision itself, BUG-FUZZ-7): restored below.
                "SELECT {} FROM nodes WHERE b_rev IS NOT NULL AND (rev != b_rev \
                 OR (trashed = 1 AND l_trashed IS NULL AND id NOT LIKE 'tmp-%'))",
                crate::store::NODE_COLS
            );
            let mut st = self.conn.prepare(&sql)?;
            let rows = st.query_map([], |r| {
                let ino: i64 = r.get("ino")?;
                Ok(ino)
            })?;
            let inos: Vec<i64> = rows.collect::<rusqlite::Result<_>>()?;
            drop(st);
            let mut v = Vec::new();
            for ino in inos {
                if let Some(n) = self.node_by_ino(ino as u64)? {
                    v.push(n);
                }
            }
            v
        };
        for n in diverged {
            stats.examined += 1;
            // An item the planner cannot reconcile (an inconsistent row) must not stop the sync
            // of all the others: it is left as it is and logged. A database or disk error still
            // stops the cycle (BUG-FUZZ-5: every cycle failed for good, retried 4 times a second).
            match self.plan_node(&n, who, &mut stats, &mut obsolete) {
                Err(Error::Other(e)) => {
                    tracing::error!(id = %n.id, name = %n.name, "not reconciled, left as it is: {e}");
                    stats.skipped += 1;
                }
                r => r?,
            }
        }
        self.keep_folders_for_unseen_items(&mut stats)?;
        self.fix_move_cycles(&mut stats)?;
        self.restore_trashed_ancestors(&mut stats)?;
        self.fix_name_clashes(who, &mut stats)?;
        Ok((stats, obsolete))
    }

    /// Crossed moves (A into B here, B into A on the server): the local tree would hold a
    /// cycle, both folders would vanish from the mount and the server refuses the move (412).
    /// The server's arrangement wins: the local moves of the cycle are undone (a local rename
    /// is kept), logged as `move_cancelled` (BUG-EDGE-3). Nothing disappears.
    fn fix_move_cycles(&mut self, stats: &mut PlanStats) -> Result<()> {
        let moved: Vec<i64> = {
            let mut st = self.conn.prepare(
                "SELECT ino FROM nodes WHERE l_parent_id IS NOT NULL AND coalesce(l_trashed, trashed) = 0",
            )?;
            st.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for ino in moved {
            let Some(n) = self.node_by_ino(ino as u64)? else {
                continue;
            };
            // Walk up the visible parents: back to `n` = a cycle through it.
            let mut chain: Vec<Node> = Vec::new();
            let mut pid = n.parent_id.clone();
            let mut cycle = false;
            while let Some(p) = pid {
                if p == crate::ROOT_DIR_ID || chain.len() > 4096 {
                    break;
                }
                if p == n.id {
                    cycle = true;
                    break;
                }
                match self.node_by_id(&p)? {
                    Some(a) => {
                        pid = a.parent_id.clone();
                        chain.push(a);
                    }
                    None => break,
                }
            }
            if !cycle {
                continue;
            }
            chain.push(n);
            for m in chain.into_iter().filter(|m| m.local_moved) {
                let still: bool = self.conn.query_row(
                    "SELECT l_parent_id IS NOT NULL FROM nodes WHERE ino = ?1",
                    params![m.ino as i64],
                    |r| r.get(0),
                )?;
                if !still {
                    continue;
                }
                let local_parent = m.parent_id.clone();
                let tx = self.conn.unchecked_transaction()?;
                let seq = crate::store::bump_seq(&tx)?;
                tx.execute(
                    "UPDATE nodes SET l_parent_id = NULL, local_seq = ?2 WHERE ino = ?1",
                    params![m.ino as i64, seq],
                )?;
                // Nothing left to send without a local rename.
                tx.execute(
                    "DELETE FROM ops WHERE ino = ?1 AND kind = 'move' AND state IN ('pending', 'conflict') \
                     AND (SELECT l_name FROM nodes WHERE ino = ?1) IS NULL",
                    params![m.ino as i64],
                )?;
                crate::store::clean_if_synced(&tx, m.ino)?;
                tx.commit()?;
                let path = self
                    .node_by_ino(m.ino)?
                    .map(|x| self.path_of(&x))
                    .transpose()?;
                let local_dest = local_parent
                    .as_deref()
                    .map(|p| self.node_by_id(p))
                    .transpose()?
                    .flatten()
                    .map(|p| self.path_of(&p))
                    .transpose()?;
                tracing::warn!(id = %m.id, path = ?path, "crossed moves: local move undone (the server's tree wins)");
                self.log_activity(
                    "move_cancelled",
                    serde_json::json!({"path": path, "id": m.id, "local_destination": local_dest,
                        "reason": "moved here into a folder that was moved into it on the server: the server's arrangement is kept"}),
                )?;
                stats.server_wins += 1;
            }
        }
        Ok(())
    }

    /// An item brought back (deleted locally, modified on the server) below folders deleted
    /// locally too (`rm -r`): those folders come back (their trash op dropped), so that the
    /// server version is not trashed with them; their other locally deleted children keep
    /// their deletion with an op of their own (they were covered by the folder's). Same
    /// rule as for the item itself: deleted vs modified → the server version stays, in place
    /// (BUG-EDGE-4, ADR 021 « rien n'est perdu »).
    fn untrash_ancestors(&mut self, n: &Node, reason: &str) -> Result<()> {
        let mut keep_id = n.id.clone();
        let mut pid = n.parent_id.clone();
        while let Some(p) = pid {
            let Some(a) = self.node_by_id(&p)? else {
                break;
            };
            if a.local_trashed != Some(true) {
                break;
            }
            let tx = self.conn.unchecked_transaction()?;
            let seq = crate::store::bump_seq(&tx)?;
            tx.execute(
                "DELETE FROM ops WHERE ino = ?1 AND kind = 'trash' AND state IN ('pending', 'conflict')",
                params![a.ino as i64],
            )?;
            // A local rename or move went with the deletion (its op was replaced by the
            // trash): the folder comes back with the server's name and place (BUG-FUZZ-8).
            tx.execute(
                "UPDATE nodes SET l_trashed = NULL, local_seq = ?2, \
                   l_name = CASE WHEN EXISTS (SELECT 1 FROM ops o WHERE o.ino = nodes.ino AND o.kind = 'move') \
                     THEN l_name END, \
                   l_parent_id = CASE WHEN EXISTS (SELECT 1 FROM ops o WHERE o.ino = nodes.ino AND o.kind = 'move') \
                     THEN l_parent_id END \
                 WHERE ino = ?1",
                params![a.ino as i64, seq],
            )?;
            tx.execute(
                "INSERT INTO ops (kind, ino, base_rev, path, md5, size, created_at) \
                 SELECT 'trash', c.ino, coalesce(c.b_rev, c.rev), '', '', 0, ?3 FROM nodes c \
                 WHERE c.vis_parent = ?1 AND c.l_trashed = 1 AND c.id != ?2 \
                   AND NOT EXISTS (SELECT 1 FROM ops o WHERE o.ino = c.ino AND o.kind = 'trash' \
                                   AND o.state = 'pending')",
                params![a.id, keep_id, now()],
            )?;
            crate::store::clean_if_synced(&tx, a.ino)?;
            tx.commit()?;
            let path = self.path_of(&a)?;
            self.log_activity(
                "redownload",
                serde_json::json!({"path": path, "id": a.id, "reason": reason}),
            )?;
            keep_id = a.id.clone();
            pid = a.parent_id.clone();
        }
        Ok(())
    }

    fn plan_node(
        &mut self,
        n: &Node,
        who: &str,
        stats: &mut PlanStats,
        obsolete: &mut Vec<String>,
    ) -> Result<()> {
        let Some(b) = n.base.clone() else {
            return Ok(());
        };
        let ino = n.ino as i64;
        let remote_gone = n.remote.trashed;
        let r_content = !n.is_dir() && n.remote.md5 != b.md5;
        let r_moved = n.remote.parent_id != b.parent_id || n.remote.name != b.name;
        let l_trashed = n.local_trashed == Some(true);
        let has_ops = self.has_pending_ops(n.ino)?;
        let path = self.path_of(n)?;

        if l_trashed {
            if remote_gone {
                // Deleted on both sides: nothing left to do.
                self.conn.execute(
                    "DELETE FROM ops WHERE ino = ?1 AND kind = 'trash' AND state IN ('pending', 'conflict')",
                    params![ino],
                )?;
                self.conn.execute(
                    "UPDATE nodes SET l_trashed = NULL WHERE ino = ?1",
                    params![ino],
                )?;
                self.clean_if_synced(n.ino)?;
                return Ok(());
            }
            if r_content || r_moved {
                // Deleted locally, modified on the server: the remote version comes back, with
                // the server's name and place (a local rename or move went with the deletion,
                // BUG-FUZZ-3).
                self.conn.execute(
                    "DELETE FROM ops WHERE ino = ?1 AND kind IN ('trash', 'move') AND state IN ('pending', 'conflict')",
                    params![ino],
                )?;
                self.conn.execute(
                    "UPDATE nodes SET l_name = NULL, l_parent_id = NULL WHERE ino = ?1",
                    params![ino],
                )?;
                self.untrash_subtree(n)?;
                self.untrash_ancestors(
                    n,
                    "deleted locally but content inside was modified on the server: folder kept",
                )?;
                // An edit made before the deletion is still to send (`local_trash`): rebased below,
                // it would replace the server version. It goes to the trash on its own, and leaves
                // nothing to settle (BUG-FUZZ-13).
                if r_content
                    && let Some(back) = self.node_by_ino(n.ino)?.filter(|b| b.local_content)
                    && let Some((copy, _)) =
                        self.take_server_content(&back, who, stats, obsolete)?
                {
                    self.local_trash(copy, 0.0, true)?;
                }
                self.log_activity(
                    "redownload",
                    serde_json::json!({"path": path, "id": n.id,
                        "reason": "deleted locally but modified on the server: server version kept"}),
                )?;
                stats.redownloads += 1;
            }
            self.rebase(n.ino)?;
            stats.rebased += 1;
            return Ok(());
        }

        if remote_gone
            && self
                .ops_of(n.ino)?
                .iter()
                .any(|o| o.kind == "move" && o.attempts > 0)
            && self.drive_crossing(n)?.is_some()
        {
            // A move across drives tried already, answer lost (H5): the server may have
            // copied the item and destroyed the source. The move checks the destination
            // before sending again; restoring (or recreating) here would make a duplicate.
            return Ok(());
        }
        if remote_gone {
            if n.local_content || n.local_moved || has_ops {
                // Modified locally, trashed (or deleted) on the server: restore, keeping
                // the local change (sent once restored).
                // Kept visible at its last synced place (the server moved it to the
                // trash) until the restore is acknowledged.
                // A base taken in the trash (trashed before the local change, BUG-FUZZ-7) is
                // no place to show it: hidden until the restore brings it back to its folder.
                self.conn.execute(
                    "UPDATE nodes SET l_trashed = 0, \
                     l_parent_id = coalesce(l_parent_id, nullif(b_parent_id, ?2)), \
                     l_name = coalesce(l_name, CASE WHEN b_parent_id = ?2 THEN NULL ELSE b_name END) \
                     WHERE ino = ?1",
                    params![ino, crate::TRASH_DIR_ID],
                )?;
                if self.enqueue_restore(n.ino)? {
                    self.log_activity(
                        "restore",
                        serde_json::json!({"path": path, "id": n.id,
                            "reason": "modified locally but deleted on the server: restored"}),
                    )?;
                    // Shown in the conflicts dialog ("deleted on the server"): keeping the
                    // restored item is the default, "server" sends it back to the trash.
                    if !n.is_dir() && !self.in_open_conflict(n.ino)? {
                        let cid =
                            self.add_conflict("deleted_remote", n.ino, n.ino, &n.name, &n.name)?;
                        self.log_activity(
                            "conflict",
                            serde_json::json!({"conflict_id": cid, "kind": "deleted_remote",
                                "path": path, "name": n.name}),
                        )?;
                    }
                    stats.restores += 1;
                }
            } else {
                self.clean_if_synced(n.ino)?;
            }
            return Ok(());
        }

        if n.local_content
            && r_content
            && let Some((copy_ino, copy_name)) =
                self.take_server_content(n, who, stats, obsolete)?
        {
            let cid = self.add_conflict("content", n.ino, copy_ino, &n.name, &copy_name)?;
            tracing::warn!(path = %path, copy = %copy_name, "content conflict: local version kept as a conflict copy");
            self.log_activity(
                "conflict",
                serde_json::json!({"conflict_id": cid, "path": path, "copy_name": copy_name,
                    "id": n.id, "reason": "modified on both sides: local version saved as a conflict copy"}),
            )?;
        }
        if n.local_moved && r_moved {
            let local_name = n.name.clone();
            self.conn.execute(
                "DELETE FROM ops WHERE ino = ?1 AND kind = 'move' AND state IN ('pending', 'conflict')",
                params![ino],
            )?;
            self.conn.execute(
                "UPDATE nodes SET l_parent_id = NULL, l_name = NULL WHERE ino = ?1",
                params![ino],
            )?;
            let now_path = self
                .node_by_ino(n.ino)?
                .map(|m| self.path_of(&m))
                .transpose()?;
            self.log_activity(
                "rename_conflict",
                serde_json::json!({"path": now_path, "id": n.id, "local_name": local_name,
                    "reason": "renamed on both sides: the server name wins, local name proposed"}),
            )?;
            stats.server_wins += 1;
        }
        self.rebase(n.ino)?;
        stats.rebased += 1;
        Ok(())
    }

    /// New base = current remote state; pending (and 412-parked) ops of `ino` rebased on it.
    fn rebase(&mut self, ino: u64) -> Result<()> {
        self.conn.execute(
            "UPDATE ops SET base_rev = (SELECT rev FROM nodes WHERE ino = ?1), state = 'pending', \
             attempts = 0 WHERE ino = ?1 AND state IN ('pending', 'conflict') AND base_rev IS NOT NULL",
            params![ino as i64],
        )?;
        self.conn.execute(
            "UPDATE nodes SET b_rev = rev, b_parent_id = parent_id, b_name = name, b_md5 = md5 \
             WHERE ino = ?1",
            params![ino as i64],
        )?;
        self.clean_if_synced(ino)
    }

    /// Drops the pending uploads of `ino`; returns their content files.
    fn drop_uploads(&self, ino: u64) -> Result<Vec<String>> {
        let mut st = self.conn.prepare(
            "DELETE FROM ops WHERE ino = ?1 AND kind = 'upload' AND state IN ('pending', 'conflict') \
             RETURNING path",
        )?;
        let v = st
            .query_map(params![ino as i64], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(v)
    }

    /// A deleted subtree comes back (remote change wins over a local `rm -r`).
    fn untrash_subtree(&mut self, n: &Node) -> Result<()> {
        let ids: Vec<String> = {
            let mut st = self.conn.prepare(
                "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT x.id FROM d CROSS JOIN nodes x ON \
                       x.vis_parent = d.id WHERE x.l_trashed = 1) \
                 SELECT id FROM nodes WHERE id IN (SELECT id FROM d) \
                   AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.ino = nodes.ino AND kind = 'trash' \
                                   AND state = 'pending' AND nodes.id != ?1)",
            )?;
            st.query_map(params![n.id], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for id in ids {
            // Back from a local deletion: a local rename or move left without its op (it went
            // with the deletion) is dropped, the item shows the server's name and place
            // (BUG-FUZZ-8).
            self.conn.execute(
                "UPDATE nodes SET l_trashed = NULL, \
                   l_name = CASE WHEN EXISTS (SELECT 1 FROM ops o WHERE o.ino = nodes.ino AND o.kind = 'move') \
                     OR id LIKE 'tmp-%' THEN l_name END, \
                   l_parent_id = CASE WHEN EXISTS (SELECT 1 FROM ops o WHERE o.ino = nodes.ino AND o.kind = 'move') \
                     OR id LIKE 'tmp-%' THEN l_parent_id END \
                 WHERE id = ?1",
                params![id],
            )?;
        }
        Ok(())
    }

    /// Content conflict in a shared drive where we are read-only (P35): the local version is
    /// recovered into « Récupérés/<drive> » (sent as a new file of the personal drive, same
    /// content file), the item shows the server version.
    fn recover_read_only_edit(&mut self, n: &Node) -> Result<()> {
        let Some(up) = self.pending_upload(n.ino)? else {
            return Err(Error::Other(format!(
                "content conflict on {} without local content",
                n.id
            )));
        };
        let drive = crate::drive_of(&n.feed).unwrap_or_default().to_owned();
        let name = self
            .shares()?
            .into_iter()
            .find(|s| s.sharing_id == drive)
            .map(|s| s.name)
            .unwrap_or_else(|| drive.clone());
        let path = self.path_of(n)?;
        let ino =
            crate::recovery::recover_file(self, Some(&name), &n.name, &up.path, &up.md5, up.size)?;
        self.conn
            .execute("DELETE FROM ops WHERE id = ?1", params![up.id])?;
        let tx = self.conn.unchecked_transaction()?;
        let seq = crate::store::bump_seq(&tx)?;
        tx.execute(
            "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL, local_seq = ?2 WHERE ino = ?1",
            params![n.ino as i64, seq],
        )?;
        tx.commit()?;
        self.clear_refused_alerts()?;
        let to = self
            .node_by_ino(ino)?
            .map(|r| self.path_of(&r))
            .transpose()?;
        tracing::warn!(path = %path, to = ?to, "read-only shared drive changed on the server: local version recovered");
        self.log_activity(
            "recovered",
            serde_json::json!({"path": to, "from": path, "name": n.name, "size": up.size,
                "drive": name, "reason": "modified on both sides in a shared drive where you are \
                read-only: the server version stays, yours is kept in « Récupérés »"}),
        )?;
        Ok(())
    }

    /// Content modified on both sides: the item takes the server version. Ours, when it is not
    /// the same, is kept in a conflict copy, returned with its name.
    fn take_server_content(
        &mut self,
        n: &Node,
        who: &str,
        stats: &mut PlanStats,
        obsolete: &mut Vec<String>,
    ) -> Result<Option<(u64, String)>> {
        if n.md5 == n.remote.md5 {
            // Same content on both sides: nothing to transfer.
            let paths = self.drop_uploads(n.ino)?;
            obsolete.extend(paths);
            self.conn.execute(
                "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL WHERE ino = ?1",
                params![n.ino as i64],
            )?;
            stats.same_content += 1;
            return Ok(None);
        }
        let copy = if crate::drive_of(&n.feed).is_some() && self.is_read_only(n)? {
            // A shared drive where we are read-only now (P35): no conflict copy in it
            // (it would be refused); the server version stays, ours goes to
            // « Récupérés/<drive> » in the personal drive (ADR 021).
            self.recover_read_only_edit(n)?;
            None
        } else {
            Some(self.make_conflict_copy(n, who)?)
        };
        stats.content_conflicts += 1;
        Ok(copy)
    }

    /// The local version becomes a new file next to the original, named
    /// "Nom (conflit <who> <date>).ext", and is uploaded at once; the original keeps the
    /// server version. Returns the copy's inode and name.
    fn make_conflict_copy(&mut self, n: &Node, who: &str) -> Result<(u64, String)> {
        let Some(up) = self.pending_upload(n.ino)? else {
            return Err(Error::Other(format!(
                "content conflict on {} without local content",
                n.id
            )));
        };
        let parent = n.parent_id.clone().unwrap_or_default();
        let copy_name = self.free_conflict_name(&parent, &n.name, who)?;
        let id = Store::tmp_id();
        let tx = self.conn.unchecked_transaction()?;
        let seq = crate::store::bump_seq(&tx)?;
        tx.execute(
            "INSERT INTO nodes (id, parent_id, name, kind, size, md5, mime, rev, mtime, local_seq, feed) \
             VALUES (?1, ?2, ?3, 'file', ?4, ?5, ?6, '', ?7, ?8, ?9)",
            params![id, parent, copy_name, n.size as i64, n.md5, n.mime, now(), seq, n.feed],
        )?;
        let copy_ino = tx.last_insert_rowid() as u64;
        tx.execute(
            "UPDATE ops SET ino = ?2, base_rev = NULL, remote_id = NULL, state = 'pending', attempts = 0, \
             last_error = NULL WHERE id = ?1",
            params![up.id, copy_ino as i64],
        )?;
        tx.execute(
            "UPDATE nodes SET l_md5 = NULL, l_size = NULL, l_mtime = NULL, local_seq = ?2 WHERE ino = ?1",
            params![n.ino as i64, seq],
        )?;
        tx.commit()?;
        Ok((copy_ino, copy_name))
    }

    /// A folder deleted locally (`rm -r`) while the server put an item in it that the computer
    /// had not seen yet (created by Drive web, another computer, or moved there): the folder's
    /// single trash op would take that item to the trash with it. Both deletion paths (`rmdir`
    /// on Linux, `trash_local_tree` on Windows) mark every visible child deleted before the
    /// folder, so a child still alive under a locally deleted folder arrived afterwards: the
    /// folders above it come back, its locally deleted siblings keep their deletion
    /// (BUG-FUZZ-10, same rule as BUG-EDGE-4: deleted vs changed on the server, nothing lost).
    fn keep_folders_for_unseen_items(&mut self, stats: &mut PlanStats) -> Result<()> {
        let inos: Vec<i64> = {
            let mut st = self.conn.prepare(
                "SELECT c.ino FROM nodes c JOIN nodes p ON p.id = c.vis_parent \
                 WHERE c.trashed = 0 AND c.l_trashed IS NULL AND c.l_parent_id IS NULL \
                   AND c.id NOT LIKE 'tmp-%' AND p.l_trashed = 1 AND p.trashed = 0",
            )?;
            st.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for ino in inos {
            let Some(n) = self.node_by_ino(ino as u64)? else {
                continue;
            };
            // An earlier item of the loop may have brought this folder back already.
            let parent = match &n.parent_id {
                Some(p) => self.node_by_id(p)?,
                None => None,
            };
            if parent.is_none_or(|p| p.local_trashed != Some(true)) {
                continue;
            }
            tracing::warn!(id = %n.id, name = %n.name, "new on the server in a folder deleted locally: folder kept");
            self.untrash_ancestors(
                &n,
                "deleted locally while the server added an item inside: folder kept",
            )?;
            stats.redownloads += 1;
        }
        Ok(())
    }

    /// Dirty or new items under a directory trashed on the server: the directory is
    /// restored (and kept visible meanwhile), so that the local items have a place to go.
    fn restore_trashed_ancestors(&mut self, stats: &mut PlanStats) -> Result<()> {
        let inos: Vec<i64> = {
            let mut st = self.conn.prepare(
                "SELECT ino FROM nodes WHERE (b_rev IS NOT NULL OR id LIKE 'tmp-%') \
                 AND coalesce(l_trashed, trashed) = 0",
            )?;
            st.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for ino in inos {
            let Some(n) = self.node_by_ino(ino as u64)? else {
                continue;
            };
            for a in self.ancestors(&n)? {
                if a.id == crate::TRASH_DIR_ID {
                    break; // reached the trash: the item above was trashed itself
                }
                if a.is_tmp() || a.local_trashed.is_some() || !a.remote.trashed {
                    continue;
                }
                snapshot_base_now(self, a.ino)?;
                self.conn.execute(
                    "UPDATE nodes SET l_trashed = 0 WHERE ino = ?1",
                    params![a.ino as i64],
                )?;
                if self.enqueue_restore(a.ino)? {
                    let path = self.path_of(&a)?;
                    self.log_activity(
                        "restore",
                        serde_json::json!({"path": path, "id": a.id,
                            "reason": "folder deleted on the server while it had local changes: restored"}),
                    )?;
                    stats.restores += 1;
                }
            }
        }
        Ok(())
    }

    /// Items created or renamed locally whose visible name is also taken by another item
    /// (typically one that arrived from the server): the local one gets a conflict suffix.
    /// Not a creation already sent whose twin (same content) came from the feed: that is our
    /// own creation, its answer lost; the queue adopts it (BUG-FUZZ-9).
    fn fix_name_clashes(&mut self, who: &str, stats: &mut PlanStats) -> Result<()> {
        let rows: Vec<(i64, String, String)> = {
            let sql = format!(
                "SELECT a.ino, {p}, {n} FROM nodes a \
                 WHERE (a.id LIKE 'tmp-%' OR a.l_name IS NOT NULL OR a.l_parent_id IS NOT NULL) \
                   AND coalesce(a.l_trashed, a.trashed) = 0 \
                   AND EXISTS (SELECT 1 FROM nodes b WHERE b.vis_parent = {p} \
                     AND b.vis_name = {n} AND coalesce(b.l_trashed, b.trashed) = 0 \
                     AND b.ino != a.ino AND b.id NOT LIKE 'tmp-%' AND b.l_name IS NULL \
                     AND b.l_parent_id IS NULL \
                     AND NOT (a.id LIKE 'tmp-%' AND EXISTS (SELECT 1 FROM ops o WHERE o.ino = a.ino \
                       AND o.kind = 'upload' AND o.sent_at > 0 AND o.md5 = b.md5 AND o.size = b.size)))",
                p = "a.vis_parent",
                n = "a.vis_name"
            );
            let mut st = self.conn.prepare(&sql)?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        for (ino, parent, name) in rows {
            let new_name = self.free_conflict_name(&parent, &name, who)?;
            self.local_move(ino as u64, &parent, &new_name)?;
            let n = self.node_by_ino(ino as u64)?;
            let path = n.as_ref().map(|n| self.path_of(n)).transpose()?;
            tracing::warn!(name = %name, new_name = %new_name, "name clash with a server item: local item renamed");
            self.log_activity(
                "name_clash",
                serde_json::json!({"path": path, "name": name, "new_name": new_name,
                    "reason": "name already taken on the server: local item renamed"}),
            )?;
            stats.name_clashes += 1;
        }
        Ok(())
    }

    /// A restore (or a creation) was answered 404 / the item is gone for good on the
    /// server: the local item becomes a new local item (temporary id) carrying the local
    /// state, created again by the queue. A file without local content is dropped (nothing
    /// local to keep: only metadata changed). Returns true if the item was kept.
    pub fn recreate_as_new(&mut self, ino: u64) -> Result<bool> {
        let Some(n) = self.node_by_ino(ino)? else {
            return Ok(false);
        };
        let has_upload = self.pending_upload(ino)?.is_some();
        if !n.is_dir() && !has_upload {
            self.conn
                .execute("DELETE FROM ops WHERE ino = ?1", params![ino as i64])?;
            self.conn
                .execute("DELETE FROM nodes WHERE ino = ?1", params![ino as i64])?;
            return Ok(false);
        }
        // Its visible place is the server's trash (trashed before its local change, and gone
        // for good since, BUG-FUZZ-7): kept in « Récupérés », never created in the trash.
        let recovered = if n.parent_id.as_deref() == Some(crate::TRASH_DIR_ID) {
            let dir = crate::recovery::recovered_dir(self, None)?;
            let name = crate::recovery::recovered_name(self, &dir, &n.name, n.is_dir())?;
            Some((dir, name))
        } else {
            None
        };
        let id = Store::tmp_id();
        let tx = self.conn.unchecked_transaction()?;
        let seq = crate::store::bump_seq(&tx)?;
        tx.execute(
            "UPDATE nodes SET id = ?2, parent_id = coalesce(l_parent_id, parent_id), \
               name = coalesce(l_name, name), size = coalesce(l_size, size), md5 = coalesce(l_md5, md5), \
               mtime = coalesce(l_mtime, mtime), trashed = 0, rev = '', local_seq = ?3, \
               l_parent_id = NULL, l_name = NULL, l_size = NULL, l_md5 = NULL, l_mtime = NULL, \
               l_trashed = NULL, b_rev = NULL, b_parent_id = NULL, b_name = NULL, b_md5 = NULL \
             WHERE ino = ?1",
            params![ino as i64, id, seq],
        )?;
        if let Some((dir, name)) = &recovered {
            tx.execute(
                "UPDATE nodes SET parent_id = ?2, name = ?3 WHERE ino = ?1",
                params![ino as i64, dir, name],
            )?;
            tracing::warn!(id = %n.id, name = %n.name, recovered = %name,
                "gone from the server's trash: kept in « Récupérés »");
        }
        // Children follow the new identity (and so does a creation that read the former id).
        crate::store::record_alias(&tx, ino, &n.id, &id)?;
        tx.execute(
            "UPDATE nodes SET parent_id = ?2 WHERE parent_id = ?1",
            params![n.id, id],
        )?;
        tx.execute(
            "UPDATE nodes SET l_parent_id = ?2 WHERE l_parent_id = ?1",
            params![n.id, id],
        )?;
        tx.execute(
            "DELETE FROM ops WHERE ino = ?1 AND kind IN ('move', 'trash', 'restore')",
            params![ino as i64],
        )?;
        tx.execute(
            "UPDATE ops SET base_rev = NULL, remote_id = NULL, state = 'pending', attempts = 0 WHERE ino = ?1",
            params![ino as i64],
        )?;
        if n.is_dir() {
            tx.execute(
                "INSERT INTO ops (kind, ino, path, md5, size, created_at) VALUES ('mkdir', ?1, '', '', 0, ?2)",
                params![ino as i64, now()],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// Applies the user's choice for an open conflict. `pending_dir` receives a copy of the
    /// local version for [`Resolution::Mine`]; its content must be on the device (pending
    /// upload of the copy, or cached).
    pub fn resolve_conflict(
        &mut self,
        id: i64,
        choice: Resolution,
        pending_dir: &Path,
    ) -> Result<()> {
        let c = self
            .conflict(id)?
            .ok_or_else(|| Error::NotFound(format!("conflict {id}")))?;
        if c.state != "open" {
            return Err(Error::Other(format!("conflict {id} already resolved")));
        }
        let copy = self.node_by_ino(c.copy_ino)?;
        match choice {
            // Deleted on the server, modified here (restored with the local version): keep
            // it, or let the server's deletion win (to the trash, with the local version in
            // its history: nothing lost).
            _ if c.kind == "deleted_remote" => {
                if choice == Resolution::Server
                    && let Some(n) = copy
                {
                    self.local_trash(n.ino, 0.0, true)?;
                }
            }
            Resolution::KeepBoth => {}
            Resolution::Server => {
                if let Some(copy) = copy {
                    self.local_trash(copy.ino, 0.0, true)?;
                }
            }
            Resolution::Mine => {
                let copy = copy.ok_or_else(|| Error::Other("conflict copy is gone".into()))?;
                let orig = self
                    .node_by_ino(c.orig_ino)?
                    .ok_or_else(|| Error::Other("original file is gone".into()))?;
                let src = self.local_content_path(&copy)?.ok_or_else(|| {
                    Error::Network("content of the conflict copy not on this device".into())
                })?;
                std::fs::create_dir_all(pending_dir)?;
                let dst = pending_dir.join(format!("resolve-{}-{}", c.id, now_f() as u64));
                std::fs::copy(&src, &dst)?;
                let dst_s = dst.to_string_lossy().into_owned();
                let md5 = copy.md5.clone().unwrap_or_default();
                self.set_local_content(orig.ino, copy.size, &md5)?;
                // Together: sent without its mark, the upload would lose the server version.
                let aside = set_aside_name(&orig.name, &crate::util::today_local());
                let tx = self.conn.unchecked_transaction()?;
                self.enqueue_upload(orig.ino, Some(&orig.rev), &dst_s, &md5, copy.size)?;
                self.mark_set_aside(orig.ino, &aside)?;
                tx.commit()?;
                self.local_trash(copy.ino, 0.0, true)?;
            }
        }
        let label = match choice {
            Resolution::KeepBoth => "keep_both",
            Resolution::Mine => "mine",
            Resolution::Server => "server",
        };
        self.close_conflict(id, label)?;
        self.log_activity(
            "conflict_resolved",
            serde_json::json!({"conflict_id": id, "resolution": label, "name": c.orig_name, "copy_name": c.copy_name}),
        )?;
        Ok(())
    }

    /// File holding the visible content of `node` on this device: its pending upload, or
    /// its cached server content.
    pub fn local_content_path(&self, node: &Node) -> Result<Option<String>> {
        if let Some(op) = self.pending_upload(node.ino)?
            && Some(&op.md5) == node.md5.as_ref()
        {
            return Ok(Some(op.path));
        }
        if node.local_content {
            return Ok(None);
        }
        Ok(self
            .cache_valid_for(node)?
            .map(|e| e.path)
            .filter(|p| Path::new(p).exists()))
    }

    /// Ids of temporary items (for diagnostics).
    pub fn tmp_count(&self) -> Result<u64> {
        Ok(self.conn.query_row(
            &format!("SELECT count(*) FROM nodes WHERE id LIKE '{TMP_ID_PREFIX}%'"),
            [],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }
}

fn snapshot_base_now(store: &mut Store, ino: u64) -> Result<()> {
    let tx = store.conn.unchecked_transaction()?;
    snapshot_base(&tx, ino)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::{doc, file, file_md5, initial, page};

    fn edit(s: &mut Store, id: &str, md5: &str, path: &str) -> u64 {
        let n = s.node_by_id(id).unwrap().unwrap();
        s.set_local_content(n.ino, 4, md5).unwrap();
        s.enqueue_upload(n.ino, Some(&n.rev), path, md5, 4).unwrap();
        n.ino
    }

    #[test]
    fn names() {
        assert_eq!(
            conflict_name("Rapport.docx", "Claire", "2026-12-14"),
            "Rapport (conflit Claire 2026-12-14).docx"
        );
        assert_eq!(conflict_name("README", "C", "d"), "README (conflit C d)");
        assert_eq!(conflict_name(".bashrc", "C", "d"), ".bashrc (conflit C d)");
        assert_eq!(
            conflict_name("a.tar.gz", "C", "d"),
            "a.tar (conflit C d).gz"
        );
        assert_eq!(
            set_aside_name("Rapport.docx", "2026-12-14"),
            "Rapport (version écartée 2026-12-14).docx"
        );
        assert_eq!(
            set_aside_name(".bashrc", "d"),
            ".bashrc (version écartée d)"
        );
        // Cut between two characters, with room for the " (2)" of the server (255 bytes).
        let long = set_aside_name(&format!("{}.docx", "é".repeat(125)), "2026-12-14");
        assert!(long.ends_with("é (version écartée 2026-12-14).docx"));
        assert!((248..=250).contains(&long.len()), "{} bytes", long.len());
    }

    fn change(rev: &str, seq: &str, md5: &str) -> crate::model::ChangesPage {
        page(&format!(
            r#"{{"last_seq":"{seq}","results":[{}]}}"#,
            file_md5("f1", rev, "d1", "a.txt", seq, md5)
        ))
    }

    #[test]
    fn edit_lock_holds_server_changes_until_released() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.set_edit_locked(["f1".to_owned()].into());
        let (st, _) = s
            .apply_page("personal", &change("2-f", "6-a", "v2"))
            .unwrap();
        assert_eq!(st.held, 1);
        let n = s.node_by_id("f1").unwrap().unwrap();
        assert_eq!(
            (n.rev.as_str(), n.md5.as_deref()),
            ("1-f", Some("x")),
            "not replaced"
        );
        assert_eq!(s.held_rev("f1").unwrap().as_deref(), Some("2-f"));
        assert_eq!(
            s.last_seq("personal").unwrap().as_deref(),
            Some("6-a"),
            "feed moves on"
        );
        // A newer version while still locked: the latest is held.
        s.apply_page("personal", &change("3-f", "7-a", "v3"))
            .unwrap();
        assert_eq!(s.held_rev("f1").unwrap().as_deref(), Some("3-f"));
        // Still locked: nothing released.
        s.release_held().unwrap();
        assert_eq!(s.node_by_id("f1").unwrap().unwrap().rev, "1-f");
        // Lock released: the held version is applied.
        s.set_edit_locked(Default::default());
        let (st, _) = s.release_held().unwrap();
        assert_eq!(st.upserts, 1);
        let n = s.node_by_id("f1").unwrap().unwrap();
        assert_eq!((n.rev.as_str(), n.md5.as_deref()), ("3-f", Some("v3")));
        assert_eq!(s.held_rev("f1").unwrap(), None);
    }

    #[test]
    fn edit_lock_then_local_save_gives_a_conflict_copy() {
        // Office editor "always local" (officeCollaborative=false): a server change while the
        // file is open is held; the editor saves into the mount; the held change is then
        // applied and the planner keeps OUR version in the conflict copy, the original takes
        // the server version: nothing overwritten.
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.set_edit_locked(["f1".to_owned()].into());
        s.apply_page("personal", &change("2-f", "6-a", "theirs"))
            .unwrap();
        let ino = edit(&mut s, "f1", "mine", "/p/1");
        assert_eq!(
            s.node_by_ino(ino).unwrap().unwrap().base.unwrap().rev,
            "1-f",
            "the local edit is based on the version the editor opened"
        );
        let (st, _) = s.release_held().unwrap();
        assert_eq!(st.upserts, 1, "file has a local edit: held change applied");
        let (plan, _) = s.plan("Claire").unwrap();
        assert_eq!(plan.content_conflicts, 1);
        let orig = s.node_by_ino(ino).unwrap().unwrap();
        assert_eq!(
            (orig.md5.as_deref(), orig.local_content),
            (Some("theirs"), false)
        );
        let date = crate::util::today_local();
        let copy = s
            .resolve(&format!("/Docs/a (conflit Claire {date}).txt"))
            .unwrap()
            .expect("conflict copy");
        assert_eq!(copy.md5.as_deref(), Some("mine"));
    }

    #[test]
    fn edit_lock_applies_changes_to_files_with_a_local_edit() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        edit(&mut s, "f1", "mine", "/p/1");
        s.set_edit_locked(["f1".to_owned()].into());
        let (st, _) = s
            .apply_page("personal", &change("2-f", "6-a", "theirs"))
            .unwrap();
        assert_eq!((st.held, st.upserts), (0, 1));
        // Our own upload echoed by the feed (same rev) is not held either.
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.set_edit_locked(["f1".to_owned()].into());
        let (st, _) = s
            .apply_page("personal", &change("1-f", "6-a", "x"))
            .unwrap();
        assert_eq!(st.held, 0);
    }

    #[test]
    fn keep_fresh_marks() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let now = crate::util::now_s();
        s.set_keep_fresh("f1", Some(now + 60.0)).unwrap();
        assert!(s.keep_fresh_until("f1").unwrap().is_some());
        let todo = s.fresh_to_fetch(10).unwrap();
        assert_eq!(todo.len(), 1, "not in the cache: to download");
        s.cache_put(&crate::store::CacheEntry {
            id: "f1".into(),
            rev: "1-f".into(),
            md5: "x".into(),
            size: 3,
            path: "/c/f1".into(),
        })
        .unwrap();
        assert!(s.fresh_to_fetch(10).unwrap().is_empty(), "up to date");
        assert!(
            s.cache_eviction_candidates(10).unwrap().is_empty(),
            "kept fresh: not evicted"
        );
        // A new server version (e.g. saved by the Document Server): to download again.
        s.apply_page("personal", &change("2-f", "6-a", "v2"))
            .unwrap();
        assert_eq!(s.fresh_to_fetch(10).unwrap().len(), 1);
        // Expired mark: normal cache rules.
        s.set_keep_fresh("f1", Some(now - 1.0)).unwrap();
        assert!(s.fresh_to_fetch(10).unwrap().is_empty());
        assert_eq!(s.cache_eviction_candidates(10).unwrap().len(), 1);
        assert_eq!(s.clear_keep_fresh(false).unwrap(), 1);
    }

    #[test]
    fn content_conflict_makes_a_copy() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let ino = edit(&mut s, "f1", "mine", "/p/1");
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "6-a", "theirs")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("Claire").unwrap();
        assert_eq!(st.content_conflicts, 1);
        let orig = s.node_by_ino(ino).unwrap().unwrap();
        assert_eq!(
            (orig.md5.as_deref(), orig.local_content),
            (Some("theirs"), false)
        );
        assert!(orig.base.is_none(), "original is clean again: {orig:?}");
        let date = crate::util::today_local();
        let copy = s
            .resolve(&format!("/Docs/a (conflit Claire {date}).txt"))
            .unwrap()
            .expect("conflict copy");
        assert!(copy.is_tmp() && copy.md5.as_deref() == Some("mine"));
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(
            (ops[0].ino, ops[0].base_rev.as_deref(), ops[0].path.as_str()),
            (copy.ino, None, "/p/1")
        );
        let c = s.conflicts(true).unwrap();
        assert_eq!((c[0].orig_ino, c[0].copy_ino), (ino, copy.ino));
        assert_eq!(s.activity_recent(1).unwrap()[0].kind, "conflict");
        // Resolution "server": the copy goes to the trash after its upload (never lost).
        s.resolve_conflict(c[0].id, Resolution::Server, Path::new("/tmp"))
            .unwrap();
        assert!(
            s.resolve(&format!("/Docs/a (conflit Claire {date}).txt"))
                .unwrap()
                .is_none()
        );
        let kinds: Vec<_> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, vec!["upload", "trash"]);
        assert!(s.conflicts(true).unwrap().is_empty());
    }

    /// Resolution "mine": the server version the upload replaces is to be set aside first. A
    /// newer save does not change that; it ends with a new conflict, or once the file is gone.
    #[test]
    fn mine_marks_the_server_version_to_set_aside() {
        let dir = std::env::temp_dir().join(format!("twake-mine-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let saved = dir.join("1");
        std::fs::write(&saved, b"mine").unwrap();
        let resolved = || {
            let mut s = Store::open_in_memory().unwrap();
            initial(&mut s);
            let ino = edit(&mut s, "f1", "mine", saved.to_str().unwrap());
            s.apply_page("personal", &change("2-f", "6-a", "theirs"))
                .unwrap();
            s.plan("Claire").unwrap();
            let c = s.conflicts(true).unwrap();
            s.resolve_conflict(c[0].id, Resolution::Mine, &dir).unwrap();
            (s, ino)
        };
        let marked = |s: &Store| -> Vec<(u64, String)> {
            let ops = s.ops(true).unwrap().into_iter();
            ops.filter_map(|o| Some((o.ino, o.remote_id?))).collect()
        };

        let (mut s, ino) = resolved();
        let name = set_aside_name("a.txt", &crate::util::today_local());
        assert_eq!(marked(&s), [(ino, name.clone())]);
        edit(&mut s, "f1", "mine 2", "/p/2");
        assert_eq!(marked(&s), [(ino, name)], "saved again");
        // Changed again on the server: ours goes to a new conflict copy, it replaces nothing.
        s.apply_page("personal", &change("3-f", "7-a", "theirs 2"))
            .unwrap();
        assert_eq!(s.plan("Claire").unwrap().0.content_conflicts, 1);
        assert_eq!(marked(&s), []);

        // Gone for good on the server: ours is created again, it replaces nothing.
        let (mut s, ino) = resolved();
        assert!(s.recreate_as_new(ino).unwrap());
        assert_eq!(marked(&s), []);
        std::fs::remove_dir_all(dir).ok();
    }

    /// P35 (EDGE-SD-08): modified on both sides in a shared drive where we are read-only
    /// now: no conflict copy in the drive (it would be refused), the server version stays,
    /// ours goes to « Récupérés/<drive> » of the personal drive.
    #[test]
    fn read_only_drive_conflict_goes_to_recovered() {
        use crate::store::Share;
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.upsert_share(&Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "Lecture".into(),
            read_only: true,
            owner: None,
            instance: Some("https://a.example".into()),
        })
        .unwrap();
        s.ensure_drive_root("S1", "droot", "Lecture").unwrap();
        s.apply_page(
            "drive:S1",
            &page(&format!(
                r#"{{"last_seq":"1-d","results":[{}]}}"#,
                file_md5("df", "1-f", "droot", "note.txt", "1-d", "base")
            )),
        )
        .unwrap();
        let ino = edit(&mut s, "df", "mine", "/p/1");
        s.apply_page(
            "drive:S1",
            &page(&format!(
                r#"{{"last_seq":"2-d","results":[{}]}}"#,
                file_md5("df", "2-f", "droot", "note.txt", "2-d", "theirs")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("Bob").unwrap();
        assert_eq!(st.content_conflicts, 1);
        let orig = s.node_by_ino(ino).unwrap().unwrap();
        assert_eq!(
            (orig.md5.as_deref(), orig.local_content),
            (Some("theirs"), false)
        );
        assert!(s.conflicts(true).unwrap().is_empty(), "no conflict copy");
        assert_eq!(
            s.children("droot").unwrap().len(),
            1,
            "nothing new in the drive"
        );
        let r = s
            .resolve("/Récupérés/Lecture")
            .unwrap()
            .expect("Récupérés/Lecture");
        let kids = s.children(&r.id).unwrap();
        assert!(
            kids[0].name.starts_with("note (récupéré "),
            "{}",
            kids[0].name
        );
        let ops = s.ops(true).unwrap();
        let up = ops.iter().find(|o| o.kind == "upload").unwrap();
        assert_eq!((up.ino, up.path.as_str()), (kids[0].ino, "/p/1"));
        assert_eq!(kids[0].feed, "personal");
        assert_eq!(s.activity_recent(1).unwrap()[0].kind, "recovered");
    }

    #[test]
    fn same_content_on_both_sides() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let ino = edit(&mut s, "f1", "same", "/p/1");
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "6-a", "same")
            )),
        )
        .unwrap();
        let (st, obsolete) = s.plan("C").unwrap();
        assert_eq!((st.same_content, st.content_conflicts), (1, 0));
        assert_eq!(obsolete, vec!["/p/1".to_string()]);
        assert!(s.ops(true).unwrap().is_empty());
        assert!(s.node_by_ino(ino).unwrap().unwrap().base.is_none());
    }

    #[test]
    fn local_rename_and_remote_content_change_merge() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "d1", "local.txt").unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "6-a", "new")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!((st.rebased, st.server_wins), (1, 0));
        let n = s.resolve("/Docs/local.txt").unwrap().unwrap();
        assert_eq!(n.md5.as_deref(), Some("new"));
        let ops = s.ops(true).unwrap();
        assert_eq!(
            (ops[0].kind.as_str(), ops[0].base_rev.as_deref()),
            ("move", Some("2-f"))
        );
    }

    #[test]
    fn rename_rename_server_wins() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "d1", "local.txt").unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file("f1", "2-f", "d1", "server.txt", "6-a")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.server_wins, 1);
        assert!(s.resolve("/Docs/server.txt").unwrap().is_some());
        assert!(s.ops(true).unwrap().is_empty());
        let a = &s.activity_recent(1).unwrap()[0];
        assert_eq!(
            (a.kind.as_str(), a.data["local_name"].as_str()),
            ("rename_conflict", Some("local.txt"))
        );
    }

    #[test]
    fn modify_vs_remote_trash_restores() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let ino = edit(&mut s, "f1", "mine", "/p/1");
        s.apply_page(
            "personal",
            &page(&format!(r#"{{"last_seq":"6-a","results":[{}]}}"#,
                r#"{"id":"f1","seq":"6-a","doc":{"_id":"f1","_rev":"2-f","type":"file","name":"a.txt","dir_id":"io.cozy.files.trash-dir","size":"3","md5sum":"x","trashed":true}}"#)),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.restores, 1);
        let n = s
            .resolve("/Docs/a.txt")
            .unwrap()
            .expect("kept visible at its place while the restore is pending");
        assert_eq!(n.ino, ino);
        let kinds: Vec<_> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, vec!["upload", "restore"]);
        // Gone for good (404 on restore): recreated as a new file with the local content.
        assert!(s.recreate_as_new(ino).unwrap());
        let n = s.node_by_ino(ino).unwrap().unwrap();
        assert!(
            n.is_tmp() && n.md5.as_deref() == Some("mine") && n.parent_id.as_deref() == Some("d1")
        );
        let ops = s.ops(true).unwrap();
        assert_eq!((ops.len(), ops[0].base_rev.as_deref()), (1, None));
    }

    /// BUG-FUZZ-7: the server trashed the file just before the local write (the pull run by
    /// the open brought the trash in), so its base is the trashed revision: restored like any
    /// file modified locally and trashed on the server, never shown or recreated in the trash.
    #[test]
    fn local_edit_of_a_file_trashed_just_before_restores_it() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.apply_page(
            "personal",
            &page(&format!(r#"{{"last_seq":"6-a","results":[{}]}}"#,
                r#"{"id":"f1","seq":"6-a","doc":{"_id":"f1","_rev":"2-f","type":"file","name":"a.txt","dir_id":"io.cozy.files.trash-dir","size":"3","md5sum":"x","trashed":true}}"#)),
        )
        .unwrap();
        let ino = edit(&mut s, "f1", "mine", "/p/1");
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.restores, 1);
        let kinds: Vec<_> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, vec!["upload", "restore"]);
        let n = s.node_by_ino(ino).unwrap().unwrap();
        assert!(!n.local_moved, "no local move into the trash: {n:?}");
        // Planned once: the next cycles do not queue it again.
        assert_eq!(s.plan("C").unwrap().0.restores, 0);
        // Gone for good meanwhile (trash emptied): recreated in « Récupérés », not in the trash.
        assert!(s.recreate_as_new(ino).unwrap());
        let n = s.node_by_ino(ino).unwrap().unwrap();
        let dir = s
            .node_by_id(n.parent_id.as_deref().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(dir.name, crate::recovery::RECOVERED_DIR_NAME);
        assert!(
            n.is_tmp() && n.name.starts_with("a (récupéré ") && n.md5.as_deref() == Some("mine")
        );
    }

    #[test]
    fn local_delete_vs_remote_modify_redownloads() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_trash(f.ino, 0.0, false).unwrap();
        assert!(s.resolve("/Docs/a.txt").unwrap().is_none());
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "6-a", "new")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.redownloads, 1);
        let n = s.resolve("/Docs/a.txt").unwrap().expect("back");
        assert!(n.base.is_none() && n.md5.as_deref() == Some("new"));
        assert!(s.ops(true).unwrap().is_empty());
    }

    /// BUG-FUZZ-13 (fuzz, seed 20270102): a file edited, then deleted, while it is modified on
    /// the server. The edit, still to send, was sent over the server version that had just come
    /// back. It goes to the trash on its own, and leaves the user nothing to settle.
    #[test]
    fn edited_then_deleted_locally_vs_remote_modify_keeps_the_server_version() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let ino = edit(&mut s, "f1", "mine", "/p/1");
        s.local_trash(ino, 0.0, false).unwrap();
        s.apply_page("personal", &change("2-f", "6-a", "theirs"))
            .unwrap();
        let (st, _) = s.plan("Claire").unwrap();
        assert_eq!(st.redownloads, 1);
        let n = s.resolve("/Docs/a.txt").unwrap().expect("back");
        assert!(
            n.ino == ino && n.base.is_none() && n.md5.as_deref() == Some("theirs"),
            "the server version, clean: {n:?}"
        );
        let ops = s.ops(true).unwrap();
        let kinds: Vec<_> = ops.iter().map(|o| o.kind.as_str()).collect();
        assert_eq!(kinds, ["upload", "trash"], "our edit, then its deletion");
        assert_eq!(ops[0].path, "/p/1");
        assert!(ops.iter().all(|o| o.ino != ino), "another file: {ops:?}");
        let docs = s.children("d1").unwrap();
        assert_eq!(docs.len(), 1, "nothing else to see: {docs:?}");
        assert!(s.conflicts(true).unwrap().is_empty());
    }

    /// The same, both edits being the same: nothing to keep besides the server version.
    #[test]
    fn edited_then_deleted_locally_vs_the_same_edit_on_the_server() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let ino = edit(&mut s, "f1", "same", "/p/1");
        s.local_trash(ino, 0.0, false).unwrap();
        s.apply_page("personal", &change("2-f", "6-a", "same"))
            .unwrap();
        let (_, obsolete) = s.plan("Claire").unwrap();
        assert_eq!(obsolete, ["/p/1"]);
        assert!(s.ops(true).unwrap().is_empty());
        let n = s.resolve("/Docs/a.txt").unwrap().expect("back");
        assert!(n.base.is_none() && !n.local_content, "clean: {n:?}");
    }

    /// BUG-FUZZ-8 (fuzz, seed 99476): a folder renamed, then deleted with its content (`rm -r`)
    /// while a file inside is modified on the server: the folder is kept for the file, under
    /// the server's name; the local rename went with the deletion (as for a file, BUG-FUZZ-3).
    /// It used to keep the local name with nothing queued to send it: the computer showed a
    /// name the server never got, and said it was up to date.
    #[test]
    fn renamed_then_deleted_folder_kept_for_a_server_change_takes_the_server_name() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let d = s.node_by_id("d1").unwrap().unwrap();
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(d.ino, crate::ROOT_DIR_ID, "Renamed").unwrap();
        s.local_trash(f.ino, 0.0, false).unwrap();
        s.local_trash(d.ino, 0.0, false).unwrap();
        assert!(s.resolve("/Renamed").unwrap().is_none());
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "6-a", "new")
            )),
        )
        .unwrap();
        s.plan("C").unwrap();
        let d = s.node_by_ino(d.ino).unwrap().unwrap();
        assert!(
            !d.local_moved && d.local_trashed.is_none(),
            "no local override left without its op: {d:?}"
        );
        assert!(
            s.resolve("/Docs/a.txt")
                .unwrap()
                .is_some_and(|n| n.md5.as_deref() == Some("new"))
        );
        assert!(
            s.ops(true).unwrap().is_empty(),
            "{:?}",
            s.ops(true).unwrap()
        );
    }

    /// BUG-FUZZ-5 (fuzz, seed 31): an item that cannot be reconciled (here: local content
    /// recorded, but no upload to take it from) no longer stops the planning of the others; the
    /// whole cycle used to fail, for good.
    #[test]
    fn an_item_that_cannot_be_reconciled_does_not_block_the_others() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f2", "1-g", "d1", "b.txt", "6-a", "x")
            )),
        )
        .unwrap();
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        let f2 = s.node_by_id("f2").unwrap().unwrap();
        s.set_local_content(f1.ino, 3, "local").unwrap(); // no upload queued: inconsistent
        s.local_trash(f2.ino, 0.0, false).unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"8-a","results":[{},{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "7-a", "new1"),
                file_md5("f2", "2-g", "d1", "b.txt", "8-a", "new2")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!((st.skipped, st.redownloads), (1, 1), "{st:?}");
        let b = s.resolve("/Docs/b.txt").unwrap().expect("b.txt back");
        assert_eq!(b.md5.as_deref(), Some("new2"));
    }

    /// BUG-FUZZ-3 (fuzz, EDGE-DL-07): renamed, then deleted locally, while modified on the
    /// server. The server version comes back under the server's name: the local rename went
    /// with the deletion. It used to come back under the local name with no op to send it, the
    /// database differing from the server for good.
    #[test]
    fn renamed_then_deleted_locally_vs_remote_modify_comes_back_under_the_server_name() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "d1", "b.txt").unwrap();
        s.local_trash(f.ino, 0.0, false).unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "6-a", "new")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.redownloads, 1);
        assert!(
            s.resolve("/Docs/b.txt").unwrap().is_none(),
            "not under the local name"
        );
        let n = s
            .resolve("/Docs/a.txt")
            .unwrap()
            .expect("back under the server name");
        assert!(
            n.base.is_none() && n.md5.as_deref() == Some("new"),
            "clean: {n:?}"
        );
        assert!(
            s.ops(true).unwrap().is_empty(),
            "{:?}",
            s.ops(true).unwrap()
        );
    }

    #[test]
    fn name_clash_gets_a_suffix() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let n = s.create_local_file("d1", "b.txt").unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file("f2", "1-g", "d1", "b.txt", "6-a")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("Bob").unwrap();
        assert_eq!(st.name_clashes, 1);
        assert_eq!(s.resolve("/Docs/b.txt").unwrap().unwrap().id, "f2");
        let local = s.node_by_ino(n.ino).unwrap().unwrap();
        assert!(local.name.starts_with("b (conflit Bob "), "{}", local.name);
    }

    #[test]
    fn local_item_in_a_remotely_trashed_dir_restores_it() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.create_local_file("d1", "new.txt").unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                crate::store::tests::dir(
                    "d1",
                    "2-d",
                    "io.cozy.files.trash-dir",
                    "Docs",
                    "/.cozy_trash/Docs",
                    "6-a"
                )
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.restores, 1);
        let ops = s.ops(true).unwrap();
        assert_eq!(ops[0].kind, "restore");
        // Planning again does not queue a second restore.
        assert_eq!(s.plan("C").unwrap().0.restores, 0);
        // Restored on the server: clean again.
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        s.op_done(ops[0].id).unwrap();
        s.adopt_remote(d1.ino, &doc(r#"{"_id":"d1","_rev":"3-d","type":"directory","name":"Docs","dir_id":"io.cozy.files.root-dir"}"#))
            .unwrap();
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        assert!(d1.base.is_none() && d1.local_trashed.is_none() && !d1.trashed);
        assert!(s.resolve("/Docs/new.txt").unwrap().is_some());
    }

    /// BUG-EDGE-3 (EDGE-MV-09): A moved into B here, B moved into A on the server: the local
    /// tree would hold a cycle (both folders unreachable). The server's tree wins, the local
    /// move is undone and logged; both folders stay reachable.
    #[test]
    fn crossed_moves_keep_the_server_tree() {
        use crate::store::tests::dir;
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                dir("d2", "1-b", crate::ROOT_DIR_ID, "B", "/B", "6-a")
            )),
        )
        .unwrap();
        let a = s.node_by_id("d1").unwrap().unwrap();
        s.local_move(a.ino, "d2", "Docs").unwrap();
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"7-a","results":[{}]}}"#,
                dir("d2", "2-b", "d1", "B", "/Docs/B", "7-a")
            )),
        )
        .unwrap();
        assert!(s.resolve("/Docs").unwrap().is_none(), "cycle: unreachable");
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.server_wins, 1);
        assert_eq!(s.resolve("/Docs/B").unwrap().unwrap().id, "d2");
        assert_eq!(s.resolve("/Docs/a.txt").unwrap().unwrap().id, "f1");
        let a = s.node_by_id("d1").unwrap().unwrap();
        assert!(!a.local_moved && a.base.is_none(), "{a:?}");
        assert!(s.ops(false).unwrap().is_empty());
        assert_eq!(s.activity_recent(1).unwrap()[0].kind, "move_cancelled");
    }

    /// BUG-EDGE-4 (EDGE-DL-01): `rm -r Docs` here while Docs/a.txt is modified on the server:
    /// the server version comes back in place with its folder (not trashed with it); the
    /// other deleted file keeps its deletion, with its own trash op.
    #[test]
    fn rm_r_of_a_folder_keeps_the_remotely_modified_file() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","results":[{}]}}"#,
                file("f2", "1-g", "d1", "b.txt", "6-a")
            )),
        )
        .unwrap();
        for id in ["f1", "f2", "d1"] {
            let n = s.node_by_id(id).unwrap().unwrap();
            s.local_trash(n.ino, 30.0, false).unwrap();
        }
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 1, "collapsed into the folder's trash: {ops:?}");
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"7-a","results":[{}]}}"#,
                file_md5("f1", "2-f", "d1", "a.txt", "7-a", "v2")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.redownloads, 1);
        let x = s
            .resolve("/Docs/a.txt")
            .unwrap()
            .expect("server version back");
        assert_eq!(x.md5.as_deref(), Some("v2"));
        assert!(s.resolve("/Docs/b.txt").unwrap().is_none(), "still deleted");
        let ops = s.ops(true).unwrap();
        let f2 = s.node_by_id("f2").unwrap().unwrap();
        assert_eq!(ops.len(), 1, "{ops:?}");
        assert_eq!((ops[0].kind.as_str(), ops[0].ino), ("trash", f2.ino));
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        assert!(d1.local_trashed.is_none() && d1.base.is_none(), "{d1:?}");
    }

    #[test]
    fn rm_r_of_a_folder_keeps_a_file_the_server_added_meanwhile() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        for id in ["f1", "d1"] {
            let n = s.node_by_id(id).unwrap().unwrap();
            s.local_trash(n.ino, 30.0, false).unwrap();
        }
        // Created on the server in the folder, not seen by the computer before its deletion.
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"7-a","results":[{}]}}"#,
                file_md5("f3", "1-n", "d1", "nouveau.txt", "7-a", "n")
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.redownloads, 1);
        assert!(
            s.resolve("/Docs/nouveau.txt").unwrap().is_some(),
            "the new file shows up, its folder is kept"
        );
        assert!(s.resolve("/Docs/a.txt").unwrap().is_none(), "still deleted");
        let f1 = s.node_by_id("f1").unwrap().unwrap();
        let ops = s.ops(true).unwrap();
        assert_eq!(ops.len(), 1, "{ops:?}");
        assert_eq!((ops[0].kind.as_str(), ops[0].ino), ("trash", f1.ino));
        // Nothing more to do at the next cycle.
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.redownloads, 0);
    }
}
