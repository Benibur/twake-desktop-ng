//! Executor of the offline queue (`ops` table): sends local changes to the server.
//!
//! Kinds: `restore` (POST /files/trash/:id), `upload` (POST new / PUT new version), `mkdir`
//! (POST Type=directory), `move` (PATCH name + dir_id), `trash` (DELETE /files/:id = Twake
//! trash). Updates carry `If-Match: <base rev>`; uploads carry `Content-MD5`.
//!
//! Each op is **prepared** (read the store), **executed** (HTTP only) and **applied** (write
//! the store). File ops (uploads, file moves and trashes) run in parallel batches of
//! [`Ctx::parallel`] (4 by default), never two ops of the same item in one batch; directory
//! ops and restores are barriers, run alone in queue order (a folder created locally is
//! created before its content, a folder is trashed after its content moved out). A 409 in a
//! batch (two renames racing for a name) is retried alone afterwards.
//!
//! Errors: network → the op stays pending, the run stops (replayed later); 412 → the server
//! changed meanwhile: replanned after the next pull (the planner decides), parked as
//! `conflict` after 3 attempts; 409 on a creation/rename → the local name gets a conflict
//! suffix; 403 → read-only (shared folder or drive): parked `failed`, logged in the activity;
//! 413 → quota: stays pending, logged. Held ops (`not_before`, rm -r collapsing) are skipped.

use crate::api::Client;
use crate::api::UploadSource;
use crate::cache::ContentCache;
use crate::drives::Zone;
use crate::model::FileDoc;
use crate::model::JsonApiFile;
use crate::store::{Op, Store, TMP_ID_PREFIX, now_f};
#[cfg(test)]
use crate::util::md5_base64;
use crate::{Error, Result, drive_of};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct RunStats {
    pub done: u64,
    pub conflicts: u64,
    pub failed: u64,
    pub deferred: u64,
    /// Ops answered 412/409 and left for the planner / a retry: run again after a pull.
    pub replan: u64,
    pub held: u64,
}

/// Execution context.
pub struct Ctx<'a> {
    /// Uploaded pending files move into this cache.
    pub cache: Option<&'a ContentCache>,
    /// Concurrent requests per batch of file ops.
    pub parallel: usize,
    /// Inodes being sent right now (xattr state "syncing").
    pub inflight: Option<Arc<Mutex<HashSet<u64>>>>,
    /// Public name used in conflict suffixes.
    pub who: String,
}

impl Default for Ctx<'_> {
    fn default() -> Self {
        Self {
            cache: None,
            parallel: 4,
            inflight: None,
            who: "local".into(),
        }
    }
}

/// What happened to one op.
enum Outcome {
    Done,
    Deferred,
    Conflict,
    Failed,
    Replan,
    /// 409 inside a parallel batch: retried alone.
    RetryAlone,
}

/// A prepared request (no store access needed to execute it).
#[derive(Debug, Clone)]
enum Req {
    UploadNew {
        drive: Option<String>,
        parent: String,
        name: String,
        src: UploadSource,
        md5: String,
    },
    UploadUpdate {
        drive: Option<String>,
        id: String,
        base: String,
        src: UploadSource,
        md5: String,
    },
    /// Move across a shared drive boundary (`POST /sharings/drives/move`).
    DriveMove {
        source: Option<(String, String)>,
        id: String,
        is_dir: bool,
        dest: Option<(String, String)>,
        dest_dir: String,
        dest_zone: Option<Zone>,
    },
    Mkdir {
        drive: Option<String>,
        parent: String,
        name: String,
    },
    Move {
        drive: Option<String>,
        id: String,
        base: String,
        name: String,
        parent: String,
    },
    Trash {
        drive: Option<String>,
        id: String,
        base: String,
    },
    Restore {
        drive: Option<String>,
        id: String,
    },
}

impl Req {
    fn execute(&self, c: &Client) -> Result<FileDoc> {
        // Uploads are streamed from the pending folder and counted in the status "transfer"
        // (and per item: `progress_bytes` in ops.list) as the body is sent.
        let r: Result<JsonApiFile> = match self {
            Req::UploadNew {
                drive,
                parent,
                name,
                src,
                ..
            } => c.upload_new(drive.as_deref(), parent, name, src),
            Req::UploadUpdate {
                drive,
                id,
                base,
                src,
                ..
            } => c.upload_update(drive.as_deref(), id, base, src),
            Req::DriveMove {
                source,
                id,
                is_dir,
                dest,
                dest_dir,
                dest_zone,
            } => {
                let r = c.drive_move(
                    source.as_ref().map(|(i, d)| (i.as_str(), d.as_str())),
                    id,
                    *is_dir,
                    dest.as_ref().map(|(i, d)| (i.as_str(), d.as_str())),
                    dest_dir,
                )?;
                let doc = r.into_doc()?;
                if !doc.rev.is_empty() {
                    return Ok(doc);
                }
                // Cross-stack answers are minimal (no revision): read the item back.
                let drive = dest_zone
                    .as_ref()
                    .filter(|z| z.member)
                    .map(|z| z.sharing_id.clone());
                c.file_meta(drive.as_deref(), &doc.id)
            }
            Req::Mkdir {
                drive,
                parent,
                name,
            } => c.mkdir(drive.as_deref(), parent, name),
            Req::Move {
                drive,
                id,
                base,
                name,
                parent,
            } => c.rename_move(drive.as_deref(), id, base, name, parent),
            Req::Trash { drive, id, base } => c.trash(drive.as_deref(), id, base),
            Req::Restore { drive, id } => c.restore(drive.as_deref(), id),
        };
        r?.into_doc()
    }
}

/// md5 (base64) and size of a file, streamed.
fn file_md5(path: &str) -> std::io::Result<(String, u64)> {
    let mut f = std::fs::File::open(path)?;
    let mut w = crate::util::Md5Writer::new(std::io::sink());
    std::io::copy(&mut f, &mut w)?;
    let size = w.written;
    Ok((w.finish().1, size))
}

#[allow(clippy::large_enum_variant)] // short-lived, one per op
enum Prep {
    /// Nothing to send (already handled in the store).
    Skip(Outcome),
    Send(Req),
}

/// Runs every pending op once. Returns `Err(Network)` as soon as the server is unreachable
/// (remaining ops stay pending).
pub fn run_pending(client: &Client, store: &mut Store, ctx: &Ctx<'_>) -> Result<RunStats> {
    let mut stats = RunStats::default();
    let now = now_f();
    let mut ops: Vec<Op> = Vec::new();
    for op in store.ops(true)? {
        if op.not_before > now {
            stats.held += 1;
        } else {
            ops.push(op);
        }
    }
    // Restores first: the items they bring back are the targets of the other ops.
    ops.sort_by_key(|o| (o.kind != "restore", o.id));
    let mut batch: Vec<Op> = Vec::new();
    let mut retry: Vec<Op> = Vec::new();
    let mut net_err: Option<Error> = None;
    let parallel = ctx.parallel.max(1);
    for op in ops {
        if net_err.is_some() {
            break;
        }
        let barrier = is_barrier(store, &op)?;
        if barrier
            || batch.len() >= parallel
            || batch.iter().any(|b| b.ino == op.ino && op.ino != 0)
        {
            run_batch(
                client,
                store,
                ctx,
                std::mem::take(&mut batch),
                &mut stats,
                &mut retry,
                &mut net_err,
            )?;
            if net_err.is_some() {
                break;
            }
        }
        if barrier {
            run_batch(
                client,
                store,
                ctx,
                vec![op],
                &mut stats,
                &mut retry,
                &mut net_err,
            )?;
        } else {
            batch.push(op);
        }
    }
    if net_err.is_none() {
        run_batch(
            client,
            store,
            ctx,
            batch,
            &mut stats,
            &mut retry,
            &mut net_err,
        )?;
    }
    // 409s of parallel batches, alone and in order.
    for op in retry {
        if net_err.is_some() {
            break;
        }
        if let Some(op) = store.op(op.id)? {
            let mut none = Vec::new();
            run_batch(
                client,
                store,
                ctx,
                vec![op],
                &mut stats,
                &mut none,
                &mut net_err,
            )?;
        }
    }
    match net_err {
        Some(e) => Err(e),
        None => Ok(stats),
    }
}

/// Directory ops and restores run alone.
fn is_barrier(store: &Store, op: &Op) -> Result<bool> {
    Ok(match op.kind.as_str() {
        "upload" => false,
        "move" | "trash" => match store.node_by_ino(op.ino)? {
            Some(n) => n.is_dir(),
            None => false,
        },
        _ => true,
    })
}

#[allow(clippy::too_many_arguments)]
fn run_batch(
    client: &Client,
    store: &mut Store,
    ctx: &Ctx<'_>,
    batch: Vec<Op>,
    stats: &mut RunStats,
    retry: &mut Vec<Op>,
    net_err: &mut Option<Error>,
) -> Result<()> {
    if batch.is_empty() {
        return Ok(());
    }
    let alone = batch.len() == 1;
    // Prepare (store reads; trivial cases resolved here).
    let mut sends: Vec<(Op, Req)> = Vec::new();
    for op in batch {
        match prepare(store, &op) {
            Ok(Prep::Skip(o)) => count(stats, o, &op, retry),
            Ok(Prep::Send(req)) => sends.push((op, req)),
            Err(e) => {
                tracing::error!(op = op.id, kind = %op.kind, "op failed: {e}");
                store.op_error(op.id, "failed", &e.to_string())?;
                stats.failed += 1;
            }
        }
    }
    if sends.is_empty() {
        return Ok(());
    }
    if let Some(inf) = &ctx.inflight {
        inf.lock().unwrap().extend(sends.iter().map(|(o, _)| o.ino));
    }
    // Execute (HTTP only), in parallel.
    let results: Vec<Result<FileDoc>> = if sends.len() == 1 {
        vec![sends[0].1.execute(client)]
    } else {
        std::thread::scope(|s| {
            let handles: Vec<_> = sends
                .iter()
                .map(|(_, req)| s.spawn(move || req.execute(client)))
                .collect();
            handles
                .into_iter()
                .map(|h| {
                    h.join()
                        .unwrap_or_else(|_| Err(Error::Other("request thread panicked".into())))
                })
                .collect()
        })
    };
    if let Some(inf) = &ctx.inflight {
        let mut inf = inf.lock().unwrap();
        for (o, _) in &sends {
            inf.remove(&o.ino);
        }
    }
    // Apply (store writes), in queue order.
    for ((op, req), res) in sends.into_iter().zip(results) {
        match res {
            Err(e) if e.is_network() => {
                store.op_error(op.id, "pending", &e.to_string())?;
                if net_err.is_none() {
                    *net_err = Some(e);
                }
            }
            res => match apply(store, ctx, &op, &req, res, alone) {
                Ok(o) => count(stats, o, &op, retry),
                Err(e) => {
                    tracing::error!(op = op.id, kind = %op.kind, "op failed: {e}");
                    store.op_error(op.id, "failed", &e.to_string())?;
                    stats.failed += 1;
                }
            },
        }
    }
    Ok(())
}

fn count(stats: &mut RunStats, o: Outcome, op: &Op, retry: &mut Vec<Op>) {
    match o {
        Outcome::Done => stats.done += 1,
        Outcome::Deferred => stats.deferred += 1,
        Outcome::Conflict => stats.conflicts += 1,
        Outcome::Failed => stats.failed += 1,
        Outcome::Replan => stats.replan += 1,
        Outcome::RetryAlone => retry.push(op.clone()),
    }
}

fn prepare(store: &mut Store, op: &Op) -> Result<Prep> {
    let node = store.node_by_ino(op.ino)?;
    match op.kind.as_str() {
        "upload" => {
            let Some(node) = node else {
                store.op_done(op.id)?; // item gone: nothing to send
                return Ok(Prep::Skip(Outcome::Done));
            };
            // The content is streamed from disk; its md5 is checked first (streamed too), so
            // that a file replaced meanwhile is not sent under the queued md5.
            let md5 = match file_md5(&op.path) {
                Ok((md5, size)) if size == op.size => md5,
                Ok(_) => String::new(),
                Err(e) => {
                    // Replaced by a newer save in the meantime: the merged op is retried.
                    store.op_error(op.id, "pending", &format!("reading {}: {e}", op.path))?;
                    return Ok(Prep::Skip(Outcome::Deferred));
                }
            };
            if md5 != op.md5 {
                store.op_error(op.id, "pending", "content changed since queued")?;
                return Ok(Prep::Skip(Outcome::Deferred));
            }
            let parent = node.parent_id.clone().unwrap_or_default();
            if parent.starts_with(TMP_ID_PREFIX) {
                return Ok(Prep::Skip(Outcome::Deferred)); // parent not created yet
            }
            let src = UploadSource {
                path: op.path.clone().into(),
                size: op.size,
                md5: md5.clone(),
                ino: Some(op.ino),
            };
            if node.is_tmp() && store.release_held_trash(&parent, &node.name, node.ino)? > 0 {
                return Ok(Prep::Skip(Outcome::Replan)); // the deletion of the old one first
            }
            Ok(Prep::Send(if node.is_tmp() {
                Req::UploadNew {
                    // The parent's drive (it may have moved across drives meanwhile).
                    drive: store.creation_drive(&parent)?,
                    parent,
                    name: node.name.clone(),
                    src,
                    md5,
                }
            } else {
                let base = op
                    .base_rev
                    .clone()
                    .or(node.base.as_ref().map(|b| b.rev.clone()))
                    .unwrap_or_else(|| node.rev.clone());
                Req::UploadUpdate {
                    drive: drive_of(&node.feed).map(str::to_owned),
                    id: node.id.clone(),
                    base,
                    src,
                    md5,
                }
            }))
        }
        "mkdir" => {
            let Some(node) = node else {
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            };
            if !node.is_tmp() {
                store.op_done(op.id)?; // already created
                return Ok(Prep::Skip(Outcome::Done));
            }
            let parent = node.parent_id.clone().unwrap_or_default();
            if parent.starts_with(TMP_ID_PREFIX) {
                return Ok(Prep::Skip(Outcome::Deferred));
            }
            if store.release_held_trash(&parent, &node.name, node.ino)? > 0 {
                return Ok(Prep::Skip(Outcome::Replan));
            }
            Ok(Prep::Send(Req::Mkdir {
                drive: store.creation_drive(&parent)?,
                parent,
                name: node.name.clone(),
            }))
        }
        "move" => {
            let Some(node) = node else {
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            };
            if node.is_tmp() {
                store.op_done(op.id)?; // its creation carries the name
                return Ok(Prep::Skip(Outcome::Done));
            }
            let parent = node.parent_id.clone().unwrap_or_default();
            if parent.starts_with(TMP_ID_PREFIX) {
                return Ok(Prep::Skip(Outcome::Deferred));
            }
            if parent == node.remote.parent_id.clone().unwrap_or_default()
                && node.name == node.remote.name
            {
                store.op_done(op.id)?; // nothing left to rename
                store.clean_if_synced(op.ino)?;
                return Ok(Prep::Skip(Outcome::Done));
            }
            if store.release_held_trash(&parent, &node.name, node.ino)? > 0 {
                return Ok(Prep::Skip(Outcome::Replan));
            }
            if let Some((from, to)) = store.drive_crossing(&node)? {
                let across_instances = from.as_ref().is_some_and(|z| z.member)
                    || to.as_ref().is_some_and(|z| z.member);
                if node.is_dir() && across_instances && store.descendants_with_ops(&node.id)? > 0 {
                    // The content gets new ids on the other side: send its changes first.
                    return Ok(Prep::Skip(Outcome::Deferred));
                }
                let side = |z: &Option<Zone>| -> Result<Option<(String, String)>> {
                    match z {
                        None => Ok(None),
                        Some(z) if z.instance.is_empty() => Err(Error::Other(format!(
                            "shared drive {} has no known instance",
                            z.sharing_id
                        ))),
                        Some(z) => Ok(Some((z.instance.clone(), z.sharing_id.clone()))),
                    }
                };
                return Ok(Prep::Send(Req::DriveMove {
                    source: side(&from)?,
                    id: node.id.clone(),
                    is_dir: node.is_dir(),
                    dest: side(&to)?,
                    dest_dir: parent,
                    dest_zone: to,
                }));
            }
            let base = op.base_rev.clone().unwrap_or_else(|| node.rev.clone());
            Ok(Prep::Send(Req::Move {
                drive: drive_of(&node.feed).map(str::to_owned),
                id: node.id.clone(),
                base,
                name: node.name.clone(),
                parent,
            }))
        }
        "trash" => {
            // Either a node trashed locally, or a server id with no row left (rename-over source).
            let (id, drive) = match (&op.remote_id, &node) {
                (Some(rid), _) => (rid.clone(), None),
                (None, Some(n)) => (n.id.clone(), drive_of(&n.feed).map(str::to_owned)),
                (None, None) => {
                    store.op_done(op.id)?;
                    return Ok(Prep::Skip(Outcome::Done));
                }
            };
            if id.starts_with(TMP_ID_PREFIX) {
                // Creation not sent yet (kept for conflict copies): wait for it.
                if store
                    .ops_of(op.ino)?
                    .iter()
                    .any(|o| o.kind == "upload" || o.kind == "mkdir")
                {
                    return Ok(Prep::Skip(Outcome::Deferred));
                }
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            }
            let base = op
                .base_rev
                .clone()
                .or_else(|| node.as_ref().map(|n| n.rev.clone()))
                .unwrap_or_default();
            Ok(Prep::Send(Req::Trash { drive, id, base }))
        }
        "restore" => {
            let Some(node) = node else {
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            };
            if node.is_tmp() || !node.remote.trashed {
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            }
            Ok(Prep::Send(Req::Restore {
                drive: drive_of(&node.feed).map(str::to_owned),
                id: node.id.clone(),
            }))
        }
        other => {
            store.op_error(op.id, "failed", &format!("unknown op kind {other}"))?;
            Ok(Prep::Skip(Outcome::Failed))
        }
    }
}

/// 412: the server changed since our base. Replanned after the next pull; parked as a
/// conflict after 3 attempts (the planner could not reconcile).
fn on_412(store: &Store, op: &Op, body: &str) -> Result<Outcome> {
    if op.attempts >= 2 {
        tracing::warn!(op = op.id, kind = %op.kind, "412 again: parked as conflict");
        store.op_error(op.id, "conflict", &format!("412: {body}"))?;
        return Ok(Outcome::Conflict);
    }
    tracing::info!(op = op.id, kind = %op.kind, "412: changed on the server meanwhile, replanning");
    store.op_error(op.id, "pending", &format!("412: {body}"))?;
    Ok(Outcome::Replan)
}

/// 409 on a creation or rename: the name is taken on the server. Alone: the local item
/// gets a conflict suffix and the op is retried; in a parallel batch: retried alone first.
fn on_409(store: &mut Store, ctx: &Ctx<'_>, op: &Op, alone: bool) -> Result<Outcome> {
    if !alone {
        return Ok(Outcome::RetryAlone);
    }
    let Some(node) = store.node_by_ino(op.ino)? else {
        store.op_done(op.id)?;
        return Ok(Outcome::Done);
    };
    let parent = node.parent_id.clone().unwrap_or_default();
    let new_name = store.free_conflict_name(&parent, &node.name, &ctx.who)?;
    store.local_move(node.ino, &parent, &new_name)?;
    store.op_error(op.id, "pending", "409: name taken on the server, renamed")?;
    let path = store.path_of(&store.node_by_ino(op.ino)?.unwrap_or(node.clone()))?;
    tracing::warn!(name = %node.name, new_name = %new_name, "409: name taken on the server, local item renamed");
    store.log_activity(
        "name_clash",
        serde_json::json!({"path": path, "name": node.name, "new_name": new_name,
            "reason": "name already taken on the server: local item renamed"}),
    )?;
    Ok(Outcome::Replan)
}

fn on_forbidden(store: &Store, op: &Op, status: u16, body: &str) -> Result<Outcome> {
    let node = store.node_by_ino(op.ino)?;
    let path = node.as_ref().map(|n| store.path_of(n)).transpose()?;
    if status == 413 {
        tracing::error!(op = op.id, "413: quota exceeded, op stays pending");
        store.op_error(op.id, "pending", &format!("413: {body}"))?;
        store.log_activity("quota_exceeded", serde_json::json!({"path": path}))?;
        return Ok(Outcome::Deferred);
    }
    tracing::error!(op = op.id, kind = %op.kind, "403: not allowed (read-only share?)");
    store.op_error(op.id, "failed", &format!("{status}: {body}"))?;
    store.log_activity(
        "forbidden",
        serde_json::json!({"path": path, "kind": op.kind,
            "reason": "the server refused the change (read-only shared folder or drive?)"}),
    )?;
    Ok(Outcome::Failed)
}

/// Activity entry for a local change sent to the server (`uploaded`, `created`, `renamed`,
/// `trashed`), with the item's path.
fn log_done(store: &Store, kind: &str, ino: u64, mut data: serde_json::Value) {
    let path = store
        .node_by_ino(ino)
        .ok()
        .flatten()
        .and_then(|n| store.path_of(&n).ok());
    data["path"] = serde_json::json!(path);
    if let Err(e) = store.log_activity(kind, data) {
        tracing::warn!("activity: {e}");
    }
}

fn apply(
    store: &mut Store,
    ctx: &Ctx<'_>,
    op: &Op,
    req: &Req,
    res: Result<FileDoc>,
    alone: bool,
) -> Result<Outcome> {
    match (req, res) {
        // ---------------------------------------------------------------- uploads
        (Req::UploadNew { md5, .. } | Req::UploadUpdate { md5, .. }, Ok(doc)) => {
            if doc.md5sum.as_deref() != Some(md5.as_str()) {
                store.op_error(op.id, "failed", "server md5 differs after upload")?;
                return Ok(Outcome::Failed);
            }
            // A newer save may have been merged into this op while we were sending.
            let current = store.op(op.id)?;
            let superseded = current
                .as_ref()
                .is_some_and(|c| c.md5 != *md5 || c.path != op.path);
            if !superseded {
                store.op_done(op.id)?;
            }
            store.adopt_remote(op.ino, &doc)?;
            // The uploaded content is now the server content: into the cache.
            if let Some(cache) = ctx.cache
                && !store.path_referenced(&op.path)?
                && std::path::Path::new(&op.path).exists()
            {
                let size = doc.size.unwrap_or(0);
                match cache.promote(&op.path, &doc.id, &doc.rev, md5, size) {
                    Ok(e) => {
                        if let Some(old) = store.cache_put(&e)? {
                            let _ = std::fs::remove_file(old);
                        }
                    }
                    Err(e) => tracing::warn!("could not move {} into the cache: {e}", op.path),
                }
            }
            let name = doc.name.clone().unwrap_or_default();
            tracing::info!(id = %doc.id, rev = %doc.rev, name = %name, bytes = doc.size.unwrap_or(0), "uploaded");
            let new = matches!(req, Req::UploadNew { .. });
            let size = doc.size.unwrap_or(0);
            log_done(
                store,
                "uploaded",
                op.ino,
                serde_json::json!({"size": size, "new": new}),
            );
            Ok(Outcome::Done)
        }
        (Req::UploadNew { .. } | Req::UploadUpdate { .. }, Err(e)) => match e {
            Error::Http { status: 412, body } => on_412(store, op, &body),
            Error::Http { status: 409, .. } => on_409(store, ctx, op, alone),
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => on_forbidden(store, op, s, &body),
            Error::NotFound(_) => {
                // The file (update) or its folder (creation) is gone on the server.
                if store.node_by_ino(op.ino)?.is_some_and(|n| !n.is_tmp()) {
                    store.recreate_as_new(op.ino)?;
                    Ok(Outcome::Replan)
                } else {
                    store.op_error(op.id, "pending", "404: destination folder not found")?;
                    Ok(Outcome::Replan)
                }
            }
            e => Err(e),
        },
        // ---------------------------------------------------------------- mkdir
        (Req::Mkdir { name, .. }, Ok(doc)) => {
            store.adopt_remote(op.ino, &doc)?;
            store.op_done(op.id)?;
            tracing::info!(id = %doc.id, name = %name, "directory created");
            log_done(store, "created", op.ino, serde_json::json!({}));
            Ok(Outcome::Done)
        }
        (Req::Mkdir { .. }, Err(e)) => match e {
            Error::Http { status: 409, .. } => on_409(store, ctx, op, true),
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => on_forbidden(store, op, s, &body),
            e => Err(e),
        },
        // ---------------------------------------------------------------- move
        (Req::Move { name, .. }, Ok(doc)) => {
            store.op_done(op.id)?;
            // Where it was on the server (activity `from`).
            let before = store.node_by_ino(op.ino)?;
            let from = match &before {
                Some(n) => match n.remote.parent_id.as_deref().map(|p| store.node_by_id(p)) {
                    Some(Ok(Some(p))) => {
                        let pp = store.path_of(&p)?;
                        Some(format!("{}/{}", pp.trim_end_matches('/'), n.remote.name))
                    }
                    _ => None,
                },
                None => None,
            };
            let moved = before
                .as_ref()
                .is_some_and(|n| n.remote.parent_id != doc.dir_id);
            store.adopt_remote(op.ino, &doc)?;
            tracing::info!(id = %doc.id, name = %name, "renamed/moved");
            log_done(
                store,
                if moved { "moved" } else { "renamed" },
                op.ino,
                serde_json::json!({"from": from}),
            );
            Ok(Outcome::Done)
        }
        (Req::Move { name, .. }, Err(e)) => match e {
            Error::NotFound(_) => {
                tracing::warn!(name = %name, "move: item or destination not found on the server");
                store.op_error(op.id, "failed", "404")?;
                Ok(Outcome::Failed)
            }
            Error::Http { status: 412, body } => on_412(store, op, &body),
            Error::Http { status: 409, .. } => on_409(store, ctx, op, alone),
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => on_forbidden(store, op, s, &body),
            e => Err(e),
        },
        // ---------------------------------------------------------------- drive move
        (Req::DriveMove { id, dest_zone, .. }, Ok(doc)) => {
            store.op_done(op.id)?;
            let from = store
                .node_by_ino(op.ino)?
                .map(|n| n.feed)
                .unwrap_or_default();
            let renamed = store.adopt_drive_move(op.ino, &doc, dest_zone)?;
            tracing::info!(old = %id, new = %doc.id, kept = (*id == doc.id), renamed,
                "moved across a shared drive boundary");
            let mut data = serde_json::json!({"from_drive": crate::drive_of(&from),
                "to_drive": dest_zone.as_ref().map(|z| z.sharing_id.clone()),
                "same_id": *id == doc.id});
            match dest_zone.as_ref().filter(|_| *id != doc.id) {
                // Into a shared drive hosted on another instance: the server copied the item
                // (new id) and its version history stayed behind. The UI tells the user, who
                // could not be asked before (a drag and drop is a mere rename; Ben, 2026-12-15,
                // C.2): `moved_to_drive` replaces `moved`.
                Some(z) => {
                    let share = store
                        .shares()?
                        .into_iter()
                        .find(|s| s.sharing_id == z.sharing_id);
                    data["drive"] = serde_json::json!(share.as_ref().map(|s| s.name.clone()));
                    data["owner"] = serde_json::json!(share.and_then(|s| s.owner));
                    data["instance"] = serde_json::json!(z.instance);
                    data["history"] = serde_json::json!(false);
                    log_done(store, "moved_to_drive", op.ino, data);
                }
                None => log_done(store, "moved", op.ino, data),
            }
            Ok(Outcome::Done)
        }
        (Req::DriveMove { id, .. }, Err(e)) => match e {
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => on_forbidden(store, op, s, &body),
            Error::NotFound(body)
            | Error::Http {
                status: 400 | 422,
                body,
            } => {
                tracing::error!(id = %id, "move across drives refused: {body}");
                store.op_error(op.id, "failed", &body)?;
                let path = store
                    .node_by_ino(op.ino)?
                    .map(|n| store.path_of(&n))
                    .transpose()?;
                store.log_activity(
                    "forbidden",
                    serde_json::json!({"path": path, "kind": "move",
                        "reason": "the server refused the move across shared drives"}),
                )?;
                Ok(Outcome::Failed)
            }
            e => Err(e),
        },
        // ---------------------------------------------------------------- trash
        (Req::Trash { id, .. }, Ok(doc)) => {
            store.op_done(op.id)?;
            if op.remote_id.is_none() {
                store.adopt_trashed(op.ino, &doc)?;
            }
            tracing::info!(id = %id, "moved to the Twake trash");
            if op.remote_id.is_none() {
                log_done(store, "trashed", op.ino, serde_json::json!({}));
            }
            Ok(Outcome::Done)
        }
        (Req::Trash { id, .. }, Err(e)) => match e {
            Error::NotFound(_) => {
                store.op_done(op.id)?; // already gone on the server
                Ok(Outcome::Done)
            }
            Error::Http { status: 412, body } => {
                if op.attempts >= 2 {
                    // The server version wins, nothing is lost: the local deletion is cancelled.
                    tracing::warn!(id = %id, "not trashed: changed on the server meanwhile, kept");
                    if op.remote_id.is_none() {
                        store.untrash_local(op.ino)?;
                    }
                    store.op_done(op.id)?;
                    return Ok(Outcome::Conflict);
                }
                on_412(store, op, &body)
            }
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => {
                // Read-only: the item comes back locally.
                if op.remote_id.is_none() {
                    store.untrash_local(op.ino)?;
                }
                on_forbidden(store, op, s, &body)
            }
            e => Err(e),
        },
        // ---------------------------------------------------------------- restore
        (Req::Restore { id, .. }, Ok(doc)) => {
            store.op_done(op.id)?;
            store.adopt_remote(op.ino, &doc)?;
            // The pending changes now apply to the restored revision.
            store.transaction(|tx| {
                tx.execute(
                    "UPDATE ops SET base_rev = ?2 WHERE ino = ?1 AND state = 'pending' AND base_rev IS NOT NULL",
                    rusqlite::params![op.ino as i64, doc.rev],
                )?;
                Ok(())
            })?;
            tracing::info!(id = %id, "restored from the Twake trash");
            Ok(Outcome::Done)
        }
        (Req::Restore { id, .. }, Err(e)) => match e {
            Error::NotFound(_) | Error::Http { status: 400, .. } => {
                // Gone for good (trash emptied): recreated from the local data.
                store.op_done(op.id)?;
                let kept = store.recreate_as_new(op.ino)?;
                tracing::warn!(id = %id, kept, "cannot restore (gone for good): recreated from the local data");
                Ok(Outcome::Replan)
            }
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => on_forbidden(store, op, s, &body),
            e => Err(e),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Credentials;
    use crate::sync::testserver;

    /// (method, target, Content-MD5, If-Match, body)
    type Seen = Vec<(String, String, Option<String>, Option<String>, Vec<u8>)>;

    fn file_json(id: &str, rev: &str, name: &str, size: usize, md5: &str) -> Vec<u8> {
        format!(
            r#"{{"data":{{"type":"io.cozy.files","id":"{id}","meta":{{"rev":"{rev}"}},
              "attributes":{{"type":"file","name":"{name}","dir_id":"io.cozy.files.root-dir","size":"{size}","md5sum":"{md5}"}}}}}}"#
        )
        .into_bytes()
    }

    #[test]
    fn create_then_update_with_md5_and_if_match() {
        let seen: Arc<Mutex<Seen>> = Arc::default();
        let seen2 = seen.clone();
        let (base, _) = testserver::start(Arc::new(move |req| {
            seen2.lock().unwrap().push((
                req.method.clone(),
                req.target.clone(),
                req.header("content-md5").map(str::to_owned),
                req.header("if-match").map(str::to_owned),
                req.body.clone(),
            ));
            let md5 = req.header("content-md5").unwrap_or("").to_owned();
            if req.method == "PUT" && req.header("if-match") != Some("1-s") {
                return (412, br#"{"errors":[{"status":"412"}]}"#.to_vec());
            }
            let rev = if req.method == "POST" { "1-s" } else { "2-s" };
            (
                if req.method == "POST" { 201 } else { 200 },
                file_json("srv1", rev, "n.txt", req.body.len(), &md5),
            )
        }));
        let c = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cache = ContentCache::new(&dir.join("cache")).unwrap();
        let ctx = Ctx {
            cache: Some(&cache),
            ..Default::default()
        };

        // Creation: the pending file moves into the cache once uploaded.
        let n = s.create_local_file(crate::ROOT_DIR_ID, "n.txt").unwrap();
        let p1 = dir.join("1");
        std::fs::write(&p1, b"hello").unwrap();
        s.set_local_content(n.ino, 5, &md5_base64(b"hello"))
            .unwrap();
        s.enqueue_upload(n.ino, None, p1.to_str().unwrap(), &md5_base64(b"hello"), 5)
            .unwrap();
        let st = run_pending(&c, &mut s, &ctx).unwrap();
        assert_eq!(st.done, 1);
        let node = s.node_by_ino(n.ino).unwrap().unwrap();
        assert_eq!((node.id.as_str(), node.rev.as_str()), ("srv1", "1-s"));
        assert!(!p1.exists(), "pending file promoted");
        let e = s.cache_valid_for(&node).unwrap().unwrap();
        assert_eq!(std::fs::read(&e.path).unwrap(), b"hello");

        // Update: If-Match carries the base rev.
        let p2 = dir.join("2");
        std::fs::write(&p2, b"hello world").unwrap();
        s.set_local_content(n.ino, 11, &md5_base64(b"hello world"))
            .unwrap();
        s.enqueue_upload(
            n.ino,
            Some("1-s"),
            p2.to_str().unwrap(),
            &md5_base64(b"hello world"),
            11,
        )
        .unwrap();
        assert_eq!(run_pending(&c, &mut s, &ctx).unwrap().done, 1);
        assert_eq!(s.node_by_ino(n.ino).unwrap().unwrap().rev, "2-s");

        // Stale base rev → 412 → replanned twice, then parked as conflict, content kept.
        let p3 = dir.join("3");
        std::fs::write(&p3, b"hello world").unwrap();
        s.enqueue_upload(
            n.ino,
            Some("1-s-old"),
            p3.to_str().unwrap(),
            &md5_base64(b"hello world"),
            11,
        )
        .unwrap();
        s.transaction(|tx| {
            tx.execute("UPDATE ops SET base_rev = '1-s-old'", [])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(run_pending(&c, &mut s, &ctx).unwrap().replan, 1);
        assert_eq!(run_pending(&c, &mut s, &ctx).unwrap().replan, 1);
        assert_eq!(run_pending(&c, &mut s, &ctx).unwrap().conflicts, 1);
        assert_eq!(s.ops(false).unwrap()[0].state, "conflict");
        assert!(p3.exists());

        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, "POST");
        assert!(
            seen[0]
                .1
                .starts_with("/files/io.cozy.files.root-dir?Type=file&Name=n.txt"),
            "{}",
            seen[0].1
        );
        assert_eq!(seen[0].2.as_deref(), Some(md5_base64(b"hello").as_str()));
        assert_eq!(seen[0].4, b"hello");
        assert_eq!(
            (seen[1].0.as_str(), seen[1].1.as_str()),
            ("PUT", "/files/srv1")
        );
        assert_eq!(seen[1].3.as_deref(), Some("1-s"));
        std::fs::remove_dir_all(dir).ok();
    }

    /// C.2: a move into a shared drive of another instance (new id) is logged as
    /// `moved_to_drive` with the drive's name; on the same instance (same id) it stays `moved`.
    #[test]
    fn move_into_drive_of_another_instance_is_announced() {
        use crate::store::Share;
        use crate::store::tests::{dir as dir_change, file, initial, page};
        let new_id = Arc::new(Mutex::new(true));
        let new_id2 = new_id.clone();
        let (base, log) = testserver::start(Arc::new(move |req| {
            assert_eq!(
                (req.method.as_str(), req.target.as_str()),
                ("POST", "/sharings/drives/move")
            );
            let v: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
            let src = v["source"]["file_id"].as_str().unwrap().to_owned();
            let id = if *new_id2.lock().unwrap() {
                format!("{src}-copy")
            } else {
                src
            };
            let body = format!(
                r#"{{"data":{{"type":"io.cozy.files","id":"{id}","meta":{{"rev":"1-n"}},
                  "attributes":{{"type":"file","name":"a.txt","dir_id":"dsub","size":"3","md5sum":"x"}}}}}}"#
            );
            (200, body.into_bytes())
        }));
        let c = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.upsert_share(&Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "Drive Équipe".into(),
            read_only: false,
            owner: Some("Alice".into()),
            instance: Some("https://alice.example".into()),
        })
        .unwrap();
        s.ensure_drive_root("S1", "droot", "Drive Équipe").unwrap();
        let p = page(&format!(
            r#"{{"last_seq":"1-d","pending":0,"results":[{}]}}"#,
            dir_change("dsub", "1-s", "droot", "Sub", "/Sub", "1-d"),
        ));
        s.apply_page("drive:S1", &p).unwrap();
        // A second personal file (f1 comes from `initial`).
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","pending":0,"results":[{}]}}"#,
                file("f2", "1-f", "d1", "b.txt", "6-a")
            )),
        )
        .unwrap();

        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "dsub", "a.txt").unwrap();
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        let a = &s.activity_recent(1).unwrap()[0];
        assert_eq!(a.kind, "moved_to_drive");
        assert_eq!(a.data["drive"], "Drive Équipe");
        assert_eq!(a.data["owner"], "Alice");
        assert_eq!(a.data["history"], false);
        assert_eq!(a.data["path"], "/Drives partagés/Drive Équipe/Sub/a.txt");

        // Same instance (same id kept): an ordinary move.
        *new_id.lock().unwrap() = false;
        let f = s.node_by_id("f2").unwrap().unwrap();
        s.local_move(f.ino, "dsub", "b.txt").unwrap();
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        assert_eq!(s.activity_recent(1).unwrap()[0].kind, "moved");
        assert_eq!(log.lock().unwrap().len(), 2);
    }

    #[test]
    fn uploads_run_in_parallel() {
        // Each request sleeps 300 ms: 8 uploads in batches of 4 take ~0.6 s, not 2.4 s.
        let (base, log) = testserver::start_threaded(Arc::new(|req| {
            std::thread::sleep(std::time::Duration::from_millis(300));
            let md5 = req.header("content-md5").unwrap_or("").to_owned();
            let name = req.target.split("Name=").nth(1).unwrap_or("x").to_owned();
            (
                201,
                file_json(&format!("srv-{name}"), "1-s", &name, req.body.len(), &md5),
            )
        }));
        let c = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-par-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..8 {
            let n = s
                .create_local_file(crate::ROOT_DIR_ID, &format!("f{i}"))
                .unwrap();
            let p = dir.join(format!("{i}"));
            std::fs::write(&p, format!("c{i}")).unwrap();
            let md5 = md5_base64(format!("c{i}").as_bytes());
            s.set_local_content(n.ino, 2, &md5).unwrap();
            s.enqueue_upload(n.ino, None, p.to_str().unwrap(), &md5, 2)
                .unwrap();
        }
        let t = std::time::Instant::now();
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        let el = t.elapsed().as_secs_f64();
        assert_eq!(st.done, 8);
        assert!(el < 1.5, "took {el:.2}s");
        assert_eq!(log.lock().unwrap().len(), 8);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn offline_keeps_op_pending() {
        let c = Client::new(&Credentials {
            instance: "http://127.0.0.1:1".into(),
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-off-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("1");
        std::fs::write(&p, b"x").unwrap();
        let n = s.create_local_file(crate::ROOT_DIR_ID, "x.txt").unwrap();
        s.enqueue_upload(n.ino, None, p.to_str().unwrap(), &md5_base64(b"x"), 1)
            .unwrap();
        assert!(
            run_pending(&c, &mut s, &Ctx::default())
                .unwrap_err()
                .is_network()
        );
        let ops = s.ops(true).unwrap();
        assert_eq!((ops.len(), ops[0].attempts), (1, 1));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn new_item_releases_the_held_deletion_of_its_name() {
        // `rm a.txt; echo x > a.txt`: the held trash of the old a.txt must go first.
        let c = Client::new(&Credentials {
            instance: "http://127.0.0.1:1".into(),
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        crate::store::tests::initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_trash(f.ino, 30.0, false).unwrap();
        let n = s.create_local_file("d1", "a.txt").unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-rel-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("1");
        std::fs::write(&p, b"x").unwrap();
        s.enqueue_upload(n.ino, None, p.to_str().unwrap(), &md5_base64(b"x"), 1)
            .unwrap();
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.replan, st.held), (1, 1));
        let trash = s
            .ops(true)
            .unwrap()
            .into_iter()
            .find(|o| o.kind == "trash")
            .unwrap();
        assert_eq!(trash.not_before, 0.0, "released");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn held_trash_ops_wait() {
        let c = Client::new(&Credentials {
            instance: "http://127.0.0.1:1".into(),
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        crate::store::tests::initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_trash(f.ino, 30.0, false).unwrap();
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!(
            (st.held, st.done),
            (1, 0),
            "held op not sent (no network error either)"
        );
        assert!(s.next_held_op().unwrap().is_some());
    }
}
