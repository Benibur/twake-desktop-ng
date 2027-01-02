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
//! An upload that replaces a server version the user chose to drop (conflict resolved with
//! ours, [`Op::remote_id`]) has it **set aside** first: copied on the server, the copy moved to
//! the Twake trash. The version history is no substitute: by default cozy-stack drops a version
//! replaced less than 15 minutes after the last one it kept.
//!
//! The file system goes on while a request is in flight. Its answer goes to the row that stands
//! for the item it was sent for by then; when there is none any more (a new file renamed over
//! another, an item deleted during its creation), what the request left on the server goes to
//! the trash at the end of the same run, before the next pull shows it here.
//!
//! Errors: network → the op stays pending, the run stops (replayed later); transient server
//! errors (5xx, 429, 408) → the op stays pending, held with an exponential backoff (2 s, 4 s …
//! 10 min, or the server's `Retry-After`), logged once in the activity (`sync_retry`), the
//! other ops go on (BUG-EDGE-5); 412 → the server changed meanwhile: replanned after the next
//! pull (the planner decides), parked as `conflict` after 3 attempts; 409 on a creation/rename
//! → the local name gets a conflict suffix; 403 → read-only: in a shared drive, kept
//! `refused` and tried again every 10 min (rights may come back; one `write_refused` alert per
//! drive, « Envoyer maintenant / Annuler », P35), elsewhere (shared folder) parked `failed`,
//! logged in the activity; 413 → quota: stays pending, logged; any other error is
//! permanent: parked `failed` and logged (`sync_error`), never silent. Held ops (`not_before`:
//! rm -r collapsing, retry backoff) are skipped.
//!
//! Ordering (BUG-EDGE-2, BUG-EDGE-6): a move whose destination name is still held on the
//! server by another item that is itself being moved away waits for it; a cycle of such moves
//! (names swapped through a temporary name) is broken by first moving one of them to a
//! temporary name. A restore waits for the restore of a trashed ancestor (restoring a folder
//! brings its content back; restoring the content first would recreate the folder).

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
    /// Ops answered a transient server error (5xx, 429…): held for a backoff.
    pub retrying: u64,
    /// Writes refused by a shared drive (403): kept, tried again later (P35).
    pub refused: u64,
}

/// Delay before a write refused by a shared drive is tried again (rights may come back).
pub const REFUSED_RETRY_S: f64 = 600.0;

/// Backoff before retrying an op after a transient server error: 2 s, 4 s, 8 s … capped at
/// 10 min, plus up to 25 % jitter (many clients hitting a recovering server); a `Retry-After`
/// sent by the server wins (capped at 1 h). `attempts`: failed attempts before this one.
pub fn retry_delay(attempts: i64, retry_after: Option<u64>) -> f64 {
    if let Some(s) = retry_after {
        return (s as f64).clamp(1.0, 3600.0);
    }
    let base = 2f64.powi(attempts.clamp(0, 16) as i32 + 1).min(600.0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    base * (1.0 + 0.25 * f64::from(nanos % 1000) / 1000.0)
}

/// Execution context.
pub struct Ctx<'a> {
    /// Uploaded pending files move into this cache.
    pub cache: Option<&'a ContentCache>,
    /// Uploaded pending files are removed: the file system keeps the contents itself (macOS).
    pub remove_sent: bool,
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
            remove_sent: false,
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
    /// Transient server error: held for a backoff.
    Retry,
    /// Refused by a shared drive: kept, tried again later.
    Refused,
}

/// What a retried move across drives checks first (H5): the server copies across instances
/// then destroys the source, and the answer may have been lost; sending again would make a
/// second copy (« nom (2) »), or a 404 if the source is already gone.
#[derive(Debug, Clone)]
struct MoveCheck {
    /// Routes of each side: shared drive of another account (`Some(sharing id)`) or the
    /// personal routes (personal drive, a drive we own).
    source_drive: Option<String>,
    dest_drive: Option<String>,
    /// Name of the item on the server (the move keeps it, with a suffix on a clash).
    name: String,
    md5: Option<String>,
    /// Across instances (new id at the destination) or not (same id, only `dir_id` changes).
    across: bool,
}

/// `candidate` is `name` or what the server makes of it on a clash (« a (2).txt »).
fn same_or_suffixed(candidate: &str, name: &str, is_dir: bool) -> bool {
    if candidate == name {
        return true;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if !is_dir && i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    candidate
        .strip_suffix(ext)
        .and_then(|c| c.strip_prefix(stem))
        .and_then(|c| c.strip_prefix(" ("))
        .and_then(|c| c.strip_suffix(')'))
        .is_some_and(|n| n.parse::<u32>().is_ok())
}

/// H5: the move of `id` into `dest_dir` already done by an earlier attempt whose answer was
/// lost? Returns the item at the destination then (adopted like the answer of the move).
/// Across instances: a copy at the destination (same name or suffixed, same md5 for a file)
/// while the source is gone; a file whose source is still there (the server failed to destroy
/// it) is completed by trashing the source (restorable). A folder whose source still exists
/// is moved again (its copy may be partial).
fn already_moved(
    c: &Client,
    v: &MoveCheck,
    id: &str,
    is_dir: bool,
    dest_dir: &str,
) -> Result<Option<FileDoc>> {
    let gone = |e: &Error| matches!(e, Error::NotFound(_) | Error::Http { status: 403, .. });
    if !v.across {
        return match c.file_meta(v.dest_drive.as_deref(), id) {
            Ok(f) => {
                let d = f.into_doc()?;
                Ok((d.dir_id.as_deref() == Some(dest_dir) && !d.is_in_trash()).then_some(d))
            }
            Err(e) if gone(&e) => Ok(None),
            Err(e) => Err(e),
        };
    }
    let source = match c.file_meta(v.source_drive.as_deref(), id) {
        Ok(f) => Some(f.into_doc()?).filter(|d| !d.is_in_trash()),
        Err(e) if gone(&e) => None,
        Err(e) => return Err(e),
    };
    let Some(copy) = c
        .list_dir(v.dest_drive.as_deref(), dest_dir)?
        .into_iter()
        .find(|d| {
            d.is_dir() == is_dir
                && same_or_suffixed(d.name.as_deref().unwrap_or(""), &v.name, is_dir)
                && (is_dir || d.md5sum == v.md5)
        })
    else {
        return Ok(None);
    };
    match source {
        None => {
            tracing::warn!(id, new = %copy.id, "move across drives already done (answer lost): adopted");
            Ok(Some(copy))
        }
        Some(src) if !is_dir => {
            tracing::warn!(id, new = %copy.id, "move across drives half done (source kept by the server): source trashed");
            if let Err(e) = c.trash(v.source_drive.as_deref(), id, &src.rev) {
                tracing::warn!(id, "could not trash the source of the move: {e}");
            }
            Ok(Some(copy))
        }
        Some(_) => Ok(None),
    }
}

/// A creation sent before without an answer: is it on the server already? A file in the folder
/// with the same content and size that this device does not know is that creation (the name
/// may differ: renamed locally since). Returned as the answer of the creation (adopted, then
/// renamed by a move if needed).
fn already_created(
    c: &Client,
    drive: Option<&str>,
    parent: &str,
    md5: &str,
    size: u64,
    known: &[String],
) -> Result<Option<FileDoc>> {
    let found = c.list_dir(drive, parent)?.into_iter().find(|d| {
        !d.is_dir()
            && !d.is_in_trash()
            && d.md5sum.as_deref() == Some(md5)
            && d.size == Some(size)
            && !known.contains(&d.id)
    });
    if let Some(d) = &found {
        tracing::warn!(id = %d.id, name = ?d.name, "creation already on the server (answer lost): adopted");
    }
    Ok(found)
}

/// A prepared request (no store access needed to execute it).
#[derive(Debug, Clone)]
enum Req {
    UploadNew {
        /// Temporary id of the item, until the answer gives it one.
        id: String,
        drive: Option<String>,
        parent: String,
        name: String,
        src: UploadSource,
        md5: String,
        /// Sent before without an answer (cut, lost, service killed): the server may have
        /// created it. Ids this device knows in `parent`; an unknown file there with the same
        /// content is that creation (BUG-FUZZ-9).
        verify: Option<Vec<String>>,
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
        /// A previous attempt ended without a clear answer (network cut, 5xx): the server
        /// may have done (part of) the move already. Checked before sending again (H5).
        verify: Option<MoveCheck>,
    },
    Mkdir {
        /// As for `UploadNew`.
        id: String,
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
        /// Step to a temporary name that breaks a cycle of moves (swap): the op stays queued
        /// for the real destination.
        interim: bool,
    },
    /// Executable bit (`PATCH /files/:id {executable}`, BUG-EDGE-1).
    Meta {
        drive: Option<String>,
        id: String,
        base: String,
        executable: bool,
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
    /// The item it is sent for. By the time of the answer another row may stand for that item: a
    /// file renamed over another takes its identity ([`Store::replace_target`]).
    fn item(&self) -> &str {
        match self {
            Req::UploadNew { id, .. }
            | Req::UploadUpdate { id, .. }
            | Req::DriveMove { id, .. }
            | Req::Mkdir { id, .. }
            | Req::Move { id, .. }
            | Req::Meta { id, .. }
            | Req::Trash { id, .. }
            | Req::Restore { id, .. } => id,
        }
    }

    /// The shared drive (of another account) that holds the item once the request is done.
    fn drive(&self) -> Option<&str> {
        match self {
            Req::DriveMove { dest_zone, .. } => dest_zone
                .as_ref()
                .filter(|z| z.member)
                .map(|z| z.sharing_id.as_str()),
            Req::UploadNew { drive, .. }
            | Req::UploadUpdate { drive, .. }
            | Req::Mkdir { drive, .. }
            | Req::Move { drive, .. }
            | Req::Meta { drive, .. }
            | Req::Trash { drive, .. }
            | Req::Restore { drive, .. } => drive.as_deref(),
        }
    }

    fn execute(&self, c: &Client) -> Result<FileDoc> {
        // Uploads are streamed from the pending folder and counted in the status "transfer"
        // (and per item: `progress_bytes` in ops.list) as the body is sent.
        let r: Result<JsonApiFile> = match self {
            Req::UploadNew {
                drive,
                parent,
                name,
                src,
                md5,
                verify,
                ..
            } => {
                if let Some(known) = verify
                    && let Some(doc) =
                        already_created(c, drive.as_deref(), parent, md5, src.size, known)?
                {
                    return Ok(doc);
                }
                c.upload_new(drive.as_deref(), parent, name, src)
            }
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
                verify,
            } => {
                if let Some(v) = verify
                    && let Some(doc) = already_moved(c, v, id, *is_dir, dest_dir)?
                {
                    return Ok(doc);
                }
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
                ..
            } => c.mkdir(drive.as_deref(), parent, name),
            Req::Move {
                drive,
                id,
                base,
                name,
                parent,
                ..
            } => c.rename_move(drive.as_deref(), id, base, name, parent),
            Req::Meta {
                drive,
                id,
                base,
                executable,
            } => c.set_executable(drive.as_deref(), id, base, *executable),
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
    let mut last = 0;
    for op in store.ops(true)? {
        last = op.id;
        if op.not_before > now {
            stats.held += 1;
        } else {
            ops.push(op);
        }
    }
    // Writes refused by a shared drive, due for their periodic retry (P35).
    ops.extend(store.due_refused_ops(now)?);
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
    // Items the changes made meanwhile left on the server: to the trash before the 409s are tried
    // again (they may hold the name), and before the next pull shows them here.
    if net_err.is_none() {
        let left: Vec<Op> = store
            .ops(true)?
            .into_iter()
            .filter(|o| o.id > last && o.kind == "trash" && o.remote_id.is_some())
            .collect();
        for some in left.chunks(parallel) {
            run_batch(
                client,
                store,
                ctx,
                some.to_vec(),
                &mut stats,
                &mut retry,
                &mut net_err,
            )?;
            if net_err.is_some() {
                break;
            }
        }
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
        "upload" | "meta" => false,
        "move" | "trash" => match store.node_by_ino(op.ino)? {
            Some(n) => n.is_dir(),
            None => false,
        },
        _ => true,
    })
}

/// Marks the items of a batch as being sent ([`Ctx::inflight`]) as long as it lives: from before
/// their ops are read again, which tells whether they are still queued, until the answers are in the
/// store. An item that is not marked is thus either still to send or known by its server id.
struct Sending<'a> {
    marks: &'a Mutex<HashSet<u64>>,
    inos: Vec<u64>,
}

impl<'a> Sending<'a> {
    fn mark(ctx: &'a Ctx<'_>, batch: &[Op]) -> Option<Self> {
        let marks = ctx.inflight.as_deref()?;
        let inos: Vec<u64> = batch.iter().map(|o| o.ino).collect();
        marks.lock().unwrap().extend(&inos);
        Some(Self { marks, inos })
    }
}

impl Drop for Sending<'_> {
    /// Plain removal, no count: right as long as two batches never run at the same time (one engine
    /// thread, which runs them one after the other).
    fn drop(&mut self) {
        if let Ok(mut marks) = self.marks.lock() {
            marks.retain(|ino| !self.inos.contains(ino));
        }
    }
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
    let _sending = Sending::mark(ctx, &batch);
    // Prepare (store reads; trivial cases resolved here).
    let mut sends: Vec<(Op, Req)> = Vec::new();
    for op in batch {
        // The queue was read at the start of the cycle: an earlier batch may have changed this
        // op (a restore gives the ops of its item the restored revision, BUG-FUZZ-1) or settled it.
        let op = match store.op(op.id)? {
            Some(fresh) if fresh.state == op.state => fresh,
            _ => continue,
        };
        let Some(op) = set_aside_first(client, store, op, stats, retry)? else {
            continue;
        };
        match prepare(store, &op) {
            Ok(Prep::Skip(o)) => count(stats, o, &op, retry),
            Ok(Prep::Send(req)) => sends.push((op, req)),
            Err(e) => {
                fail_permanently(store, &op, &e.to_string())?;
                stats.failed += 1;
            }
        }
    }
    if sends.is_empty() {
        return Ok(());
    }
    // Execute (HTTP only), in parallel.
    let results = crate::util::in_parallel(&sends, |(_, req)| req.execute(client));
    // Apply (store writes), in queue order.
    for ((op, req), res) in sends.into_iter().zip(results) {
        match res {
            Err(e) if e.is_network() => {
                store.op_net_error(op.id, &e.to_string())?;
                if net_err.is_none() {
                    *net_err = Some(e);
                }
            }
            Err(e) if e.is_unavailable() => {
                let o = retry_later(store, &op, &e)?;
                count(stats, o, &op, retry);
            }
            // The failure is about what is no longer queued: the newer change leaves at the next
            // cycle.
            Err(e) if replaced_meanwhile(store, &op, &req)? => {
                tracing::debug!(op = op.id, kind = %op.kind, "op replaced meanwhile: {e}");
                stats.done += 1;
            }
            res => match apply(store, ctx, &op, &req, res, alone) {
                Ok(o) => count(stats, o, &op, retry),
                Err(e) => {
                    fail_permanently(store, &op, &e.to_string())?;
                    stats.failed += 1;
                }
            },
        }
    }
    Ok(())
}

/// Whether what was sent for `op` is no longer what is queued: dropped while it was being sent (its
/// item was deleted on this device), given a newer content (saved again) or a newer place (renamed
/// or moved again), or now about another item (renamed over it).
fn replaced_meanwhile(store: &Store, op: &Op, req: &Req) -> Result<bool> {
    let Some(now) = store.op(op.id)? else {
        return Ok(true);
    };
    if now.path != op.path || now.md5 != op.md5 {
        return Ok(true);
    }
    let Some(n) = store.node_by_ino(now.ino)? else {
        return Ok(false);
    };
    if n.id != req.item() {
        return Ok(true);
    }
    // The op of a move does not say where to: a newer move joins it as it is, the item tells.
    Ok(match req {
        Req::Move {
            interim: false,
            name,
            parent,
            ..
        } => n.name != *name || n.parent_id.as_ref() != Some(parent),
        Req::DriveMove { dest_dir, .. } => n.parent_id.as_ref() != Some(dest_dir),
        _ => false,
    })
}

fn count(stats: &mut RunStats, o: Outcome, op: &Op, retry: &mut Vec<Op>) {
    match o {
        Outcome::Done => stats.done += 1,
        Outcome::Deferred => stats.deferred += 1,
        Outcome::Conflict => stats.conflicts += 1,
        Outcome::Failed => stats.failed += 1,
        Outcome::Replan => stats.replan += 1,
        Outcome::RetryAlone => retry.push(op.clone()),
        Outcome::Retry => stats.retrying += 1,
        Outcome::Refused => stats.refused += 1,
    }
}

/// Sets aside the server version that the upload `op` replaces, if it has to, and returns the op
/// to send. `None` when it could not: the upload does not leave (it would lose that version), with
/// the outcome it would have had itself for the same answer.
fn set_aside_first(
    client: &Client,
    store: &Store,
    op: Op,
    stats: &mut RunStats,
    retry: &mut Vec<Op>,
) -> Result<Option<Op>> {
    let Some(name) = op.remote_id.as_deref().filter(|_| op.kind == "upload") else {
        return Ok(Some(op));
    };
    let outcome = match set_aside(client, store, &op, name) {
        // Read again: a newer save may have joined the op meanwhile.
        Ok(()) => return store.op(op.id),
        Err(e) if e.is_network() => {
            store.op_net_error(op.id, &e.to_string())?;
            return Err(e); // the run stops
        }
        Err(e) if e.is_unavailable() => retry_later(store, &op, &e)?,
        Err(Error::Http {
            status: s @ (403 | 413),
            body,
        }) => on_forbidden(store, &op, s, &body)?,
        Err(e) => {
            fail_permanently(store, &op, &format!("replaced version not set aside: {e}"))?;
            Outcome::Failed
        }
    };
    count(stats, outcome, &op, retry);
    Ok(None)
}

/// Copies the file of `op` next to itself under `name`, on the server, and moves the copy to the
/// Twake trash (restored from there, it comes back next to the file). The mark is then removed.
fn set_aside(client: &Client, store: &Store, op: &Op, name: &str) -> Result<()> {
    let Some(node) = store.node_by_ino(op.ino)?.filter(|n| !n.is_tmp()) else {
        return Ok(()); // nothing to replace on the server
    };
    let drive = drive_of(&node.feed);
    // An earlier attempt may have made the copy and stopped there (answer lost, service killed):
    // the pull since then shows it next to the file.
    let folder = node.remote.parent_id.as_deref().unwrap_or_default();
    let left = store.children(folder)?.into_iter().find(|n| {
        n.ino != node.ino
            && !n.is_dir()
            && !n.is_tmp()
            && n.remote.md5 == node.remote.md5
            && same_or_suffixed(&n.remote.name, name, false)
    });
    let copy = match left {
        Some(n) => n.id,
        None => match client.copy(drive, &node.id, name) {
            Ok(f) => f.into_doc()?.id,
            // Trashed or deleted on the server since the last pull: the upload finds it out (the
            // mark stays, for a file that comes back from the trash). Or a server without this
            // route: the upload leaves as it did before.
            Err(Error::NotFound(_)) => {
                tracing::warn!(id = %node.id, "404 on its copy: replaced version not set aside");
                return Ok(());
            }
            Err(e) => return Err(e),
        },
    };
    match client.trash(drive, &copy, "") {
        Ok(_) | Err(Error::NotFound(_)) => {}
        Err(e) if e.is_network() || e.is_unavailable() => return Err(e),
        Err(e) => tracing::warn!(id = %copy, "copy of the replaced version not trashed: {e}"),
    }
    tracing::info!(id = %node.id, %copy, name, "replaced version set aside in the Twake trash");
    store.set_aside_done(op.id)
}

/// Transient server error (5xx, 429, 408): the op stays pending, held for a backoff; the
/// first failure is logged in the activity (`sync_retry`), so that the user knows a change
/// is waiting (the status says so too: `server_unavailable`).
fn retry_later(store: &Store, op: &Op, e: &Error) -> Result<Outcome> {
    let delay = retry_delay(op.attempts, e.retry_after());
    store.op_error(op.id, "pending", &e.to_string())?;
    store.op_hold(op.id, now_f() + delay)?;
    let status = match e {
        Error::Unavailable { status, .. } => *status,
        _ => 0,
    };
    tracing::warn!(op = op.id, kind = %op.kind, status, attempts = op.attempts + 1,
        retry_in_s = delay as u64, "server error, retried later: {e}");
    if op.attempts == 0 {
        let path = store
            .node_by_ino(op.ino)?
            .map(|n| store.path_of(&n))
            .transpose()?;
        store.log_activity(
            "sync_retry",
            serde_json::json!({"path": path, "kind": op.kind, "status": status,
                "retry_in_s": delay.round(),
                "reason": "the server answered an error: the change stays queued and is retried"}),
        )?;
    }
    Ok(Outcome::Retry)
}

/// Permanent failure (an answer that cannot succeed by retrying): parked `failed`, logged in
/// the activity (`sync_error`) and counted in the status (`failed_ops`): never silent. The
/// local content stays on the device (pending folder, still readable in the mount).
fn fail_permanently(store: &Store, op: &Op, error: &str) -> Result<()> {
    tracing::error!(op = op.id, kind = %op.kind, "op failed: {error}");
    store.op_error(op.id, "failed", error)?;
    let path = store
        .node_by_ino(op.ino)?
        .map(|n| store.path_of(&n))
        .transpose()?;
    store.log_activity(
        "sync_error",
        serde_json::json!({"path": path, "kind": op.kind, "error": error,
            "reason": "the server refused the change: kept on this device"}),
    )?;
    Ok(())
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
                let verify = (op.sent_at > 0.0)
                    .then(|| store.known_ids_in(&parent, &md5, op.size))
                    .transpose()?;
                store.op_mark_sent(op.id)?;
                Req::UploadNew {
                    id: node.id.clone(),
                    // The parent's drive (it may have moved across drives meanwhile).
                    drive: store.creation_drive(&parent)?,
                    parent,
                    name: node.name.clone(),
                    src,
                    md5,
                    verify,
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
                id: node.id.clone(),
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
                let routes = |z: &Option<Zone>| {
                    z.as_ref()
                        .filter(|z| z.member)
                        .map(|z| z.sharing_id.clone())
                };
                let verify = (op.attempts > 0).then(|| MoveCheck {
                    source_drive: routes(&from),
                    dest_drive: routes(&to),
                    name: node.remote.name.clone(),
                    md5: node.remote.md5.clone(),
                    across: across_instances
                        && from.as_ref().map(|z| &z.instance) != to.as_ref().map(|z| &z.instance),
                });
                return Ok(Prep::Send(Req::DriveMove {
                    source: side(&from)?,
                    id: node.id.clone(),
                    is_dir: node.is_dir(),
                    dest: side(&to)?,
                    dest_dir: parent,
                    dest_zone: to,
                    verify,
                }));
            }
            if store
                .ancestors_by_id(&parent)?
                .iter()
                .any(|a| a.ino == node.ino)
            {
                // Into its own subtree (the server moved the destination under it meanwhile):
                // the planner undoes such a local move (BUG-EDGE-3); never sent.
                return Ok(Prep::Skip(Outcome::Deferred));
            }
            let base = op.base_rev.clone().unwrap_or_else(|| node.rev.clone());
            let drive = drive_of(&node.feed).map(str::to_owned);
            match move_blocker(store, &node, &parent)? {
                Blocker::Free => {}
                Blocker::Wait => return Ok(Prep::Skip(Outcome::Deferred)),
                Blocker::Cycle => {
                    // Names swapped (a→t, b→a, t→b): this item steps aside to a temporary
                    // name in its current server folder; the others then move, and so does it.
                    let rparent = node.remote.parent_id.clone().unwrap_or_default();
                    let name = interim_name(store, &rparent, &node.remote.name, node.ino)?;
                    tracing::info!(id = %node.id, from = %node.remote.name, tmp = %name,
                        "moves form a cycle: temporary name first");
                    return Ok(Prep::Send(Req::Move {
                        drive,
                        id: node.id.clone(),
                        base,
                        name,
                        parent: rparent,
                        interim: true,
                    }));
                }
            }
            Ok(Prep::Send(Req::Move {
                drive,
                id: node.id.clone(),
                base,
                name: node.name.clone(),
                parent,
                interim: false,
            }))
        }
        "meta" => {
            let Some(node) = node else {
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            };
            if node.is_tmp() {
                return Ok(Prep::Skip(Outcome::Deferred)); // created first
            }
            let Some((executable, remote)) = store.executable_override(op.ino)? else {
                store.op_done(op.id)?;
                store.clean_if_synced(op.ino)?;
                return Ok(Prep::Skip(Outcome::Done));
            };
            if executable == remote {
                store.op_done(op.id)?;
                return Ok(Prep::Skip(Outcome::Done));
            }
            let base = op
                .base_rev
                .clone()
                .filter(|b| !b.is_empty())
                .unwrap_or_else(|| node.rev.clone());
            Ok(Prep::Send(Req::Meta {
                drive: drive_of(&node.feed).map(str::to_owned),
                id: node.id.clone(),
                base,
                executable,
            }))
        }
        "trash" => {
            // Either a node trashed locally, or a server id with no row left (rename-over source).
            let (id, drive) = match (&op.remote_id, &node) {
                (Some(rid), _) => (rid.clone(), op.remote_drive.clone()),
                (None, Some(n)) => (n.id.clone(), drive_of(&n.feed).map(str::to_owned)),
                (None, None) => {
                    store.op_done(op.id)?;
                    return Ok(Prep::Skip(Outcome::Done));
                }
            };
            // The server takes nothing for an item of its trash (404): the creations and the
            // contents go first, one whose sending failed and waits for another attempt included.
            if op.remote_id.is_none() && store.unsent_below(op.ino)? {
                return Ok(Prep::Skip(Outcome::Deferred));
            }
            let there = op.remote_id.is_none() && node.as_ref().is_some_and(|n| n.remote.trashed);
            if id.starts_with(TMP_ID_PREFIX) || there {
                store.op_done(op.id)?;
                store.clean_if_synced(op.ino)?;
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
            // An ancestor waiting for its own restore goes first: restoring it brings this
            // item back too, while restoring this item first would make cozy-stack recreate
            // the folder, and the original would come back as « F (2) » (BUG-EDGE-6).
            for a in store.ancestors(&node)? {
                if store.ops_of(a.ino)?.iter().any(|o| o.kind == "restore") {
                    return Ok(Prep::Skip(Outcome::Deferred));
                }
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

/// Whether a move can be sent now (BUG-EDGE-2).
#[derive(Debug, PartialEq, Eq)]
enum Blocker {
    /// The destination name is free on the server (or held by an item that stays: a real
    /// clash, the 409 path renames the local item).
    Free,
    /// Held by an item that is itself being moved away: after it.
    Wait,
    /// The moves form a cycle and this item breaks it (lowest inode of the cycle).
    Cycle,
}

/// True when `n` is waiting to be moved/renamed on the server.
fn moving_away(store: &Store, n: &crate::store::Node) -> Result<bool> {
    Ok(n.local_moved && store.ops_of(n.ino)?.iter().any(|o| o.kind == "move"))
}

/// Follows the chain "my destination is held by X, X's destination is held by Y…" on the
/// server state.
fn move_blocker(store: &Store, node: &crate::store::Node, parent: &str) -> Result<Blocker> {
    let Some(first) = store.remote_occupant(parent, &node.name, node.ino)? else {
        return Ok(Blocker::Free);
    };
    if !moving_away(store, &first)? {
        return Ok(Blocker::Free);
    }
    let mut min_ino = node.ino.min(first.ino);
    let mut cur = first;
    for _ in 0..64 {
        let dest = cur.parent_id.clone().unwrap_or_default();
        match store.remote_occupant(&dest, &cur.name, cur.ino)? {
            Some(next) if next.ino == node.ino => {
                return Ok(if node.ino == min_ino {
                    Blocker::Cycle
                } else {
                    Blocker::Wait
                });
            }
            Some(next) if moving_away(store, &next)? => {
                min_ino = min_ino.min(next.ino);
                cur = next;
            }
            // The end of the chain can move (or will be renamed on a real clash): wait.
            _ => return Ok(Blocker::Wait),
        }
    }
    Ok(Blocker::Free) // too long a chain: send, the 409 path copes
}

/// Free temporary name for the first step of a cycle of moves: "a.twake-swap-12.txt" (the
/// extension is kept, so that the server keeps the same type).
fn interim_name(store: &Store, parent: &str, name: &str, ino: u64) -> Result<String> {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && i < name.len() - 1 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    let mut i = 0;
    loop {
        let suffix = if i == 0 {
            String::new()
        } else {
            format!("-{i}")
        };
        let candidate = format!("{stem}.twake-swap-{ino}{suffix}{ext}");
        if store.remote_occupant(parent, &candidate, ino)?.is_none()
            && store.child(parent, &candidate)?.is_none()
        {
            return Ok(candidate);
        }
        i += 1;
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
    // In a shared drive (P35): kept and tried again, one alert per drive. A deletion is not
    // (the item already came back), nor a move across drives that the server rejected.
    let drive = node
        .as_ref()
        .and_then(|n| drive_of(&n.feed))
        .map(str::to_owned);
    if let Some(sid) = drive.filter(|_| op.kind != "trash") {
        tracing::warn!(op = op.id, kind = %op.kind, "403 in a shared drive: kept, tried again later");
        let first = store.refuse_op(
            op.id,
            &sid,
            &format!("{status}: {body}"),
            now_f() + REFUSED_RETRY_S,
        )?;
        if first {
            let share = store.shares()?.into_iter().find(|s| s.sharing_id == sid);
            store.log_activity(
                "write_refused",
                serde_json::json!({"drive": share.as_ref().map(|s| s.name.clone()),
                    "sharing_id": sid, "read_only": share.map(|s| s.read_only), "path": path,
                    "retry_in_s": REFUSED_RETRY_S,
                    "reason": "the shared drive refuses our changes (read-only?): kept on this \
                               device, tried again every 10 minutes"}),
            )?;
        }
        return Ok(Outcome::Refused);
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
    // The answer is about the item the request was sent for: it goes to the row that stands for
    // that item now. A rename-over made while the request was in flight gave the row the identity
    // of its target: applied to it, the answer would give it that identity back, and the content
    // meant for the target would then be sent over the item (BUG-FUZZ-6).
    let row = store.node_by_id(req.item())?;
    if let Ok(doc) = &res
        && row.is_none()
        && !matches!(req, Req::Trash { .. })
    {
        tracing::info!(op = op.id, kind = %op.kind, id = %doc.id,
            "item deleted or renamed over another while its request was in flight: to the trash");
        store.trash_left_behind(req.item(), doc, req.drive())?;
        return Ok(Outcome::Done);
    }
    let op = &Op {
        ino: row.map_or(op.ino, |n| n.ino),
        ..op.clone()
    };
    match (req, res) {
        // ---------------------------------------------------------------- uploads
        (Req::UploadNew { md5, .. } | Req::UploadUpdate { md5, .. }, Ok(doc)) => {
            if doc.md5sum.as_deref() != Some(md5.as_str()) {
                fail_permanently(store, op, "server md5 differs after upload")?;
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
            if ctx.remove_sent && !store.path_referenced(&op.path)? {
                let _ = std::fs::remove_file(&op.path);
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
            Error::NotFound(_) => {
                // Its folder is gone on the server (trashed since the last pull, or deleted):
                // the next pull shows it and the planner restores or recreates it, then the
                // creation goes (same as a file creation). It used to fail for good, and what
                // was written inside never reached the server (BUG-FUZZ-12).
                store.op_error(op.id, "pending", "404: destination folder not found")?;
                Ok(Outcome::Replan)
            }
            Error::Http {
                status: s @ (403 | 413),
                body,
            } => on_forbidden(store, op, s, &body),
            e => Err(e),
        },
        // ---------------------------------------------------------------- move
        (Req::Move { interim: true, .. }, Ok(doc)) => {
            // First step of a cycle: the op stays queued for the real destination, rebased
            // on the revision we just made.
            store.adopt_remote(op.ino, &doc)?;
            store.transaction(|tx| {
                tx.execute(
                    "UPDATE ops SET base_rev = ?2 WHERE id = ?1",
                    rusqlite::params![op.id, doc.rev],
                )?;
                Ok(())
            })?;
            Ok(Outcome::Replan)
        }
        (Req::Move { interim: true, .. }, Err(e)) => match e {
            Error::Http { status: 409, .. } | Error::Http { status: 412, .. } => {
                store.op_error(op.id, "pending", &e.to_string())?;
                Ok(Outcome::Replan)
            }
            e => Err(e),
        },
        (Req::Move { name, parent, .. }, Ok(doc)) => {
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
            // Renamed or moved again here while this one was being sent (undone, for instance):
            // it had joined the op that is now done.
            if let Some(n) = before
                && (n.name != *name || n.parent_id.as_ref() != Some(parent))
            {
                store.local_move(op.ino, n.parent_id.as_deref().unwrap_or_default(), &n.name)?;
            }
            Ok(Outcome::Done)
        }
        (Req::Move { name, .. }, Err(e)) => match e {
            Error::NotFound(_) => {
                tracing::warn!(name = %name, "move: item or destination not found on the server");
                fail_permanently(
                    store,
                    op,
                    "404: item or destination not found on the server",
                )?;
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
        // ---------------------------------------------------------------- executable bit
        (Req::Meta { executable, .. }, Ok(doc)) => {
            let before = store.node_by_ino(op.ino)?;
            store.op_done(op.id)?;
            store.adopt_remote(op.ino, &doc)?;
            tracing::info!(id = %doc.id, executable, "executable bit sent");
            // Changed again here while this one was being sent.
            if let Some(n) = before.filter(|n| n.executable != *executable) {
                store.set_local_executable(op.ino, n.executable)?;
            }
            Ok(Outcome::Done)
        }
        (Req::Meta { .. }, Err(e)) => match e {
            Error::NotFound(_) => {
                store.op_done(op.id)?; // gone on the server: the planner handles the item
                Ok(Outcome::Done)
            }
            Error::Http { status: 412, body } => on_412(store, op, &body),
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
            tracing::info!(id = %id, "moved to the Twake trash");
            if op.remote_id.is_some() {
                return Ok(Outcome::Done);
            }
            let before = store.node_by_ino(op.ino)?;
            store.adopt_trashed(op.ino, &doc)?;
            log_done(store, "trashed", op.ino, serde_json::json!({}));
            // Put back here while its deletion was being sent.
            if let Some(n) = before.filter(|n| !n.trashed) {
                store.local_restore(op.ino, n.parent_id.as_deref().unwrap_or_default(), &n.name)?;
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
            // The place shown until now (last synced name and folder, set by the planner) was
            // only a stand-in: the item is where the server restored it. A local rename or
            // move made meanwhile keeps its op and its override (BUG-FUZZ-11: renamed on the
            // server before being trashed, the computer kept the old name, said up to date).
            store.drop_overrides_without_move(op.ino)?;
            // The pending changes now apply to the restored revision.
            store.transaction(|tx| {
                tx.execute(
                    "UPDATE ops SET base_rev = ?2, attempts = 0 WHERE ino = ?1 AND state = 'pending' AND base_rev IS NOT NULL",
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

    /// BUG-FUZZ-9 (fuzz, seed 31): a creation the server made but whose answer never came back
    /// (lost, cut, service killed), renamed locally before it is sent again: the file already
    /// on the server is adopted (then renamed by a move), not created a second time.
    #[test]
    fn creation_whose_answer_was_lost_is_adopted_not_sent_twice() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let created = Arc::new(AtomicUsize::new(0));
        let c2 = created.clone();
        let (base, log) = testserver::start(Arc::new(move |req| {
            let md5 = md5_base64(b"hello");
            match (req.method.as_str(), req.target.as_str()) {
                ("POST", t) if t.starts_with("/files/io.cozy.files.root-dir?") => {
                    c2.fetch_add(1, SeqCst); // created on the server...
                    (502, br#"{"errors":[{"status":"502"}]}"#.to_vec()) // ...answer lost
                }
                ("GET", t) if t.starts_with("/files/io.cozy.files.root-dir") => {
                    let items = if c2.load(SeqCst) > 0 {
                        format!(
                            r#"{{"type":"io.cozy.files","id":"srv1","meta":{{"rev":"1-s"}},"attributes":{{"type":"file","name":"n.txt","dir_id":"io.cozy.files.root-dir","size":"5","md5sum":"{md5}"}}}}"#
                        )
                    } else {
                        String::new()
                    };
                    (
                        200,
                        format!(
                            r#"{{"data":{{"type":"io.cozy.files","id":"io.cozy.files.root-dir","attributes":{{"type":"directory"}}}},"included":[{items}]}}"#
                        )
                        .into_bytes(),
                    )
                }
                ("PATCH", "/files/srv1") => (200, file_json("srv1", "2-s", "x.txt", 5, &md5)),
                (m, t) => panic!("unexpected {m} {t}"),
            }
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-lost-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = Ctx::default();
        let n = s.create_local_file(crate::ROOT_DIR_ID, "n.txt").unwrap();
        let p1 = dir.join("1");
        std::fs::write(&p1, b"hello").unwrap();
        s.set_local_content(n.ino, 5, &md5_base64(b"hello"))
            .unwrap();
        s.enqueue_upload(n.ino, None, p1.to_str().unwrap(), &md5_base64(b"hello"), 5)
            .unwrap();
        run_pending(&c, &mut s, &ctx).unwrap();
        assert_eq!(created.load(SeqCst), 1);
        // Renamed before the creation is sent again.
        s.local_move(n.ino, crate::ROOT_DIR_ID, "x.txt").unwrap();
        for op in s.ops(true).unwrap() {
            s.op_hold(op.id, 0.0).unwrap();
        }
        run_pending(&c, &mut s, &ctx).unwrap();
        run_pending(&c, &mut s, &ctx).unwrap();
        assert_eq!(
            created.load(SeqCst),
            1,
            "not created twice: {:?}",
            log.lock().unwrap()
        );
        let node = s.node_by_ino(n.ino).unwrap().unwrap();
        assert_eq!((node.id.as_str(), node.name.as_str()), ("srv1", "x.txt"));
        assert_eq!(node.remote.name, "x.txt", "renamed on the server");
        assert!(
            s.ops(true).unwrap().is_empty(),
            "{:?}",
            s.ops(true).unwrap()
        );
        std::fs::remove_dir_all(dir).ok();
    }

    /// BUG-FUZZ-9, as seen on a real server: the feed brings the lost creation (same name, same
    /// content) before it is sent again. It used to be taken for someone else's file: the local
    /// item was renamed « (conflit …) » and sent as a second copy. Now the queue adopts it.
    #[test]
    fn lost_creation_brought_by_the_feed_is_adopted_not_renamed() {
        use crate::store::tests::{file_md5, page};
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let md5 = md5_base64(b"abc");
        let posts = Arc::new(AtomicUsize::new(0));
        let (p2, m2) = (posts.clone(), md5.clone());
        let (base, log) = testserver::start(Arc::new(move |req| {
            match (req.method.as_str(), req.target.as_str()) {
                ("POST", t) if t.starts_with("/files/io.cozy.files.root-dir?") => {
                    p2.fetch_add(1, SeqCst);
                    (502, br#"{"errors":[{"status":"502"}]}"#.to_vec())
                }
                ("GET", t) if t.starts_with("/files/io.cozy.files.root-dir") => (
                    200,
                    format!(
                        r#"{{"data":{{"type":"io.cozy.files","id":"io.cozy.files.root-dir","attributes":{{"type":"directory"}}}},"included":[{{"type":"io.cozy.files","id":"srv1","meta":{{"rev":"1-s"}},"attributes":{{"type":"file","name":"n.txt","dir_id":"io.cozy.files.root-dir","size":"3","md5sum":"{m2}"}}}}]}}"#
                    )
                    .into_bytes(),
                ),
                (m, t) => panic!("unexpected {m} {t}"),
            }
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-lostfeed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = Ctx::default();
        let n = s.create_local_file(crate::ROOT_DIR_ID, "n.txt").unwrap();
        let p1 = dir.join("1");
        std::fs::write(&p1, b"abc").unwrap();
        s.set_local_content(n.ino, 3, &md5).unwrap();
        s.enqueue_upload(n.ino, None, p1.to_str().unwrap(), &md5, 3)
            .unwrap();
        run_pending(&c, &mut s, &ctx).unwrap();
        // The feed brings the file the server made.
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"9-a","results":[{}]}}"#,
                file_md5("srv1", "1-s", crate::ROOT_DIR_ID, "n.txt", "9-a", &md5)
            )),
        )
        .unwrap();
        let (st, _) = s.plan("C").unwrap();
        assert_eq!(st.name_clashes, 0, "not taken for someone else's file");
        for op in s.ops(true).unwrap() {
            s.op_hold(op.id, 0.0).unwrap();
        }
        run_pending(&c, &mut s, &ctx).unwrap();
        assert_eq!(
            posts.load(SeqCst),
            1,
            "not created twice: {:?}",
            log.lock().unwrap()
        );
        let node = s.node_by_ino(n.ino).unwrap().unwrap();
        assert_eq!((node.id.as_str(), node.name.as_str()), ("srv1", "n.txt"));
        assert_eq!(
            s.resolve("/n.txt").unwrap().map(|r| r.ino),
            Some(n.ino),
            "one row"
        );
        assert!(
            s.ops(true).unwrap().is_empty(),
            "{:?}",
            s.ops(true).unwrap()
        );
        std::fs::remove_dir_all(dir).ok();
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

    /// A member drive "S1" of alice (sub-folder dsub) next to the personal tree of `initial`.
    fn with_member_drive(s: &mut Store, read_only: bool) {
        use crate::store::Share;
        use crate::store::tests::{dir as dir_change, file, initial, page};
        initial(s);
        s.upsert_share(&Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "Drive Équipe".into(),
            read_only,
            owner: Some("Alice".into()),
            instance: Some("https://alice.example".into()),
        })
        .unwrap();
        s.ensure_drive_root("S1", "droot", "Drive Équipe").unwrap();
        let p = page(&format!(
            r#"{{"last_seq":"2-d","pending":0,"results":[{},{}]}}"#,
            dir_change("dsub", "1-s", "droot", "Sub", "/Sub", "1-d"),
            file("dfile", "1-x", "dsub", "plan.txt", "2-d"),
        ));
        s.apply_page("drive:S1", &p).unwrap();
    }

    /// What is deleted in a shared drive goes to the trash of its owner: `conflicts.list` says whose.
    #[test]
    fn an_item_of_a_shared_drive_tells_its_owner() {
        let mut s = Store::open_in_memory().unwrap();
        with_member_drive(&mut s, false);
        let owner = |id: &str| {
            let n = s.node_by_id(id).unwrap().unwrap();
            s.shared_drive_of(&n).unwrap().map(|d| d.owner)
        };
        assert_eq!(owner("dfile"), Some(Some("Alice".into())));
        assert_eq!(owner("f1"), None, "in our own Drive");
    }

    /// P35 (EDGE-SD-08): writes refused by a shared drive (403) are kept, `refused`, tried
    /// again later, with one `write_refused` alert per drive (not per change); elsewhere a
    /// 403 stays a `failed` op.
    #[test]
    fn writes_refused_by_a_drive_are_kept_and_retried() {
        let (base, log) = testserver::start(Arc::new(|_req| {
            (403, br#"{"errors":[{"status":"403"}]}"#.to_vec())
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        with_member_drive(&mut s, false);
        let dir = std::env::temp_dir().join(format!("tdesk-refused-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let w = dir.join("w");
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
        let n = s.create_local_file("dsub", "nouveau.txt").unwrap();
        let w2 = dir.join("w2");
        std::fs::write(&w2, b"new").unwrap();
        s.enqueue_upload(n.ino, None, w2.to_str().unwrap(), &md5_base64(b"new"), 3)
            .unwrap();
        let r = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((r.refused, r.failed), (2, 0));
        assert_eq!((s.refused_ops().unwrap(), s.pending_ops().unwrap()), (2, 0));
        let alerts: Vec<_> = s
            .activity_recent(10)
            .unwrap()
            .into_iter()
            .filter(|a| a.kind == "write_refused")
            .collect();
        assert_eq!(alerts.len(), 1, "one alert per drive");
        assert_eq!(alerts[0].data["drive"], "Drive Équipe");
        // Not tried again before their time…
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().refused, 0);
        assert_eq!(log.lock().unwrap().len(), 2);
        assert!(
            s.next_held_op().unwrap().unwrap() > now_f() + 500.0,
            "in 10 min"
        );
        // … unless asked (« Envoyer maintenant », drive writable again): refused again,
        // still no second alert.
        s.requeue_refused(Some("S1")).unwrap();
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().refused, 2);
        assert_eq!(
            s.activity_recent(20)
                .unwrap()
                .iter()
                .filter(|a| a.kind == "write_refused")
                .count(),
            1
        );
        // A new save of a refused file waits with it (not sent at once).
        s.enqueue_upload(
            f.ino,
            Some("1-x"),
            w.to_str().unwrap(),
            &md5_base64(b"mine"),
            4,
        )
        .unwrap();
        assert_eq!(s.refused_ops().unwrap(), 2);
        std::fs::remove_dir_all(dir).ok();
    }

    /// Name given to the replaced server version in the tests below.
    const ASIDE: &str = "a (version écartée 2026-12-14).txt";

    /// Our content of `id`, queued over a server version that is to be set aside first (conflict
    /// resolved with ours).
    fn upload_over(s: &mut Store, id: &str, dir: &std::path::Path) -> Op {
        std::fs::create_dir_all(dir).unwrap();
        let p = dir.join("mine");
        std::fs::write(&p, b"mine").unwrap();
        let md5 = md5_base64(b"mine");
        let n = s.node_by_id(id).unwrap().unwrap();
        s.set_local_content(n.ino, 4, &md5).unwrap();
        s.enqueue_upload(n.ino, Some(&n.rev), p.to_str().unwrap(), &md5, 4)
            .unwrap();
        s.mark_set_aside(n.ino, ASIDE).unwrap();
        s.pending_upload(n.ino).unwrap().unwrap()
    }

    /// A server that copies, trashes and replaces files, after `statuses` for the first requests
    /// (0: answer lost, 200: normal answer). Returns the requests: method, target, If-Match.
    fn aside_server(statuses: &[u16]) -> (Client, Arc<Mutex<Vec<String>>>) {
        let statuses = statuses.to_vec();
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen2 = seen.clone();
        let (base, _) = testserver::start(Arc::new(move |req| {
            let mut seen = seen2.lock().unwrap();
            let rev = req.header("if-match").unwrap_or("");
            let line = format!("{} {} {rev}", req.method, req.target);
            seen.push(line.trim_end().to_owned());
            if let Some(&status) = statuses.get(seen.len() - 1).filter(|s| **s != 200) {
                return (status, br#"{"errors":[{}]}"#.to_vec());
            }
            let md5 = req.header("content-md5").unwrap_or("x");
            let answer = |id: &str| file_json(id, "2-n", "n.txt", req.body.len(), md5);
            match req.method.as_str() {
                "POST" => (201, answer("copy")),
                "DELETE" => (200, answer("copy")),
                _ => (200, answer(req.target.rsplit('/').next().unwrap())),
            }
        }));
        (client(base), seen)
    }

    /// Conflict resolved with our version: the server version we replace is copied, and the copy
    /// trashed, before the upload. The version history may not keep it: cozy-stack drops a version
    /// replaced less than 15 minutes after the last one it kept.
    #[test]
    fn replaced_version_is_set_aside_before_the_upload() {
        for (id, rev, routes) in [
            ("f1", "1-f", "/files"),
            ("dfile", "1-x", "/sharings/drives/S1"),
        ] {
            let (c, seen) = aside_server(&[]);
            let mut s = Store::open_in_memory().unwrap();
            with_member_drive(&mut s, false);
            // A file of ours with the name and the content of the copy, not sent yet, is not it.
            let n = s.node_by_id(id).unwrap().unwrap();
            let own = s.create_local_file(&n.parent_id.unwrap(), ASIDE).unwrap();
            s.set_local_content(own.ino, n.size, &n.md5.unwrap())
                .unwrap();
            let dir = std::env::temp_dir().join(format!("twake-aside-{}", std::process::id()));
            upload_over(&mut s, id, &dir);
            let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
            assert_eq!((st.done, s.ops(false).unwrap().len()), (1, 0));
            assert_eq!(
                *seen.lock().unwrap(),
                [
                    format!(
                        "POST {routes}/{id}/copy?Name=a+%28version+%C3%A9cart%C3%A9e+2026-12-14%29.txt"
                    ),
                    format!("DELETE {routes}/copy"),
                    format!("PUT {routes}/{id} {rev}"),
                ]
            );
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// Nothing is sent as long as the replaced version is not safe. The copy made by an attempt
    /// whose answer was lost is found next to the file, not made twice, even after a new save.
    /// Once done, it is not done again, and the failures before it do not count for the upload.
    #[test]
    fn upload_waits_for_the_replaced_version_to_be_set_aside() {
        let (c, seen) = aside_server(&[0, 503, 503, 200, 412]);
        let mut s = Store::open_in_memory().unwrap();
        crate::store::tests::initial(&mut s);
        let dir = std::env::temp_dir().join(format!("twake-aside-wait-{}", std::process::id()));
        let op = upload_over(&mut s, "f1", &dir);
        let run = |s: &mut Store| {
            s.op_hold(op.id, 0.0).unwrap();
            run_pending(&c, s, &Ctx::default())
        };
        assert!(run(&mut s).unwrap_err().is_network());
        let copy = crate::store::tests::file("copy", "1-c", "d1", ASIDE, "9-a");
        let pulled = format!(r#"{{"last_seq":"9-a","results":[{copy}]}}"#);
        s.apply_page("personal", &crate::store::tests::page(&pulled))
            .unwrap();
        s.enqueue_upload(op.ino, None, &op.path, &op.md5, op.size)
            .unwrap();
        assert_eq!(run(&mut s).unwrap().retrying, 1);
        assert_eq!(run(&mut s).unwrap().retrying, 1);
        assert_eq!(run(&mut s).unwrap().replan, 1);
        assert_eq!(run(&mut s).unwrap().done, 1);
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("POST /files/f1/copy?"), "{}", seen[0]);
        assert_eq!(
            seen[1..],
            [
                "DELETE /files/copy",
                "DELETE /files/copy",
                "DELETE /files/copy",
                "PUT /files/f1 1-f",
                "PUT /files/f1 1-f"
            ]
        );
        std::fs::remove_dir_all(dir).ok();
    }

    /// The replaced version cannot be copied (rights, quota…): the upload does not leave, it waits
    /// or fails as if it had been refused itself, and the version is still to set aside.
    #[test]
    fn upload_stays_when_the_replaced_version_cannot_be_set_aside() {
        for (status, id, state) in [
            (403, "f1", "failed"),
            (403, "dfile", "refused"),
            (413, "f1", "pending"),
            (422, "f1", "failed"),
        ] {
            let (c, seen) = aside_server(&[status]);
            let mut s = Store::open_in_memory().unwrap();
            with_member_drive(&mut s, false);
            let dir = std::env::temp_dir().join(format!("twake-aside-no-{}", std::process::id()));
            let op = upload_over(&mut s, id, &dir);
            assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 0);
            assert_eq!(seen.lock().unwrap().len(), 1, "{status}: only the copy");
            assert_eq!(s.ops(false).unwrap()[0].state, state, "{status}");
            // Saved again, the rights or the room back.
            s.enqueue_upload(op.ino, None, &op.path, &op.md5, op.size)
                .unwrap();
            s.requeue_refused(None).unwrap();
            assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
            assert_eq!(seen.lock().unwrap().len(), 4, "{status}: copied first");
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// 404 on the copy: the file is gone from its folder, or the server does not know this route.
    /// The upload leaves and finds it out; the version is still to set aside if the file is back.
    #[test]
    fn upload_leaves_when_the_server_finds_nothing_to_copy() {
        let (c, seen) = aside_server(&[404, 412]);
        let mut s = Store::open_in_memory().unwrap();
        crate::store::tests::initial(&mut s);
        let dir = std::env::temp_dir().join(format!("twake-aside-404-{}", std::process::id()));
        upload_over(&mut s, "f1", &dir);
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().replan, 1);
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        let seen = seen.lock().unwrap();
        let methods: Vec<_> = seen.iter().map(|r| r.split(' ').next().unwrap()).collect();
        assert_eq!(methods, ["POST", "PUT", "POST", "DELETE", "PUT"]);
        std::fs::remove_dir_all(dir).ok();
    }

    /// H5 (EDGE-SD-06): a move into a drive of another instance whose answer was lost is not
    /// sent again when the copy is already at the destination and the source is gone: the
    /// copy is adopted (no duplicate, no « refused »).
    #[test]
    fn retried_cross_instance_move_adopts_the_copy_already_made() {
        let (base, log) = testserver::start(Arc::new(|req| {
            match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/files/f1") => (404, br#"{"errors":[{"status":"404"}]}"#.to_vec()),
                ("GET", t) if t.starts_with("/sharings/drives/S1/dsub") => (
                    200,
                    br#"{"data":{"type":"io.cozy.files","id":"dsub","attributes":{"type":"directory"}},
                      "included":[{"type":"io.cozy.files","id":"other","meta":{"rev":"1-o"},
                        "attributes":{"type":"file","name":"a.txt","dir_id":"dsub","size":"3","md5sum":"zzz"}},
                      {"type":"io.cozy.files","id":"copy1","meta":{"rev":"1-c"},
                        "attributes":{"type":"file","name":"a (2).txt","dir_id":"dsub","size":"3","md5sum":"x"}}]}"#
                        .to_vec(),
                ),
                (m, t) => panic!("unexpected {m} {t}"),
            }
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        with_member_drive(&mut s, false);
        let f = s.node_by_id("f1").unwrap().unwrap();
        s.local_move(f.ino, "dsub", "a.txt").unwrap();
        // First attempt: no answer (the connection was cut after the server did the move).
        let op = s.ops(true).unwrap()[0].clone();
        s.op_error(op.id, "pending", "network: connection reset")
            .unwrap();
        // Meanwhile the personal feed reports the source as destroyed.
        s.apply_page(
            "personal",
            &crate::store::tests::page(
                r#"{"last_seq":"9-a","pending":0,"results":[{"id":"f1","seq":"9-a","deleted":true}]}"#,
            ),
        )
        .unwrap();
        let (plan, _) = s.plan("Bob").unwrap();
        assert_eq!(
            plan.restores, 0,
            "no restore of the source (would duplicate)"
        );
        let r = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((r.done, r.failed), (1, 0), "{r:?}");
        let n = s.node_by_ino(f.ino).unwrap().unwrap();
        assert_eq!((n.id.as_str(), n.feed.as_str()), ("copy1", "drive:S1"));
        assert!(
            !log.lock()
                .unwrap()
                .iter()
                .any(|t| t.contains("/sharings/drives/move"))
        );
        // The server's name (« a (2).txt ») differs from ours: a rename follows.
        assert_eq!(s.ops(true).unwrap()[0].kind, "move");
        assert!(super::same_or_suffixed("a (2).txt", "a.txt", false));
        assert!(!super::same_or_suffixed("a (x).txt", "a.txt", false));
        assert!(super::same_or_suffixed(
            "Dossier.v2 (3)",
            "Dossier.v2",
            true
        ));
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

    /// BUG-EDGE-8 (EDGE-TR-02, 1 000 files written in a new folder): a file created by the
    /// file system with its folder's temporary id, read just before the engine replaced it
    /// by the server id, is uploaded into the folder. Before the fix its row kept the former
    /// id: the upload was deferred forever ("parent not created yet"), `pending_ops` stuck.
    #[test]
    fn file_created_while_its_folder_is_being_created_is_uploaded() {
        let (base, log) = testserver::start(Arc::new(|req| {
            if req.target.contains("Type=directory") {
                return (
                    201,
                    br#"{"data":{"type":"io.cozy.files","id":"srvd","meta":{"rev":"1-d"},
                      "attributes":{"type":"directory","name":"beaucoup","dir_id":"io.cozy.files.root-dir"}}}"#
                        .to_vec(),
                );
            }
            let md5 = req.header("content-md5").unwrap_or("").to_owned();
            let json = String::from_utf8(file_json("srvf", "1-f", "f0917.txt", 12, &md5))
                .unwrap()
                .replace("io.cozy.files.root-dir", "srvd");
            (201, json.into_bytes())
        }));
        let c = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-alias-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("t.db");
        let mut engine = Store::open(&db).unwrap();
        let mut fs = Store::open(&db).unwrap();
        let d = fs.create_local_dir(crate::ROOT_DIR_ID, "beaucoup").unwrap();
        // The file system reads the folder (temporary id)…
        let stale = fs.node_by_ino(d.ino).unwrap().unwrap().id;
        // …the engine creates the folder on the server meanwhile…
        assert_eq!(
            run_pending(&c, &mut engine, &Ctx::default()).unwrap().done,
            1
        );
        // …then the file is created and queued with the id read before.
        let n = fs.create_local_file(&stale, "f0917.txt").unwrap();
        let p = dir.join("1");
        std::fs::write(&p, b"fichier 917\n").unwrap();
        let md5 = md5_base64(b"fichier 917\n");
        fs.set_local_content(n.ino, 12, &md5).unwrap();
        fs.enqueue_upload(n.ino, None, p.to_str().unwrap(), &md5, 12)
            .unwrap();
        let st = run_pending(&c, &mut engine, &Ctx::default()).unwrap();
        assert_eq!((st.done, st.deferred), (1, 0), "{st:?}");
        assert_eq!(engine.pending_ops().unwrap(), 0);
        let log = log.lock().unwrap();
        assert!(
            log[1].starts_with("POST /files/srvd?Type=file&Name=f0917.txt"),
            "{log:?}"
        );
        drop((engine, fs));
        std::fs::remove_dir_all(dir).ok();
    }

    /// BUG-FUZZ-6 (fuzz, seed 23899): a rename-over made while the move of its source is in
    /// flight. The answer to the move is not applied to the row, which now carries the target's
    /// identity: it took back the moved item's identity, and the content meant for the target
    /// was then sent over that item, erasing another computer's version of it.
    #[test]
    fn answer_for_an_item_replaced_meanwhile_is_not_applied_to_its_row() {
        use crate::store::tests::{file, initial, page};
        let dir = std::env::temp_dir().join(format!("twake-ops-replaced-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("t.db");
        let mut engine = Store::open(&db).unwrap();
        initial(&mut engine);
        engine
            .apply_page(
                "personal",
                &page(&format!(
                    r#"{{"last_seq":"6-a","results":[{}]}}"#,
                    file("f2", "1-g", "d1", "b.txt", "6-a")
                )),
            )
            .unwrap();
        let (x, y) = (
            engine.node_by_id("f1").unwrap().unwrap().ino,
            engine.node_by_id("f2").unwrap().unwrap().ino,
        );
        engine.local_move(y, "d1", "c.txt").unwrap();
        let content = dir.join("c");
        std::fs::write(&content, b"old").unwrap();
        let (db2, cp) = (db.clone(), content.to_string_lossy().into_owned());
        let (base, log) = testserver::start(Arc::new(move |req| {
            if req.method == "DELETE" {
                assert_eq!(req.header("If-Match"), Some("2-g"), "as the move left it");
                return (200, file_json("f2", "3-g", "c.txt", 3, "x"));
            }
            // The file system replaces a.txt with c.txt while the move is in flight.
            let mut fs = Store::open(&db2).unwrap();
            fs.replace_target(y, x, Some((cp.as_str(), "m-old", 3)))
                .unwrap();
            (200, file_json("f2", "2-g", "c.txt", 3, "x"))
        }));
        run_pending(&client(base), &mut engine, &Ctx::default()).unwrap();
        assert_eq!(
            *log.lock().unwrap(),
            ["PATCH /files/f2", "DELETE /files/f2"]
        );
        let n = engine.node_by_ino(y).unwrap().unwrap();
        assert_eq!(n.id, "f1", "the row keeps the target's identity");
        let up = engine
            .pending_upload(y)
            .unwrap()
            .expect("new version of the target");
        assert_eq!(up.base_rev.as_deref(), Some("1-f"), "based on the target");
        drop(engine);
        std::fs::remove_dir_all(dir).ok();
    }

    /// The files of the tests in a store on disk: the file system changes it on its own connection
    /// while the server answers.
    fn on_disk(test: &str) -> (std::path::PathBuf, std::path::PathBuf, Store) {
        let dir = std::env::temp_dir().join(format!("twake-ops-{test}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("t.db");
        let mut s = Store::open(&db).unwrap();
        crate::store::tests::initial(&mut s);
        (dir, db, s)
    }

    /// The file `ino` is saved with this text, to send.
    fn save(s: &mut Store, dir: &std::path::Path, ino: u64, text: &str) {
        let path = dir.join(text);
        std::fs::write(&path, text).unwrap();
        let (md5, size) = (md5_base64(text.as_bytes()), text.len() as u64);
        s.set_local_content(ino, size, &md5).unwrap();
        s.enqueue_upload(ino, None, path.to_str().unwrap(), &md5, size)
            .unwrap();
    }

    /// A new file of /Docs, as an application writes one before it renames it over another.
    fn written_next_to_it(s: &mut Store, dir: &std::path::Path, name: &str, text: &str) -> u64 {
        let ino = s.create_local_file("d1", name).unwrap().ino;
        save(s, dir, ino, text);
        ino
    }

    /// Answer of the server for a file of /Docs.
    fn in_docs(id: &str, rev: &str, name: &str, text: &str) -> Vec<u8> {
        let json = file_json(id, rev, name, text.len(), &md5_base64(text.as_bytes()));
        String::from_utf8(json)
            .unwrap()
            .replace(crate::ROOT_DIR_ID, "d1")
            .into_bytes()
    }

    /// The rename-over is made while the new file is being created on the server: a new version of
    /// the target all the same, and what was just created goes to the trash.
    #[test]
    fn a_new_file_renamed_over_another_while_it_is_being_created() {
        let (dir, db, mut engine) = on_disk("creating");
        let x = engine.node_by_id("f1").unwrap().unwrap().ino;
        let y = written_next_to_it(&mut engine, &dir, "a.tmp", "new");
        let (base, log) = testserver::start(Arc::new(move |req| {
            match (req.method.as_str(), req.target.as_str()) {
                ("POST", t) if t.starts_with("/files/d1?") => {
                    let mut fs = Store::open(&db).unwrap();
                    fs.replace_target(y, x, None).unwrap();
                    (201, in_docs("n1", "1-n", "a.tmp", "new"))
                }
                ("DELETE", "/files/n1") => (200, in_docs("n1", "2-n", "a.tmp", "new")),
                ("PUT", "/files/f1") => (200, in_docs("f1", "2-f", "a.txt", "new")),
                (m, t) => panic!("unexpected {m} {t}"),
            }
        }));
        let c = client(base);
        run_pending(&c, &mut engine, &Ctx::default()).unwrap();
        run_pending(&c, &mut engine, &Ctx::default()).unwrap();
        let n = engine.node_by_ino(y).unwrap().unwrap();
        assert_eq!((&*n.id, &*n.name, &*n.rev), ("f1", "a.txt", "2-f"));
        let log = log.lock().unwrap();
        assert!(log.iter().any(|l| l == "DELETE /files/n1"), "{log:?}");
        assert!(engine.ops(true).unwrap().is_empty(), "{log:?}");
        drop(engine);
        std::fs::remove_dir_all(dir).ok();
    }

    /// Saved a second time, again by a rename-over, while the first version is being sent: the second
    /// one follows the first. The answer to the first went to nobody, and the two versions of the user
    /// were in conflict.
    #[test]
    fn saved_again_by_a_rename_over_while_the_first_version_is_being_sent() {
        let (dir, db, mut engine) = on_disk("saved-again");
        let x = engine.node_by_id("f1").unwrap().unwrap().ino;
        let y = written_next_to_it(&mut engine, &dir, "a1.tmp", "one");
        engine.replace_target(y, x, None).unwrap();
        let (base, log) = {
            let (db, dir) = (db.clone(), dir.clone());
            testserver::start(Arc::new(move |req| match req.header("If-Match") {
                Some("1-f") => {
                    let mut fs = Store::open(&db).unwrap();
                    let z = written_next_to_it(&mut fs, &dir, "a2.tmp", "two");
                    fs.replace_target(z, y, None).unwrap();
                    (200, in_docs("f1", "2-f", "a.txt", "one"))
                }
                Some("2-f") => (200, in_docs("f1", "3-f", "a.txt", "two")),
                other => panic!("unexpected {} {} {other:?}", req.method, req.target),
            }))
        };
        let c = client(base);
        run_pending(&c, &mut engine, &Ctx::default()).unwrap();
        let n = engine.node_by_id("f1").unwrap().unwrap();
        assert_eq!((&*n.rev, n.local_content), ("2-f", true), "still to send");
        let up = engine.pending_upload(n.ino).unwrap().unwrap();
        assert_eq!(up.base_rev.as_deref(), Some("2-f"));
        run_pending(&c, &mut engine, &Ctx::default()).unwrap();
        let n = engine.node_by_id("f1").unwrap().unwrap();
        assert_eq!((&*n.rev, n.local_content), ("3-f", false));
        assert_eq!(log.lock().unwrap().len(), 2);
        assert!(engine.ops(true).unwrap().is_empty());
        drop(engine);
        std::fs::remove_dir_all(dir).ok();
    }

    /// A new file saved again while its first version is being sent, in place or by a rename-over:
    /// the second one follows, to the same item. The file showed its first version again meanwhile,
    /// or was sent as another item.
    #[test]
    fn a_new_file_saved_again_while_it_is_being_created() {
        type Save = fn(&mut Store, &std::path::Path, u64);
        let cases: [Save; 2] = [
            |s, dir, ino| save(s, dir, ino, "second"),
            |s, dir, ino| {
                let tmp = written_next_to_it(s, dir, "n.tmp", "second");
                s.replace_target(tmp, ino, None).unwrap();
            },
        ];
        for (case, again) in cases.into_iter().enumerate() {
            let (dir, db, mut engine) = on_disk(&format!("new-again-{case}"));
            let ino = written_next_to_it(&mut engine, &dir, "n.txt", "one");
            let (base, log) = {
                let dir = dir.clone();
                testserver::start(Arc::new(move |req| match req.header("If-Match") {
                    None => {
                        again(&mut Store::open(&db).unwrap(), &dir, ino);
                        (201, in_docs("n1", "1-n", "n.txt", "one"))
                    }
                    Some("1-n") => (200, in_docs("n1", "2-n", "n.txt", "second")),
                    other => panic!("unexpected {} {} {other:?}", req.method, req.target),
                }))
            };
            let c = client(base);
            for (rev, to_send) in [("1-n", true), ("2-n", false)] {
                run_pending(&c, &mut engine, &Ctx::default()).unwrap();
                let n = engine.node_by_id("n1").unwrap().unwrap();
                assert_eq!((&*n.rev, n.local_content), (rev, to_send), "case {case}");
                assert_eq!((&*n.name, n.size), ("n.txt", 6), "case {case}");
                assert_eq!(n.md5, Some(md5_base64(b"second")), "case {case}");
            }
            assert_eq!(log.lock().unwrap().len(), 2, "case {case}");
            assert!(engine.ops(false).unwrap().is_empty(), "case {case}");
            drop(engine);
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// An item deleted here while it is being created on the server goes to the trash there. It was
    /// an error in the activity, and the item came back with the next pull.
    #[test]
    fn an_item_deleted_while_it_is_being_created_goes_to_the_trash() {
        for folder in [false, true] {
            let (dir, db, mut engine) = on_disk(&format!("deleted-new-{folder}"));
            let ino = if folder {
                engine.create_local_dir("d1", "new").unwrap().ino
            } else {
                written_next_to_it(&mut engine, &dir, "new", "one")
            };
            let (base, log) = testserver::start(Arc::new(move |req| {
                if req.method == "DELETE" {
                    assert_eq!(req.header("If-Match"), Some("1-n"));
                    return (200, in_docs("n1", "2-n", "new", "one"));
                }
                let mut fs = Store::open(&db).unwrap();
                fs.local_trash(ino, 0.0, false).unwrap();
                (201, in_docs("n1", "1-n", "new", "one"))
            }));
            let st = run_pending(&client(base), &mut engine, &Ctx::default()).unwrap();
            assert_eq!((st.done, st.failed), (2, 0), "folder: {folder}");
            assert_eq!(log.lock().unwrap()[1], "DELETE /files/n1");
            assert!(engine.ops(false).unwrap().is_empty(), "folder: {folder}");
            assert!(engine.node_by_id("n1").unwrap().is_none());
            drop(engine);
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// A file renamed, then replaced by a new one while the server refuses that name (taken): the
    /// file that stands for it now gets the conflict suffix. The rename was dropped, unseen.
    #[test]
    fn a_name_taken_on_the_server_after_a_rename_over_gets_a_suffix() {
        let (dir, db, mut engine) = on_disk("taken");
        let x = engine.node_by_id("f1").unwrap().unwrap().ino;
        engine.local_move(x, "d1", "b.txt").unwrap();
        let (base, _log) = {
            let dir = dir.clone();
            testserver::start(Arc::new(move |_| {
                let mut fs = Store::open(&db).unwrap();
                let y = written_next_to_it(&mut fs, &dir, "b.tmp", "new");
                fs.replace_target(y, x, None).unwrap();
                (409, b"{}".to_vec())
            }))
        };
        run_pending(&client(base), &mut engine, &Ctx::default()).unwrap();
        let n = engine.node_by_id("f1").unwrap().unwrap();
        assert!(
            n.name.starts_with("b (") && n.name.ends_with(".txt"),
            "{n:?}"
        );
        let ops = engine.ops(true).unwrap();
        let ops: Vec<_> = ops.iter().map(|o| (&*o.kind, o.ino)).collect();
        assert_eq!(ops, [("move", n.ino), ("upload", n.ino)]);
        drop(engine);
        std::fs::remove_dir_all(dir).ok();
    }

    /// In a shared drive of somebody else, the file renamed over another is trashed where it is: on
    /// that drive. Asked for in the personal one (404, taken for done), it stayed there for everybody.
    #[test]
    fn a_file_renamed_over_another_in_a_shared_drive_is_trashed_there() {
        use crate::store::Share;
        use crate::store::tests::{file, initial, page};
        let (base, log) = testserver::start(Arc::new(|req| {
            match (req.method.as_str(), req.target.as_str()) {
                ("DELETE", "/sharings/drives/S1/f9") => {
                    (200, file_json("f9", "2-n", "b.txt", 3, "x"))
                }
                ("PUT", "/sharings/drives/S1/f8") => {
                    (200, file_json("f8", "2-f", "a.txt", 3, &md5_base64(b"new")))
                }
                _ => (404, b"{}".to_vec()),
            }
        }));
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
        s.apply_page(
            "drive:S1",
            &page(&format!(
                r#"{{"last_seq":"2-d","pending":0,"results":[{},{}]}}"#,
                file("f8", "1-f", "droot", "a.txt", "1-d"),
                file("f9", "1-n", "droot", "b.txt", "2-d"),
            )),
        )
        .unwrap();
        let ino = |s: &Store, id: &str| s.node_by_id(id).unwrap().unwrap().ino;
        let dir = std::env::temp_dir().join(format!("twake-ops-over-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("b.txt");
        std::fs::write(&path, b"new").unwrap();
        let content = (path.to_str().unwrap(), &*md5_base64(b"new"), 3);
        let (src, dst) = (ino(&s, "f9"), ino(&s, "f8"));
        s.replace_target(src, dst, Some(content)).unwrap();
        run_pending(&client(base), &mut s, &Ctx::default()).unwrap();
        let mut log = log.lock().unwrap().clone();
        log.sort();
        assert_eq!(
            log,
            [
                "DELETE /sharings/drives/S1/f9",
                "PUT /sharings/drives/S1/f8"
            ]
        );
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

    fn client(base: String) -> Client {
        Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap()
    }

    /// A new local file "n.txt" whose content waits in `dir/1`.
    fn new_local_file(s: &mut Store, dir: &std::path::Path) -> (u64, std::path::PathBuf) {
        std::fs::create_dir_all(dir).unwrap();
        let n = s.create_local_file(crate::ROOT_DIR_ID, "n.txt").unwrap();
        let p = dir.join("1");
        std::fs::write(&p, b"hello").unwrap();
        s.set_local_content(n.ino, 5, &md5_base64(b"hello"))
            .unwrap();
        s.enqueue_upload(n.ino, None, p.to_str().unwrap(), &md5_base64(b"hello"), 5)
            .unwrap();
        (n.ino, p)
    }

    /// BUG-EDGE-5: a 5xx keeps the op pending and visible, held for a backoff (the server's
    /// Retry-After wins), logged once in the activity; the local content stays readable;
    /// sent once the server answers again.
    /// BUG-FUZZ-4 (fuzz, seed 31): attempts that never reached the server do not pile up. The
    /// first server error after an outage waits a few seconds (it waited more than ten minutes:
    /// every offline cycle counted as an attempt), and the op is still known as tried.
    #[test]
    fn network_failures_do_not_pile_up_attempts() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port(); // bound then freed: nothing listens there
        let down = client(format!("http://127.0.0.1:{port}"));
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-net-{}", std::process::id()));
        new_local_file(&mut s, &dir);
        for _ in 0..8 {
            let _ = run_pending(&down, &mut s, &Ctx::default());
        }
        let op = s.ops(true).unwrap()[0].clone();
        assert_eq!(
            (op.state.as_str(), op.attempts),
            ("pending", 1),
            "tried, counted once"
        );
        let (base, _log) = testserver::start(Arc::new(|_| (503, b"{}".to_vec())));
        let st = run_pending(&client(base), &mut s, &Ctx::default()).unwrap();
        assert_eq!(st.retrying, 1);
        let wait = s.ops(true).unwrap()[0].not_before - now_f();
        assert!(wait < 6.0, "short wait after an outage: {wait} s");
    }

    /// A file deleted on this device while its creation is being sent (a temporary file of an
    /// application): its op is gone, its failure is not reported to the user.
    #[test]
    fn an_op_dropped_while_it_is_sent_is_not_an_error() {
        let dir = std::env::temp_dir().join(format!("twake-ops-drop-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("twake.db");
        let mut s = Store::open(&db).unwrap();
        let (ino, _) = new_local_file(&mut s, &dir);
        let (base, _log) = testserver::start(Arc::new(move |_| {
            // The file system deletes it, on its own connection.
            let mut fs = Store::open(&db).unwrap();
            fs.local_trash(ino, 0.0, false).unwrap();
            (422, b"{}".to_vec())
        }));
        let st = run_pending(&client(base), &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.failed, st.refused), (0, 0));
        assert!(s.ops(false).unwrap().is_empty());
        let kinds: Vec<_> = s.activity_recent(20).unwrap();
        let kinds: Vec<_> = kinds.iter().map(|a| a.kind.as_str()).collect();
        assert!(!kinds.contains(&"sync_error"), "{kinds:?}");
        std::fs::remove_dir_all(dir).ok();
    }

    /// A file saved again while its previous content is being sent: that content is removed, its
    /// sending fails, and the op now carries the new one. It was marked `failed` with it: the last
    /// save was never sent.
    #[test]
    fn a_save_made_while_the_previous_one_is_sent_stays_queued() {
        let dir = std::env::temp_dir().join(format!("twake-ops-again-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("twake.db");
        let mut s = Store::open(&db).unwrap();
        let (ino, _) = new_local_file(&mut s, &dir);
        let p2 = dir.join("2");
        std::fs::write(&p2, b"hello again").unwrap();
        let again = md5_base64(b"hello again");
        let first = Mutex::new(true);
        let (to, md5) = (p2.to_str().unwrap().to_owned(), again.clone());
        let (base, _log) = testserver::start(Arc::new(move |req| {
            if std::mem::take(&mut *first.lock().unwrap()) {
                // The file system takes the new save, on its own connection.
                let mut fs = Store::open(&db).unwrap();
                fs.set_local_content(ino, 11, &md5).unwrap();
                let old = fs.enqueue_upload(ino, None, &to, &md5, 11).unwrap();
                std::fs::remove_file(old.unwrap()).unwrap();
                return (422, b"{}".to_vec());
            }
            let md5 = req.header("content-md5").unwrap_or("").to_owned();
            (201, file_json("srv1", "1-s", "n.txt", req.body.len(), &md5))
        }));
        let c = client(base);
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.failed, st.refused), (0, 0));
        let op = s.ops(true).unwrap()[0].clone();
        assert_eq!((op.state.as_str(), op.md5.as_str()), ("pending", &*again));
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        let n = s.node_by_ino(ino).unwrap().unwrap();
        assert_eq!((n.id.as_str(), n.md5.as_deref()), ("srv1", Some(&*again)));
        std::fs::remove_dir_all(dir).ok();
    }

    /// An item renamed or moved again while its previous move is being sent, and refused: the refusal
    /// is about a place the user has left. The new name got a conflict suffix (409), or the op was
    /// parked `failed` and the new place never sent.
    #[test]
    fn the_refusal_of_a_move_does_not_touch_the_one_made_meanwhile() {
        const ROOT: &str = crate::ROOT_DIR_ID;
        // The answer to the first move, its destination, and the one asked for meanwhile.
        let cases = [
            (409, ("d1", "b.txt"), ("d1", "c.txt")),
            (404, ("d1", "b.txt"), (ROOT, "b.txt")),
            (422, ("dsub", "a.txt"), ("droot", "a.txt")), // into a shared drive
        ];
        for (status, sent, meanwhile) in cases {
            let dir = std::env::temp_dir()
                .join(format!("twake-ops-left-{}-{status}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let db = dir.join("twake.db");
            let mut s = Store::open(&db).unwrap();
            with_member_drive(&mut s, false);
            let ino = s.node_by_id("f1").unwrap().unwrap().ino;
            s.local_move(ino, sent.0, sent.1).unwrap();
            let first = Mutex::new(true);
            let (base, _log) = testserver::start(Arc::new(move |req| {
                if std::mem::take(&mut *first.lock().unwrap()) {
                    // The file system, on its own connection.
                    let mut fs = Store::open(&db).unwrap();
                    fs.local_move(ino, meanwhile.0, meanwhile.1).unwrap();
                    return (status, b"{}".to_vec());
                }
                // Moved where this request says.
                let v: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
                let (a, dest) = (&v["data"]["attributes"], &v["dest"]["dir_id"]);
                let doc = serde_json::json!({"data": {"type": "io.cozy.files", "id": "f1",
                    "meta": {"rev": "2-f"}, "attributes": {"type": "file", "size": "1",
                    "md5sum": "x", "name": a["name"].as_str().unwrap_or("a.txt"),
                    "dir_id": a["dir_id"].as_str().or(dest.as_str()).unwrap_or("d1")}}});
                (200, doc.to_string().into_bytes())
            }));
            let c = client(base);
            for _ in 0..2 {
                let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
                assert_eq!((st.done, st.failed), (1, 0), "{status}");
            }
            let n = s.node_by_ino(ino).unwrap().unwrap();
            let here = (n.parent_id.as_deref().unwrap(), &*n.name);
            let there = (n.remote.parent_id.as_deref().unwrap(), &*n.remote.name);
            assert_eq!((here, there), (meanwhile, meanwhile), "{status}");
            assert!(s.ops(false).unwrap().is_empty(), "{status}");
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// An item changed again on this device while its previous change is being sent (a slow network,
    /// or a big file sent in the same batch): the server has what was sent, the user wants something
    /// else. The newer change was lost, either never sent or undone by the answer.
    #[test]
    fn a_change_made_while_the_previous_one_is_sent_is_sent_too() {
        const ROOT: &str = crate::ROOT_DIR_ID;
        const TRASH: &str = crate::TRASH_DIR_ID;
        type Change = fn(&mut Store, u64);
        let renamed: Change = |s, i| s.local_move(i, "d1", "b.txt").unwrap();
        let program: Change = |s, i| s.set_local_executable(i, true).unwrap();
        let deleted: Change = |s, i| drop(s.local_trash(i, 0.0, true).unwrap());
        // What is being sent, what the user does meanwhile, and the end: folder, name, executable.
        let cases: [(Change, Change, (&str, &str, bool)); 8] = [
            (
                renamed,
                |s, i| s.local_move(i, "d1", "c.txt").unwrap(),
                ("d1", "c.txt", false),
            ),
            (
                renamed,
                |s, i| s.local_move(i, "d1", "a.txt").unwrap(),
                ("d1", "a.txt", false),
            ),
            (
                renamed,
                |s, i| s.local_move(i, ROOT, "b.txt").unwrap(),
                (ROOT, "b.txt", false),
            ),
            (renamed, program, ("d1", "b.txt", true)),
            (renamed, deleted, (TRASH, "b.txt", false)),
            (
                program,
                |s, i| s.set_local_executable(i, false).unwrap(),
                ("d1", "a.txt", false),
            ),
            (
                deleted,
                |s, i| assert!(s.local_restore(i, "d1", "a.txt").unwrap()),
                ("d1", "a.txt", false),
            ),
            (
                deleted,
                |s, i| {
                    s.local_restore(i, "d1", "a.txt").unwrap();
                    s.local_trash(i, 0.0, true).unwrap();
                },
                (TRASH, "a.txt", false),
            ),
        ];
        for (n, (sent, meanwhile, end)) in cases.into_iter().enumerate() {
            let dir =
                std::env::temp_dir().join(format!("twake-ops-newer-{}-{n}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let db = dir.join("twake.db");
            let mut s = Store::open(&db).unwrap();
            crate::store::tests::initial(&mut s);
            let ino = s.node_by_id("f1").unwrap().unwrap().ino;
            sent(&mut s, ino);

            // The file at Twake: its revision, and the attributes the requests change.
            let file = serde_json::json!({"type": "file", "name": "a.txt", "dir_id": "d1",
                "size": "1", "md5sum": "x", "executable": false, "trashed": false});
            let server = Arc::new(Mutex::new((1, file)));
            let (server2, first) = (server.clone(), Mutex::new(true));
            let (base, _log) = testserver::start(Arc::new(move |req| {
                if std::mem::take(&mut *first.lock().unwrap()) {
                    // The file system, on its own connection.
                    meanwhile(&mut Store::open(&db).unwrap(), ino);
                }
                let (rev, file) = &mut *server2.lock().unwrap();
                if req
                    .header("if-match")
                    .is_some_and(|r| r != format!("{rev}-f"))
                {
                    return (412, b"{}".to_vec());
                }
                let body: serde_json::Value = serde_json::from_slice(&req.body).unwrap_or_default();
                match &*req.method {
                    "DELETE" if file["trashed"] == true => return (400, b"{}".to_vec()),
                    "DELETE" => (file["trashed"], file["dir_id"]) = (true.into(), TRASH.into()),
                    "POST" => (file["trashed"], file["dir_id"]) = (false.into(), "d1".into()),
                    _ => {
                        for (k, v) in body["data"]["attributes"].as_object().unwrap() {
                            file[k] = v.clone();
                        }
                    }
                }
                *rev += 1;
                let doc = serde_json::json!({"data": {"type": "io.cozy.files", "id": "f1",
                    "meta": {"rev": format!("{rev}-f")}, "attributes": file}});
                (200, doc.to_string().into_bytes())
            }));
            let c = client(base);
            for _ in 0..3 {
                run_pending(&c, &mut s, &Ctx::default()).unwrap();
            }
            let here = s.node_by_ino(ino).unwrap().unwrap();
            let here = (
                here.parent_id.as_deref().unwrap(),
                &*here.name,
                here.executable,
            );
            assert_eq!(here, end, "case {n}, here");
            let file = &server.lock().unwrap().1;
            let there = (
                file["dir_id"].as_str().unwrap(),
                file["name"].as_str().unwrap(),
                file["executable"] == true,
            );
            assert_eq!(there, end, "case {n}, at Twake");
            assert!(s.ops(false).unwrap().is_empty(), "case {n}");
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// The macOS service asks whether an item is being sent before it forgets one deleted here (the
    /// server would keep it): it is marked before its content is read, which takes time.
    #[cfg(unix)]
    #[test]
    fn an_item_is_marked_before_its_content_is_read() {
        let dir = std::env::temp_dir().join(format!("twake-ops-mark-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        let mut s = Store::open_in_memory().unwrap();
        let (ino, p) = new_local_file(&mut s, &dir);
        // A named pipe: the engine, which reads it, waits for the thread below, and the other way.
        std::fs::remove_file(&p).unwrap();
        let made = std::process::Command::new("mkfifo").arg(&p).status();
        assert!(made.unwrap().success());
        let sending: Arc<Mutex<HashSet<u64>>> = Arc::default();
        let marked = std::thread::spawn({
            let sending = sending.clone();
            move || {
                let _pipe = std::fs::OpenOptions::new().write(true).open(p).unwrap();
                sending.lock().unwrap().contains(&ino)
            }
        });
        let ctx = Ctx {
            inflight: Some(sending.clone()),
            ..Ctx::default()
        };
        let st = run_pending(&client("http://127.0.0.1:9".into()), &mut s, &ctx).unwrap();
        assert_eq!(st.deferred, 1, "an empty pipe is not the content queued");
        assert!(marked.join().unwrap());
        assert!(sending.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    /// A file saved while the server is in trouble, then deleted, on its own or with its folder: the
    /// deletion waits for the content. The server takes nothing for an item of its trash (404): sent
    /// first, the deletion lost the last save.
    #[test]
    fn a_deletion_waits_for_the_contents_still_to_send() {
        for deleted in ["f1", "d1"] {
            let dir = std::env::temp_dir()
                .join(format!("twake-ops-wait-{}-{deleted}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let p = dir.join("1");
            std::fs::write(&p, b"saved").unwrap();
            let md5 = md5_base64(b"saved");
            let mut s = Store::open_in_memory().unwrap();
            crate::store::tests::initial(&mut s);
            let f = s.node_by_id("f1").unwrap().unwrap();
            s.set_local_content(f.ino, 5, &md5).unwrap();
            s.enqueue_upload(f.ino, Some(&f.rev), p.to_str().unwrap(), &md5, 5)
                .unwrap();
            let gone = s.node_by_id(deleted).unwrap().unwrap().ino;
            s.local_trash(gone, 0.0, true).unwrap();

            let seen: Arc<Mutex<Vec<String>>> = Arc::default();
            let seen2 = seen.clone();
            let (base, _log) = testserver::start(Arc::new(move |req| {
                let mut seen = seen2.lock().unwrap();
                seen.push(req.method.clone());
                match (&*req.method, seen.len()) {
                    ("PUT", 1) => (503, b"{}".to_vec()),
                    ("PUT", _) if seen.contains(&"DELETE".to_owned()) => (404, b"{}".to_vec()),
                    ("PUT", _) => {
                        let md5 = req.header("content-md5").unwrap_or("");
                        (200, file_json("f1", "2-f", "a.txt", 5, md5))
                    }
                    _ => {
                        let id = req.target.rsplit('/').next().unwrap();
                        (200, file_json(id, "3-x", "gone", 5, ""))
                    }
                }
            }));
            let c = client(base);
            for _ in 0..3 {
                run_pending(&c, &mut s, &Ctx::default()).unwrap();
                for op in s.ops(true).unwrap() {
                    s.op_hold(op.id, 0.0).unwrap(); // the backoff is over
                }
            }
            assert_eq!(
                *seen.lock().unwrap(),
                ["PUT", "PUT", "DELETE"],
                "{deleted} deleted"
            );
            assert!(s.ops(false).unwrap().is_empty());
            std::fs::remove_dir_all(dir).ok();
        }
    }

    /// Without a cache, the file sent stays (the Windows service sees to it) unless the file
    /// system keeps the contents itself (macOS).
    #[test]
    fn a_sent_content_is_removed_on_request() {
        for remove_sent in [false, true] {
            let dir = std::env::temp_dir().join(format!(
                "twake-ops-sent-{}-{remove_sent}",
                std::process::id()
            ));
            let mut s = Store::open_in_memory().unwrap();
            crate::store::tests::initial(&mut s);
            let (_, p) = new_local_file(&mut s, &dir);
            let (base, _log) = testserver::start(Arc::new(|_| {
                let md5 = md5_base64(b"hello");
                (201, file_json("srv1", "1-s", "n.txt", 5, &md5))
            }));
            let ctx = Ctx {
                remove_sent,
                ..Ctx::default()
            };
            run_pending(&client(base), &mut s, &ctx).unwrap();
            assert!(s.ops(false).unwrap().is_empty());
            assert_eq!(p.exists(), !remove_sent);
            std::fs::remove_dir_all(dir).ok();
        }
    }

    #[test]
    fn server_error_is_retried_later_and_content_stays_readable() {
        let fail = Arc::new(Mutex::new(2u32));
        let fail2 = fail.clone();
        let (base, log) = testserver::start_with_headers(Arc::new(move |req| {
            let mut f = fail2.lock().unwrap();
            if *f > 0 {
                *f -= 1;
                return (
                    503,
                    vec![("Retry-After".into(), "7".into())],
                    b"{}".to_vec(),
                );
            }
            let md5 = req.header("content-md5").unwrap_or("").to_owned();
            let body = file_json("srv1", "1-s", "n.txt", req.body.len(), &md5);
            (201, vec![], body)
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-5xx-{}", std::process::id()));
        let (ino, p) = new_local_file(&mut s, &dir);

        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.retrying, st.done, st.failed), (1, 0, 0));
        let op = s.ops(true).unwrap()[0].clone();
        assert_eq!((op.state.as_str(), op.attempts), ("pending", 1));
        let wait = op.not_before - now_f();
        assert!((6.0..8.0).contains(&wait), "Retry-After respected: {wait}");
        assert_eq!(s.retrying_ops().unwrap().0, 1);
        assert_eq!(s.pending_ops().unwrap(), 1, "still counted as pending");
        let node = s.node_by_ino(ino).unwrap().unwrap();
        assert_eq!(
            s.local_content_path(&node).unwrap().as_deref(),
            p.to_str(),
            "content readable from the pending folder"
        );
        // Held: not sent again before its time.
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.held, log.lock().unwrap().len()), (1, 1));
        // Second failure: not logged again.
        s.op_hold(op.id, 0.0).unwrap();
        assert_eq!(
            run_pending(&c, &mut s, &Ctx::default()).unwrap().retrying,
            1
        );
        let logged = s
            .activity_recent(20)
            .unwrap()
            .into_iter()
            .filter(|a| a.kind == "sync_retry")
            .count();
        assert_eq!(logged, 1);
        // The server is back.
        s.op_hold(op.id, 0.0).unwrap();
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        assert!(s.ops(false).unwrap().is_empty());
        assert_eq!(s.node_by_ino(ino).unwrap().unwrap().id, "srv1");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn retry_delay_grows_and_is_capped() {
        let d0 = retry_delay(0, None);
        assert!((2.0..2.6).contains(&d0), "{d0}");
        let d3 = retry_delay(3, None);
        assert!((16.0..20.1).contains(&d3), "{d3}");
        assert!(retry_delay(40, None) <= 750.0);
        assert_eq!(retry_delay(5, Some(30)), 30.0);
        assert_eq!(retry_delay(0, Some(99_999)), 3600.0);
    }

    /// BUG-EDGE-5: an answer that cannot succeed (here 422) is parked `failed`, visible in
    /// the activity and the status count, the content stays on the device; `ops.retry` puts
    /// it back in the queue.
    #[test]
    fn permanent_error_is_visible_and_content_kept() {
        let (base, _) = testserver::start(Arc::new(|_| {
            (422, br#"{"errors":[{"status":"422"}]}"#.to_vec())
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-422-{}", std::process::id()));
        let (ino, p) = new_local_file(&mut s, &dir);
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().failed, 1);
        assert_eq!(s.ops(false).unwrap()[0].state, "failed");
        assert_eq!(s.failed_ops().unwrap(), 1);
        let a = &s.activity_recent(1).unwrap()[0];
        assert_eq!(
            (a.kind.as_str(), a.data["path"].as_str()),
            ("sync_error", Some("/n.txt"))
        );
        let node = s.node_by_ino(ino).unwrap().unwrap();
        assert_eq!(s.local_content_path(&node).unwrap().as_deref(), p.to_str());
        assert_eq!(s.retry_failed_ops(None).unwrap(), 1);
        assert_eq!(s.pending_ops().unwrap(), 1);
        std::fs::remove_dir_all(dir).ok();
    }

    /// `ops.revert`: a creation refused for good (403, read-only) is undone instead of
    /// retried: the file leaves its folder for « Récupérés » with its content, created there
    /// by the next run (the refused op is gone, nothing is lost).
    #[test]
    fn refused_creation_reverted_into_recovered() {
        let refuse = Arc::new(Mutex::new(true));
        let refuse2 = refuse.clone();
        let (base, log) = testserver::start(Arc::new(move |req| {
            if *refuse2.lock().unwrap() {
                return (403, br#"{"errors":[{"status":"403"}]}"#.to_vec());
            }
            if req.target.contains("Type=directory") {
                return (
                    201,
                    br#"{"data":{"type":"io.cozy.files","id":"rec","attributes":{"type":"directory","name":"R","dir_id":"io.cozy.files.root-dir"},"meta":{"rev":"1-r"}}}"#.to_vec(),
                );
            }
            (
                201,
                file_json("srv", "1-s", "n.txt", 5, &md5_base64(b"hello")),
            )
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-revert-{}", std::process::id()));
        let (ino, p) = new_local_file(&mut s, &dir);
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().failed, 1);
        let id = s.ops(false).unwrap()[0].id;
        let r = crate::revert::revert_op(&mut s, id).unwrap();
        let rp = r.recovered_path.unwrap();
        assert!(rp.starts_with("/Récupérés/n (récupéré "), "{rp}");
        assert_eq!(s.resolve(&rp).unwrap().unwrap().ino, ino);
        assert_eq!(s.failed_ops().unwrap(), 0);
        *refuse.lock().unwrap() = false;
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.done, st.failed), (2, 0), "{st:?}");
        // (This fake server answers other names: renames follow, not the point here.)
        let left = s.ops(false).unwrap();
        assert!(left.iter().all(|o| o.kind == "move"), "{left:?}");
        let reqs = log.lock().unwrap().join("\n");
        assert!(reqs.contains("Type=directory"), "Récupérés created: {reqs}");
        let _ = p;
        std::fs::remove_dir_all(dir).ok();
    }

    /// Server of the move tests: items `id -> (dir, name, rev)`; PATCH answers 412 on a stale
    /// If-Match and 409 when the name is taken.
    type Items = Arc<Mutex<std::collections::HashMap<String, (String, String, u32)>>>;

    fn move_server(items: Items, clashes: Arc<Mutex<u32>>) -> String {
        let (base, _) = testserver::start(Arc::new(move |req| {
            let id = req.target.trim_start_matches("/files/").to_owned();
            let v: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
            let a = &v["data"]["attributes"];
            let mut items = items.lock().unwrap();
            let (dir, name, rev) = items.get(&id).cloned().unwrap();
            if req.header("if-match") != Some(format!("{rev}-s").as_str()) {
                return (412, b"{}".to_vec());
            }
            let ndir = a["dir_id"].as_str().unwrap_or(&dir).to_owned();
            let nname = a["name"].as_str().unwrap_or(&name).to_owned();
            if items
                .iter()
                .any(|(k, (d, n, _))| *k != id && *d == ndir && *n == nname)
            {
                *clashes.lock().unwrap() += 1;
                return (409, b"{}".to_vec());
            }
            items.insert(id.clone(), (ndir.clone(), nname.clone(), rev + 1));
            let body = format!(
                r#"{{"data":{{"type":"io.cozy.files","id":"{id}","meta":{{"rev":"{}-s"}},
                  "attributes":{{"type":"file","name":"{nname}","dir_id":"{ndir}","size":"3","md5sum":"x"}}}}}}"#,
                rev + 1
            );
            (200, body.into_bytes())
        }));
        base
    }

    /// BUG-EDGE-2 (EDGE-MV-06): names swapped through a temporary name (a→t, b→a, t→b): the
    /// moves are ordered, the cycle goes through a temporary server name; no 409, no
    /// conflict suffix, the user's names are kept.
    #[test]
    fn swapped_names_are_moved_in_order_without_conflict() {
        use crate::store::tests::{file, initial, page};
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"6-a","pending":0,"results":[{}]}}"#,
                file("f2", "1-s", "d1", "b.txt", "6-a")
            )),
        )
        .unwrap();
        s.transaction(|tx| {
            tx.execute("UPDATE nodes SET rev = '1-s' WHERE id = 'f1'", [])?;
            Ok(())
        })
        .unwrap();
        let items: Items = Arc::default();
        items
            .lock()
            .unwrap()
            .insert("f1".into(), ("d1".into(), "a.txt".into(), 1));
        items
            .lock()
            .unwrap()
            .insert("f2".into(), ("d1".into(), "b.txt".into(), 1));
        let clashes = Arc::new(Mutex::new(0));
        let c = client(move_server(items.clone(), clashes.clone()));
        let (a, b) = (
            s.node_by_id("f1").unwrap().unwrap().ino,
            s.node_by_id("f2").unwrap().unwrap().ino,
        );
        s.local_move(a, "d1", "t.txt").unwrap();
        s.local_move(b, "d1", "a.txt").unwrap();
        s.local_move(a, "d1", "b.txt").unwrap();
        for _ in 0..6 {
            if s.pending_ops().unwrap() == 0 {
                break;
            }
            run_pending(&c, &mut s, &Ctx::default()).unwrap();
        }
        assert_eq!(s.pending_ops().unwrap(), 0);
        assert_eq!(*clashes.lock().unwrap(), 0, "no 409");
        let items = items.lock().unwrap();
        assert_eq!(items["f1"].1, "b.txt");
        assert_eq!(items["f2"].1, "a.txt");
        assert_eq!(s.resolve("/Docs/a.txt").unwrap().unwrap().id, "f2");
        assert_eq!(s.resolve("/Docs/b.txt").unwrap().unwrap().id, "f1");
        assert!(
            !s.activity_recent(20)
                .unwrap()
                .iter()
                .any(|x| x.kind == "name_clash")
        );
    }

    /// BUG-EDGE-6 (EDGE-DL-02): a file and its folder both waiting for a restore: the folder
    /// goes first (it brings the file back), the file's restore is not sent.
    #[test]
    fn restore_of_a_folder_comes_before_its_content() {
        use crate::store::tests::initial;
        let (base, log) = testserver::start(Arc::new(|req| {
            assert_eq!(req.target, "/files/trash/d1", "only the folder is restored");
            let body = r#"{"data":{"type":"io.cozy.files","id":"d1","meta":{"rev":"3-d"},
                "attributes":{"type":"directory","name":"Docs","dir_id":"io.cozy.files.root-dir","path":"/Docs"}}}"#;
            (200, body.as_bytes().to_vec())
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.transaction(|tx| {
            tx.execute("UPDATE nodes SET trashed = 1 WHERE id IN ('d1', 'f1')", [])?;
            Ok(())
        })
        .unwrap();
        let (d, f) = (
            s.node_by_id("d1").unwrap().unwrap().ino,
            s.node_by_id("f1").unwrap().unwrap().ino,
        );
        s.enqueue_restore(f).unwrap(); // queued first, as the planner does
        s.enqueue_restore(d).unwrap();
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.done, st.deferred), (1, 1));
        // The next pull brings the file back (restored with its folder).
        s.transaction(|tx| {
            tx.execute("UPDATE nodes SET trashed = 0 WHERE id = 'f1'", [])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        assert!(s.ops(false).unwrap().is_empty());
        assert_eq!(log.lock().unwrap().len(), 1);
    }

    /// BUG-FUZZ-1 (fuzz, EDGE-MV-10): a file moved locally while it is trashed on the server
    /// is restored, then moved, in the same cycle. The move must carry the revision the restore
    /// returned, not the one read before the cycle: it used to get 412 three times in a row and
    /// be parked as a conflict, the local tree differing from the server's for good.
    #[test]
    fn move_after_a_restore_in_the_same_cycle_uses_the_restored_revision() {
        use crate::ROOT_DIR_ID;
        use crate::store::tests::initial;
        let (base, log) = testserver::start(Arc::new(|req| {
            let doc = |rev: &str, dir: &str| {
                format!(
                    r#"{{"data":{{"type":"io.cozy.files","id":"f1","meta":{{"rev":"{rev}"}},
                    "attributes":{{"type":"file","name":"a.txt","dir_id":"{dir}","size":"3","md5sum":"x"}}}}}}"#
                )
            };
            match (req.method.as_str(), req.target.as_str()) {
                ("POST", "/files/trash/f1") => (200, doc("3-f", "d1").into_bytes()),
                ("PATCH", "/files/f1") if req.header("if-match") == Some("3-f") => {
                    (200, doc("4-f", ROOT_DIR_ID).into_bytes())
                }
                ("PATCH", "/files/f1") => (412, br#"{"errors":[{"status":"412"}]}"#.to_vec()),
                other => panic!("unexpected request {other:?}"),
            }
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        // Trashed on the server (seen by the last pull), moved locally to the root meanwhile.
        s.transaction(|tx| {
            tx.execute(
                "UPDATE nodes SET trashed = 1, rev = '2-f' WHERE id = 'f1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let f = s.node_by_id("f1").unwrap().unwrap().ino;
        s.local_move(f, ROOT_DIR_ID, "a.txt").unwrap();
        s.enqueue_restore(f).unwrap(); // the planner: local change vs remote trash -> restore
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        let sent = log.lock().unwrap().clone();
        assert_eq!(st.done, 2, "restored then moved in one cycle: {sent:?}");
        assert!(
            s.ops(false).unwrap().is_empty(),
            "nothing left, nothing parked"
        );
        let n = s.node_by_ino(f).unwrap().unwrap();
        assert_eq!(
            (n.rev.as_str(), n.parent_id.as_deref()),
            ("4-f", Some(ROOT_DIR_ID))
        );
    }

    /// BUG-FUZZ-11: a file renamed on the server, then trashed, while edited locally: the
    /// restore brings it back under the server's name, the stand-in name does not stay.
    #[test]
    fn restore_takes_the_name_the_server_gave_before_trashing() {
        use crate::store::tests::initial;
        let (base, _) = testserver::start(Arc::new(|req| {
            match (req.method.as_str(), req.target.as_str()) {
                ("POST", "/files/trash/f1") => (
                    200,
                    br#"{"data":{"type":"io.cozy.files","id":"f1","meta":{"rev":"4-f"},
                    "attributes":{"type":"file","name":"x.txt","dir_id":"d1","size":"3","md5sum":"x"}}}"#
                        .to_vec(),
                ),
                other => panic!("unexpected request {other:?}"),
            }
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap().ino;
        // What the planner leaves: trashed on the server under its new name, shown at its
        // last synced place (a.txt in d1) until the restore is acknowledged.
        s.transaction(|tx| {
            tx.execute(
                "UPDATE nodes SET b_rev = rev, b_name = name, b_parent_id = parent_id, \
                 trashed = 1, rev = '3-f', name = 'x.txt', parent_id = ?1, \
                 l_trashed = 0, l_name = 'a.txt', l_parent_id = 'd1' WHERE id = 'f1'",
                [crate::TRASH_DIR_ID],
            )?;
            Ok(())
        })
        .unwrap();
        s.enqueue_restore(f).unwrap();
        run_pending(&c, &mut s, &Ctx::default()).unwrap();
        let n = s.node_by_ino(f).unwrap().unwrap();
        assert_eq!(
            (n.name.as_str(), n.parent_id.as_deref(), n.local_moved),
            ("x.txt", Some("d1"), false),
            "{n:?}"
        );
        assert!(s.ops(false).unwrap().is_empty());
    }

    /// BUG-FUZZ-12: a folder created locally in a folder trashed on the server since the last
    /// pull gets a 404: the op waits for the planner (pull, restore), it does not fail for good.
    #[test]
    fn folder_creation_in_a_folder_gone_on_the_server_waits_for_the_planner() {
        use crate::store::tests::initial;
        let (base, _) = testserver::start(Arc::new(|req| {
            assert_eq!(req.method, "POST");
            (
                404,
                br#"{"errors":[{"status":"404","title":"Not Found","detail":"Parent directory is in the trash"}]}"#
                    .to_vec(),
            )
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let ino = s.create_local_dir("d1", "Nouveau").unwrap().ino;
        let st = run_pending(&c, &mut s, &Ctx::default()).unwrap();
        assert_eq!((st.failed, st.replan), (0, 1), "{st:?}");
        let ops = s.ops(false).unwrap();
        assert_eq!(ops.len(), 1, "{ops:?}");
        assert_eq!(
            (ops[0].kind.as_str(), ops[0].ino, ops[0].state.as_str()),
            ("mkdir", ino, "pending")
        );
    }

    /// BUG-EDGE-1 (EDGE-MT-02): `chmod +x` is sent (PATCH executable with If-Match), then the
    /// item is clean again.
    #[test]
    fn executable_bit_is_sent() {
        use crate::store::tests::initial;
        let (base, _) = testserver::start(Arc::new(|req| {
            assert_eq!(
                (req.method.as_str(), req.target.as_str()),
                ("PATCH", "/files/f1")
            );
            assert_eq!(req.header("if-match"), Some("1-f"));
            let v: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
            assert_eq!(v["data"]["attributes"]["executable"], true);
            let body = r#"{"data":{"type":"io.cozy.files","id":"f1","meta":{"rev":"2-f"},
                "attributes":{"type":"file","name":"a.txt","dir_id":"d1","size":"3","md5sum":"x","executable":true}}}"#;
            (200, body.as_bytes().to_vec())
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let f = s.node_by_id("f1").unwrap().unwrap();
        assert!(!f.executable);
        s.set_local_executable(f.ino, true).unwrap();
        assert!(
            s.node_by_ino(f.ino).unwrap().unwrap().executable,
            "visible at once"
        );
        assert_eq!(s.ops(true).unwrap()[0].kind, "meta");
        assert_eq!(run_pending(&c, &mut s, &Ctx::default()).unwrap().done, 1);
        let n = s.node_by_ino(f.ino).unwrap().unwrap();
        assert!(n.executable && n.base.is_none() && n.rev == "2-f");
        assert!(s.executable_override(f.ino).unwrap().is_none());
        assert!(s.ops(false).unwrap().is_empty());
        // chmod back and forth before sending: nothing to send.
        s.set_local_executable(f.ino, false).unwrap();
        s.set_local_executable(f.ino, true).unwrap();
        assert!(s.ops(false).unwrap().is_empty());
    }
}
