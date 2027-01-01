//! Local service API of the Windows service: the same JSON-RPC 2.0 contract as `twake-sync`
//! (`core/README.md`, « API locale du service »; `app/src/service/contract.ts`), over a named
//! pipe (`pipe.rs`) instead of a Unix socket. One JSON object per line in each direction.
//!
//! What differs on Windows (Cloud Files instead of FUSE):
//! - "Always keep on this device" is the pin state of the placeholder itself (what Explorer
//!   sets too): `pin` / `unpin` / `cache.evict` set it, the engine hydrates or dehydrates;
//!   `tree.list` and `cache.list` read the placeholders' attributes;
//! - the content cache is the hydrated placeholders; the engine dehydrates the least recently
//!   used ones by the settings of `twake-core` (`cache_limit_bytes`, `min_free_bytes`,
//!   `evict_after_days`: `cache.rs`), and Windows (Storage Sense) may dehydrate unpinned files;
//! - `item.info {path | local_path | id}`: server id, revision and sync state of an item (the
//!   Linux mount gives them as extended attributes; Windows has none): used by the office
//!   editor to open a document of `C:\Users\<u>\Twake Drive`, and by the Drive window offline
//!   (`dir_id`, `mime`, `mtime`, `pinned`, `available`: the content is on this device);
//! - office editor (ADR 016), as in `twake-sync`: `edit.begin {id | path | local_path,
//!   lease_s}` / `edit.end` (edit lock: server changes to the file are held back while it is
//!   open in the local editor; a lease renewed by calling `edit.begin` again, dropped when the
//!   connection that took it closes), `cache.keep_fresh {…, duration_s}` (new server versions
//!   of a recently edited document are hydrated at once).
//! - refused changes: `ops.retry {id?}`, `ops.revert {id}` and `failed_ops` in the status as
//!   in `twake-sync` (P46, 2026-12-22): the revert itself is twake-core's (`revert_op`: item
//!   back to the server state, local content into « Récupérés »); the engine then rewrites the
//!   disk at its next application: placeholders renamed/moved back, an item whose local version
//!   is dropped (new version refused, restore refused) removed and placed again as the server's,
//!   the « Récupérés » items written from their upload's content (`Shared::note_reverted`).
//! - local full-text index (ADR 028): `search.query`, `search.status`, `search.reindex` as in
//!   `twake-sync` (`twake_index::rpc`); the contents indexed are the hydrated placeholders
//!   (`index.rs`).

use super::cf;
use super::engine::{Shared, Wake};
use super::local::LocalDb;
use serde_json::{Value, json};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use twake_core::planner::Resolution;
use twake_core::store::{Node, Store, TMP_ID_PREFIX};
use windows::Win32::Storage::CloudFilters::{
    CF_PIN_STATE_PINNED, CF_PIN_STATE_UNPINNED, CF_PIN_STATE_UNSPECIFIED,
};

struct RpcError {
    code: i64,
    message: String,
}

fn err(code: i64, message: impl Into<String>) -> RpcError {
    RpcError {
        code,
        message: message.into(),
    }
}

impl From<twake_core::Error> for RpcError {
    fn from(e: twake_core::Error) -> Self {
        let code = match &e {
            twake_core::Error::NotFound(_) => -32004,
            e if e.is_network() => -32003,
            _ => -32000,
        };
        err(code, e.to_string())
    }
}

impl From<twake_index::rpc::RpcFailure> for RpcError {
    fn from(e: twake_index::rpc::RpcFailure) -> Self {
        match e {
            twake_index::rpc::RpcFailure::Invalid(code, msg) => err(code, msg),
            twake_index::rpc::RpcFailure::Index(twake_index::Error::Core(c)) => c.into(),
            twake_index::rpc::RpcFailure::Index(e) => err(-32000, e.to_string()),
        }
    }
}

impl From<anyhow::Error> for RpcError {
    fn from(e: anyhow::Error) -> Self {
        err(-32000, format!("{e:#}"))
    }
}

/// Serves one client connection (called on its own thread by `pipe::serve`).
pub fn handle(conn: File, shared: &Arc<Shared>, conn_id: u64) {
    if let Err(e) = handle_inner(conn, shared, conn_id) {
        tracing::debug!("rpc connection closed: {e}");
    }
    // Edit locks do not outlive the editor's connection.
    shared.unlock_conn(conn_id);
}

fn handle_inner(conn: File, shared: &Arc<Shared>, conn_id: u64) -> std::io::Result<()> {
    let mut out = conn.try_clone()?;
    let reader = BufReader::new(conn);
    let store = Store::open(&shared.db_path).map_err(std::io::Error::other)?;
    let local = LocalDb::open(&shared.local_path).map_err(std::io::Error::other)?;
    for line in reader.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                write_line(
                    &mut out,
                    &json!({"jsonrpc": "2.0", "id": null,
                    "error": {"code": -32700, "message": format!("parse error: {e}")}}),
                )?;
                continue;
            }
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req["method"].as_str().unwrap_or("").to_owned();
        let params = req.get("params").cloned().unwrap_or(json!({}));
        if method == "subscribe" {
            write_line(
                &mut out,
                &json!({"jsonrpc": "2.0", "id": id, "result": {"subscribed": true}}),
            )?;
            return stream_events(&mut out, &store, shared, &params);
        }
        let resp = match dispatch(&store, &local, shared, conn_id, &method, &params) {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err(e) => {
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": e.code, "message": e.message}})
            }
        };
        if !id.is_null() {
            write_line(&mut out, &resp)?;
        }
    }
    Ok(())
}

fn write_line(out: &mut File, v: &Value) -> std::io::Result<()> {
    let mut s = v.to_string();
    s.push('\n');
    out.write_all(s.as_bytes())?;
    out.flush()
}

/// Pushes `event` notifications (new activity entries, status changes) until the client
/// disconnects. The activity table is the event source: nothing is lost between polls.
fn stream_events(
    out: &mut File,
    store: &Store,
    shared: &Shared,
    params: &Value,
) -> std::io::Result<()> {
    let mut last = match params["after_id"].as_i64() {
        Some(a) => a,
        None => store.last_activity_id().unwrap_or(0),
    };
    let mut last_status = String::new();
    loop {
        for a in store.activity_since(last, 100).unwrap_or_default() {
            last = a.id;
            write_line(
                out,
                &json!({"jsonrpc": "2.0", "method": "event",
                "params": {"type": "activity", "entry": a}}),
            )?;
        }
        let st = status_value(store, shared);
        let key = json!([
            st["state"],
            st["pending_ops"],
            st["conflicts"],
            st["offline"],
            st["paused"],
            st["error_kind"]
        ])
        .to_string();
        if key != last_status {
            last_status = key;
            write_line(
                out,
                &json!({"jsonrpc": "2.0", "method": "event",
                "params": {"type": "status", "status": st}}),
            )?;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn status_value(store: &Store, shared: &Shared) -> Value {
    let mut st = shared.status.lock().unwrap().clone();
    let paused = shared.paused.load(Ordering::Relaxed);
    if let Some(o) = st.as_object_mut() {
        for (k, v) in shared
            .figures
            .lock()
            .unwrap()
            .as_object()
            .into_iter()
            .flatten()
        {
            o.insert(k.clone(), v.clone());
        }
        o.insert(
            "pending_ops".into(),
            json!(store.pending_ops().unwrap_or(0)),
        );
        // Conflicts the app can resolve (`conflicts.list`): conflict copies made by the planner.
        // Ops the server still refuses after a replan stay parked: `parked_ops`, and the
        // "Conflit" state in Explorer.
        let open = store.conflicts(true).map(|c| c.len()).unwrap_or(0);
        o.insert("conflicts".into(), json!(open));
        // Among them, ops refused for good (`failed`, `sync_error` in the activity): `ops.retry`.
        o.insert("failed_ops".into(), json!(store.failed_ops().unwrap_or(0)));
        // Changes refused by a shared drive (read-only?), kept and tried again: one alert per
        // drive (`drives.refused`, « Envoyer maintenant / Annuler », P35).
        o.insert(
            "refused_ops".into(),
            json!(store.refused_ops().unwrap_or(0)),
        );
        o.insert(
            "drives_refused".into(),
            json!(store.refused_by_drive().unwrap_or_default()),
        );
        o.insert("edit_locks".into(), json!(shared.edit_locks.len()));
        o.insert("paused".into(), json!(paused));
        let offline = shared.offline_since.load(Ordering::Relaxed) != 0;
        o.insert("offline".into(), json!(offline));
        if paused {
            o.insert("state".into(), json!("paused"));
        }
        o.insert(
            "cache_limit_bytes".into(),
            json!(store.cache_limit().unwrap_or(0)),
        );
        // The content cache = the hydrated files (cache.rs).
        let (cache_bytes, cache_files) = shared.hydrated.totals();
        o.insert("cache_bytes".into(), json!(cache_bytes));
        o.insert("cache_files".into(), json!(cache_files));
        let db_bytes = [
            shared.db_path.clone(),
            shared.db_path.with_extension("db-wal"),
        ]
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum::<u64>();
        o.insert("db_bytes".into(), json!(db_bytes));
        // Identity of this process, for the app's service manager (restart, update check).
        o.insert("platform".into(), json!("windows"));
        o.insert("root".into(), json!(shared.root));
        o.insert("pid".into(), json!(std::process::id()));
        o.insert(
            "exe".into(),
            json!(
                std::env::current_exe()
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned())
            ),
        );
        o.insert("version".into(), json!(env!("CARGO_PKG_VERSION")));
    }
    st
}

/// Node designated by `{"id": …}`, `{"path": "/Docs/x"}` (drive path) or `{"local_path":
/// "C:\\Users\\u\\Twake Drive\\Docs\\x"}` (resolved by the placeholder's identity when it has
/// one: right even for an item renamed locally and not yet sent).
fn target(store: &Store, shared: &Shared, params: &Value) -> Result<Node, RpcError> {
    let n = if let Some(id) = params["id"].as_str() {
        store.node_by_id(id)?
    } else if let Some(p) = params["path"].as_str() {
        store.resolve(p)?
    } else if let Some(lp) = params["local_path"].as_str() {
        let lp = PathBuf::from(lp);
        let by_identity = cf::placeholder_info(&lp)
            .ok()
            .flatten()
            .and_then(|ph| ph.ino)
            .map(|ino| store.node_by_ino(ino))
            .transpose()?
            .flatten();
        match by_identity {
            Some(n) => Some(n),
            None => match drive_path(&shared.root, &lp) {
                Some(p) => store.resolve(&p)?,
                None => return Err(err(-32602, "not in the Twake Drive folder")),
            },
        }
    } else {
        return Err(err(-32602, "expected \"id\", \"path\" or \"local_path\""));
    };
    n.ok_or_else(|| err(-32004, "no such item"))
}

/// Longest wait of `item.info {local_path}` for the scan of an item just created on disk.
const SCAN_WAIT: std::time::Duration = std::time::Duration::from_secs(6);

/// Asks the engine's next scan to look at the item named by `local_path` (or `path`).
fn mark_param_path(shared: &Shared, params: &Value) {
    let rel = match (params["local_path"].as_str(), params["path"].as_str()) {
        (Some(lp), _) => shared.rel_of(Path::new(lp)),
        (None, Some(p)) => Some(p.trim_start_matches('/').to_owned()),
        _ => None,
    };
    if let Some(rel) = rel.filter(|r| !r.is_empty()) {
        shared.mark_dirty(&rel, false);
    }
}

/// `{"local_path": …}` naming something that exists on disk.
fn fresh_on_disk(params: &Value) -> bool {
    params["local_path"]
        .as_str()
        .is_some_and(|p| std::fs::symlink_metadata(p).is_ok())
}

/// `C:\Users\u\Twake Drive\Docs\x` → `/Docs/x` (case-insensitive prefix, like NTFS).
fn drive_path(root: &Path, p: &Path) -> Option<String> {
    let (r, s) = (root.to_string_lossy(), p.to_string_lossy());
    let (r, s) = (r.trim_end_matches('\\'), s.trim_end_matches('\\'));
    if s.len() < r.len() || !s[..r.len()].eq_ignore_ascii_case(r) {
        return None;
    }
    let rest = &s[r.len()..];
    if !rest.is_empty() && !rest.starts_with('\\') {
        return None;
    }
    Some(if rest.is_empty() {
        "/".into()
    } else {
        rest.replace('\\', "/")
    })
}

/// Where a node is on disk (local base first: right even before the next scan).
fn local_abs(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    n: &Node,
) -> Result<PathBuf, RpcError> {
    if let Some(it) = local.get(n.ino)? {
        return Ok(shared.abs(&it.rel));
    }
    let p = store.path_of(n)?;
    Ok(shared.abs(p.trim_start_matches('/')))
}

fn attrs(p: &Path) -> Option<u32> {
    std::fs::symlink_metadata(p)
        .ok()
        .map(|m| m.file_attributes())
}

fn hydrated(a: u32) -> bool {
    a & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) == 0
}

/// Files of a local folder: (count, hydrated count, bytes), not following reparse points.
fn local_stats(dir: &Path) -> (u64, u64, u64) {
    let (mut files, mut avail, mut bytes) = (0, 0, 0);
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            let Ok(md) = e.metadata() else { continue };
            let a = md.file_attributes();
            if a & cf::ATTR_DIRECTORY != 0 {
                stack.push(e.path());
            } else {
                files += 1;
                bytes += md.file_size();
                if hydrated(a) {
                    avail += 1;
                }
            }
        }
    }
    (files, avail, bytes)
}

/// Sync state of one item, the values of the Linux mount's `user.twake.state`:
/// `online`, `cached`, `pinned`, `pending`, `syncing`, `conflict`.
fn item_state(store: &Store, local: &LocalDb, shared: &Shared, n: &Node, abs: &Path) -> String {
    let ops = store.ops_of(n.ino).unwrap_or_default();
    if ops.iter().any(|o| o.state != "pending") {
        return "conflict".into();
    }
    if !ops.is_empty() || n.id.starts_with(TMP_ID_PREFIX) {
        return "pending".into();
    }
    if local.get(n.ino).ok().flatten().is_some_and(|i| i.dirty) {
        return "syncing".into();
    }
    if shared.hydrating.lock().unwrap().contains(abs) {
        return "syncing".into();
    }
    match attrs(abs) {
        Some(a) if a & cf::ATTR_PINNED != 0 => "pinned".into(),
        Some(a) if hydrated(a) && a & cf::ATTR_DIRECTORY == 0 => "cached".into(),
        _ => "online".into(),
    }
}

/// Item of `search.names` and `search.query`: state and `pinned`/`available` from the
/// placeholder's attributes.
fn search_item(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    n: &Node,
) -> Result<Value, RpcError> {
    let abs = local_abs(store, local, shared, n)?;
    let a = attrs(&abs);
    Ok(
        json!({"id": n.id, "path": store.path_of(n)?, "local_path": abs,
        "name": n.name, "type": if n.is_dir() { "directory" } else { "file" },
        "size": n.size, "mime": n.mime, "mtime": n.mtime, "dir_id": n.parent_id,
        "state": item_state(store, local, shared, n, &abs),
        "pinned": a.is_some_and(|a| a & cf::ATTR_PINNED != 0),
        "available": !n.is_dir() && a.is_some_and(hydrated)}),
    )
}

/// Name search for the launcher (`search.names {q, limit?, dir?, type?}`): same contract as
/// `twake-sync` (same index, `twake_core::search`); state and `pinned`/`available` from the
/// placeholders' attributes.
fn search_names(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    params: &Value,
) -> Result<Value, RpcError> {
    let t0 = std::time::Instant::now();
    let q = params["q"].as_str().unwrap_or("");
    let limit = params["limit"].as_u64().unwrap_or(50).min(500) as usize;
    let dir = match params["dir"].as_str() {
        Some(p) => {
            let d = store
                .resolve(p)?
                .ok_or_else(|| err(-32004, "no such folder"))?;
            if !d.is_dir() {
                return Err(err(-32602, "not a folder"));
            }
            Some(d.ino)
        }
        None => None,
    };
    let dirs = match params["type"].as_str() {
        Some("directory") => Some(true),
        Some("file") => Some(false),
        None => None,
        Some(_) => return Err(err(-32602, "\"type\": file | directory")),
    };
    let scope = twake_core::search::SearchScope { dir_ino: dir, dirs };
    let r = store.search_names(q, &scope, limit)?;
    let mut items = Vec::with_capacity(r.hits.len());
    for h in &r.hits {
        let Some(n) = store.node_by_ino(h.ino)? else {
            continue;
        };
        let mut v = search_item(store, local, shared, &n)?;
        v["score"] = json!(h.score);
        items.push(v);
    }
    Ok(
        json!({"items": items, "total": r.total, "indexed": r.indexed,
        "took_ms": t0.elapsed().as_secs_f64() * 1000.0}),
    )
}

fn tree_list(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    params: &Value,
) -> Result<Value, RpcError> {
    let dir = target(
        store,
        shared,
        &json!({"path": params["path"].as_str().unwrap_or("/"), "id": params["id"]}),
    )?;
    if !dir.is_dir() {
        return Err(err(-32602, "not a folder"));
    }
    let with_files = params["files"].as_bool().unwrap_or(false);
    let dir_abs = local_abs(store, local, shared, &dir)?;
    let inherited = attrs(&dir_abs).is_some_and(|a| a & cf::ATTR_PINNED != 0);
    let base = store.path_of(&dir)?;
    let mut out = Vec::new();
    // Folders only (the app's tree): the files of the folder are not even read.
    let kids = if with_files {
        store.children(&dir.id)?
    } else {
        store.child_dirs(&dir.id)?
    };
    // Attributes of the folder's entries in ONE enumeration (FindFirstFile/FindNextFile data):
    // not a base lookup plus a stat per child (10 000 files: 1.2 s → see mesures-performances.md).
    let on_disk: std::collections::HashMap<String, u32> = if kids.is_empty() {
        Default::default()
    } else {
        std::fs::read_dir(&dir_abs)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .filter_map(|e| {
                        let a = e.metadata().ok()?.file_attributes();
                        Some((e.file_name().to_string_lossy().to_lowercase(), a))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    for c in kids {
        if !super::engine::valid_windows_name(&c.name) {
            continue;
        }
        let path = if base == "/" {
            format!("/{}", c.name)
        } else {
            format!("{base}/{}", c.name)
        };
        // Not on disk under its name (renamed, not applied or not scanned yet): where the
        // local base has it.
        let (abs, a) = match on_disk.get(&c.name.to_lowercase()) {
            Some(&a) => (dir_abs.join(&c.name), a),
            None => {
                let abs = local_abs(store, local, shared, &c)?;
                let a = attrs(&abs).unwrap_or(0);
                (abs, a)
            }
        };
        let pinned = a & cf::ATTR_PINNED != 0;
        // dir_id, rev, md5, mime, mtime: what the Drive window needs to build file documents
        // offline (lot 8, app/src/apps), as in twake-sync.
        let mut v = json!({"id": c.id, "path": path, "name": c.name,
            "type": if c.is_dir() { "directory" } else { "file" }, "pinned": pinned,
            "pinned_by_parent": inherited && pinned, "dir_id": dir.id, "rev": c.rev,
            "md5": c.md5, "mime": c.mime, "mtime": c.mtime});
        if c.is_dir() {
            let s = store.subtree_stats(&c.id)?;
            v["size"] = json!(s.bytes);
            v["files"] = json!(s.files);
            v["has_children"] = json!(s.has_dirs || (with_files && s.files > 0));
            if pinned {
                let (files, avail, _) = local_stats(&abs);
                let done = avail >= files;
                v["offline_state"] = json!(if done { "up_to_date" } else { "downloading" });
                if !done {
                    v["progress"] = json!((avail * 100).checked_div(files).unwrap_or(100));
                }
                v["partially_pinned"] = json!(false);
            } else {
                v["offline_state"] = json!("none");
                v["partially_pinned"] = json!(false);
            }
        } else {
            v["size"] = json!(c.size);
            v["has_children"] = json!(false);
            v["offline_state"] = json!(match (pinned, hydrated(a)) {
                (_, true) if a != 0 => "up_to_date",
                (true, _) => "downloading",
                _ => "none",
            });
        }
        out.push(v);
    }
    Ok(json!(out))
}

/// « Keep mine » on Windows: twake-core takes the content of the conflict copy from its pending
/// upload or its content cache; once the copy is sent, Windows has it only as the copy's file in
/// the sync root (hydrated first if it was evicted). That file is copied into `pending` and lent
/// to twake-core as a cache entry for the resolution. Returns (copy id, lent file) to remove
/// after it, None when twake-core has the content already.
fn lend_copy_content(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    id: i64,
    pending: &Path,
) -> Result<Option<(String, PathBuf)>, RpcError> {
    let c = store
        .conflict(id)?
        .ok_or_else(|| err(-32004, format!("no conflict {id}")))?;
    let copy = store
        .node_by_ino(c.copy_ino)?
        .ok_or_else(|| err(-32000, "conflict copy is gone"))?;
    if store.local_content_path(&copy)?.is_some() {
        return Ok(None);
    }
    let abs = local_abs(store, local, shared, &copy)?;
    if !attrs(&abs).is_some_and(hydrated) {
        cf::hydrate(&abs).map_err(|e| {
            err(
                -32003,
                format!("content of the conflict copy not on this device: {e:#}"),
            )
        })?;
    }
    std::fs::create_dir_all(pending).map_err(|e| err(-32000, e.to_string()))?;
    let dst = pending.join(format!("copy-{id}-{}", std::process::id()));
    std::fs::copy(&abs, &dst).map_err(|e| err(-32000, format!("conflict copy: {e}")))?;
    let (md5, size) = super::engine::file_md5(&dst).map_err(|e| err(-32000, e.to_string()))?;
    if copy.remote.md5.as_deref() != Some(md5.as_str()) {
        let _ = std::fs::remove_file(&dst);
        return Err(err(
            -32000,
            "the conflict copy was changed on this device: wait until it is sent",
        ));
    }
    store.cache_put(&twake_core::store::CacheEntry {
        id: copy.id.clone(),
        rev: copy.rev.clone(),
        md5,
        size,
        path: dst.to_string_lossy().into_owned(),
    })?;
    Ok(Some((copy.id, dst)))
}

/// Hydrated files, biggest first (`cache.list`).
fn cache_list(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    limit: usize,
) -> Result<Value, RpcError> {
    let mut v = Vec::new();
    for it in local.all()? {
        if it.is_dir {
            continue;
        }
        let abs = shared.abs(&it.rel);
        let Some(a) = attrs(&abs) else { continue };
        if !hydrated(a) {
            continue;
        }
        let Some(n) = store.node_by_ino(it.ino)? else {
            continue;
        };
        v.push(
            json!({"id": n.id, "path": format!("/{}", it.rel), "size": n.size,
            "last_open_at": shared.hydrated.last_use(it.ino), "pinned": a & cf::ATTR_PINNED != 0}),
        );
    }
    v.sort_by_key(|e| std::cmp::Reverse(e["size"].as_u64().unwrap_or(0)));
    v.truncate(limit);
    Ok(json!(v))
}

/// "Free up space": unpinned state (Explorer's own command does the same), then the
/// content of every hydrated file below is dropped now (the engine would do it at its next
/// scan anyway). `{all: true}`: every hydrated file that is not pinned.
fn cache_evict(
    store: &Store,
    local: &LocalDb,
    shared: &Shared,
    params: &Value,
) -> Result<Value, RpcError> {
    let all = params["all"].as_bool() == Some(true);
    let (root, prefix) = if all {
        store.clear_keep_fresh(true)?;
        (shared.root.clone(), String::new())
    } else {
        let n = target(store, shared, params)?;
        store.set_keep_fresh(&n.id, None)?;
        let abs = local_abs(store, local, shared, &n)?;
        if let Some(parent) = abs.parent()
            && parent != shared.root
            && attrs(parent).is_some_and(|a| a & cf::ATTR_PINNED != 0)
        {
            return Err(err(-32000, "kept on this device by a parent folder"));
        }
        cf::set_pin(&abs, CF_PIN_STATE_UNPINNED)?;
        let rel = local.get(n.ino)?.map(|i| i.rel).unwrap_or_default();
        (abs, rel)
    };
    let (mut files, mut bytes) = (0u64, 0u64);
    for it in local.all()? {
        if it.is_dir
            || !(prefix.is_empty() || it.rel == prefix || it.rel.starts_with(&format!("{prefix}/")))
        {
            continue;
        }
        let abs = shared.abs(&it.rel);
        let Some(a) = attrs(&abs) else { continue };
        if !hydrated(a) || (all && a & cf::ATTR_PINNED != 0) {
            continue;
        }
        match cf::placeholder_info(&abs) {
            Ok(Some(ph)) if ph.in_sync => {}
            _ => continue, // local change not sent yet: never dropped
        }
        let size = std::fs::metadata(&abs).map(|m| m.file_size()).unwrap_or(0);
        match cf::dehydrate(&abs).and_then(|_| {
            if all {
                Ok(())
            } else {
                cf::set_pin(&abs, CF_PIN_STATE_UNSPECIFIED)
            }
        }) {
            Ok(()) => {
                files += 1;
                bytes += size;
                cf::shell_refresh(&abs);
            }
            Err(e) => tracing::debug!("free up space {}: {e:#}", abs.display()),
        }
    }
    if !all {
        let _ = cf::set_pin(&root, CF_PIN_STATE_UNSPECIFIED);
        cf::shell_refresh(&root);
    }
    if files > 0 {
        store.log_activity(
            "evicted",
            json!({"files": files, "bytes": bytes, "path": params["path"]}),
        )?;
    }
    shared.wake(Wake::Local);
    Ok(json!({"evicted_files": files, "evicted_bytes": bytes}))
}

fn dispatch(
    store: &Store,
    local: &LocalDb,
    shared: &Arc<Shared>,
    conn_id: u64,
    method: &str,
    params: &Value,
) -> Result<Value, RpcError> {
    Ok(match method {
        "status" => status_value(store, shared),
        "activity" => {
            let limit = params["limit"].as_u64().unwrap_or(50).min(500) as usize;
            let entries = match params["after_id"].as_i64() {
                Some(a) => store.activity_since(a, limit)?,
                None => store.activity_recent(limit)?,
            };
            json!(entries)
        }
        "ops.list" => {
            let all = params["all"].as_bool().unwrap_or(false);
            let mut v = Vec::new();
            for op in store.ops(!all)? {
                let path = match store.node_by_ino(op.ino)? {
                    Some(n) => Some(store.path_of(&n)?),
                    None => None,
                };
                let mut o = serde_json::to_value(&op).unwrap_or_default();
                o["item_path"] = json!(path);
                // `ops.revert` possible (failed ops of a known kind, see twake_core::revert).
                o["revertible"] = json!(twake_core::revert::revert_blocker(store, &op)?.is_none());
                v.push(o);
            }
            json!(v)
        }
        // Changes refused for good: sent again, all of them or the one `id`.
        "ops.retry" => {
            let n = store.retry_failed_ops(params["id"].as_i64())?;
            if n > 0 {
                shared.wake(Wake::Api);
            }
            json!({"retried": n})
        }
        // A refused change undone instead (P46): see the module doc.
        "ops.revert" => {
            let id = params["id"]
                .as_i64()
                .ok_or_else(|| err(-32602, "expected \"id\""))?;
            let mut store = Store::open(&shared.db_path)?;
            let op = store
                .op(id)?
                .ok_or_else(|| err(-32004, format!("no op {id}")))?;
            let node = store.node_by_ino(op.ino)?;
            let r = twake_core::revert::revert_op(&mut store, id)?;
            // Local version dropped: a refused new version of a server file (its content is
            // now in « Récupérés »), a refused restore (the server's deletion wins).
            let reset: Vec<u64> = match (op.kind.as_str(), &node) {
                ("upload", Some(n)) if !n.is_tmp() => vec![op.ino],
                ("restore", Some(_)) => vec![op.ino],
                _ => Vec::new(),
            };
            tracing::info!(id, kind = op.kind, path = ?r.path, recovered = ?r.recovered_path, "ops.revert");
            if r.resync {
                shared.request_full_apply();
            }
            shared.note_reverted(&reset, &r.gone);
            json!({"reverted": r.id, "recovered_path": r.recovered_path, "kind": r.kind})
        }
        // Writes refused by a shared drive (P35): one entry per drive, for the alert
        // « Envoyer maintenant / Annuler ».
        "drives.refused" => json!(store.refused_by_drive()?),
        // « Envoyer maintenant »: the refused changes of the drive are tried again now.
        "drives.refused.send" => {
            let sid = params["sharing_id"]
                .as_str()
                .ok_or_else(|| err(-32602, "expected \"sharing_id\""))?;
            let n = store.requeue_refused(Some(sid))?;
            if n > 0 {
                shared.wake(Wake::Api);
            }
            json!({"retried": n})
        }
        // « Annuler »: given up; contents kept in « Récupérés/<drive> », items back to the
        // server version (on disk: local versions dropped, local creations removed).
        "drives.refused.cancel" => {
            let sid = params["sharing_id"]
                .as_str()
                .ok_or_else(|| err(-32602, "expected \"sharing_id\""))?;
            let mut store = Store::open(&shared.db_path)?;
            let feed = twake_core::drive_feed(sid);
            let (mut reset, mut gone) = (Vec::new(), Vec::new());
            for op in store.due_refused_ops(f64::INFINITY)? {
                let Some(n) = store.node_by_ino(op.ino)? else {
                    continue;
                };
                if n.feed != feed {
                    continue;
                }
                match op.kind.as_str() {
                    _ if n.is_tmp() => gone.push(n.ino),
                    "upload" => reset.push(n.ino),
                    _ => {}
                }
            }
            let (changes, recovered) = twake_core::recovery::cancel_refused(&mut store, sid)?;
            shared.note_reverted(&reset, &gone);
            json!({"cancelled": changes, "recovered": recovered})
        }
        // Shared drives shown inside another drive or a shared folder (P50): the shortcuts of
        // « Drives partagés ». `target_path`: null while the target is not visible.
        "drives.links" => {
            let mut out = Vec::new();
            for l in store.drive_links()? {
                let target = store.link_target_path(&l)?;
                out.push(json!({
                    "sharing_id": l.sharing_id, "name": l.name,
                    "path": format!("/{}/{}", twake_core::SHARED_DRIVES_DIR_NAME, l.name),
                    "shortcut": shared.abs(&format!("{}/{}.lnk", twake_core::SHARED_DRIVES_DIR_NAME, l.name)),
                    "target_id": l.target_id, "target_path": target, "enclosure": l.enclosure,
                }));
            }
            json!(out)
        }
        // Sharings kept locally (P6 b): Drive's « Partagés avec moi / par moi » offline.
        "sharings.list" => {
            let filter: twake_core::sharings::Filter = params["filter"]
                .as_str()
                .unwrap_or("all")
                .parse()
                .map_err(|e: twake_core::Error| err(-32602, e.to_string()))?;
            let st = twake_core::mirror::state(store, twake_core::mirror::SHARINGS)?;
            json!({"sharings": twake_core::sharings::list(store, filter)?,
                "synced_at": st.as_ref().and_then(|s| s.synced_at),
                "status": st.as_ref().map_or("never", |s| s.status.as_str())})
        }
        "sharings.get" => {
            let id = params["id"]
                .as_str()
                .ok_or_else(|| err(-32602, "expected \"id\""))?;
            match twake_core::sharings::get(store, id)? {
                Some(s) => json!({"sharing": s}),
                None => return Err(err(-32004, format!("unknown sharing {id}"))),
            }
        }
        "mirror.status" => json!(twake_core::mirror::states(store)?),
        "conflicts.list" => {
            let all = params["all"].as_bool().unwrap_or(false);
            let mut v = Vec::new();
            for c in store.conflicts(!all)? {
                let orig = store.node_by_ino(c.orig_ino)?;
                let copy = store.node_by_ino(c.copy_ino)?;
                let mut o = serde_json::to_value(&c).unwrap_or_default();
                o["orig_path"] = json!(orig.as_ref().map(|n| store.path_of(n)).transpose()?);
                o["copy_path"] = json!(copy.as_ref().map(|n| store.path_of(n)).transpose()?);
                o["copy_uploaded"] = json!(copy.as_ref().map(|n| !n.is_tmp()));
                let drive = orig
                    .as_ref()
                    .map(|n| store.shared_drive_of(n))
                    .transpose()?;
                o["shared_drive"] = json!(drive.flatten().map(|d| json!({"owner": d.owner})));
                v.push(o);
            }
            json!(v)
        }
        "conflicts.resolve" => {
            let id = params["id"]
                .as_i64()
                .ok_or_else(|| err(-32602, "expected \"id\""))?;
            let choice: Resolution = params["choice"]
                .as_str()
                .ok_or_else(|| err(-32602, "expected \"choice\": keep_both | mine | server"))?
                .parse()
                .map_err(|e: twake_core::Error| err(-32602, e.to_string()))?;
            let pending = shared.db_path.with_file_name("pending");
            let mut store = Store::open(&shared.db_path)?;
            // « Keep mine » needs the content of the conflict copy (already sent, usually).
            let lent = if choice == Resolution::Mine {
                lend_copy_content(&store, local, shared, id, &pending)?
            } else {
                None
            };
            let r = store.resolve_conflict(id, choice, &pending);
            if let Some((copy_id, path)) = lent {
                store.cache_remove(&copy_id)?;
                let _ = std::fs::remove_file(path);
            }
            r?;
            // Written by this connection: the engine compares the whole tree once.
            shared.request_full_apply();
            shared.wake(Wake::Api);
            json!({"resolved": id})
        }
        "pin" | "unpin" => {
            let n = target(store, shared, params)?;
            let abs = local_abs(store, local, shared, &n)?;
            let pin = if method == "pin" {
                CF_PIN_STATE_PINNED
            } else {
                CF_PIN_STATE_UNSPECIFIED
            };
            cf::set_pin(&abs, pin)?;
            if method == "pin" && n.is_dir() {
                // Children inherit the pin state; the engine hydrates what is not on disk.
                pin_tree(&abs);
            }
            cf::shell_refresh(&abs);
            let path = store.path_of(&n)?;
            store.log_activity(method, json!({"path": path, "id": n.id}))?;
            if let Some(rel) = shared.rel_of(&abs) {
                shared.mark_dirty(&rel, true);
            }
            shared.wake(Wake::Local);
            json!({"id": n.id, "path": path, "pinned": method == "pin"})
        }
        "pause" | "resume" => {
            let pause = method == "pause";
            shared.paused.store(pause, Ordering::Relaxed);
            let generation = shared.pause_gen.fetch_add(1, Ordering::Relaxed) + 1;
            let duration = params["duration_s"].as_f64().filter(|d| pause && *d > 0.0);
            let until = duration.map(|d| twake_core::util::now_s() + d);
            shared.set_figure("paused_until", json!(until));
            store.log_activity(method, json!({"duration_s": duration}))?;
            if let Some(d) = duration {
                let shared = Arc::clone(shared);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs_f64(d));
                    if shared.pause_gen.load(Ordering::Relaxed) == generation {
                        shared.paused.store(false, Ordering::Relaxed);
                        shared.set_figure("paused_until", Value::Null);
                        if let Ok(s) = Store::open(&shared.db_path) {
                            let _ = s.log_activity("resume", json!({"auto": true}));
                        }
                        shared.wake(Wake::Api);
                    }
                });
            }
            shared.wake(Wake::Api);
            json!({"paused": pause, "paused_until": until})
        }
        "tree.list" => tree_list(store, local, shared, params)?,
        "search.names" => search_names(store, local, shared, params)?,
        "search.query" => twake_index::rpc::query(store, shared.index.get(), params, |n| {
            search_item(store, local, shared, n)
                .map_err(|e| twake_index::rpc::RpcFailure::Invalid(e.code, e.message))
        })?,
        "search.status" => twake_index::rpc::status(shared.index.get())?,
        "search.reindex" => twake_index::rpc::reindex(shared.index.get(), params)?,
        "cache.list" => {
            let limit = params["limit"].as_u64().unwrap_or(20).min(500) as usize;
            cache_list(store, local, shared, limit)?
        }
        "cache.evict" => cache_evict(store, local, shared, params)?,
        "item.info" => {
            // `settle`: the caller just changed the Twake Drive folder (rename, move): answer
            // after the engine's next scan has recorded it (`twake-sync` records at once).
            if params["settle"].as_bool() == Some(true) {
                mark_param_path(shared, params);
                shared.wait_fresh_scan(SCAN_WAIT);
            }
            let n = match target(store, shared, params) {
                // Just written in the Twake Drive folder (Drive window offline: new folder or
                // upload): local changes reach the store at the engine's next scan (they are
                // plain NTFS operations), so wait for one, as `twake-sync` answers at once.
                Err(e) if e.code == -32004 && fresh_on_disk(params) => {
                    let t0 = std::time::Instant::now();
                    loop {
                        // The scan looks at notified paths: this one is (the watcher may not
                        // have delivered its notification yet).
                        mark_param_path(shared, params);
                        if !shared.wait_fresh_scan(SCAN_WAIT.saturating_sub(t0.elapsed())) {
                            break Err(e);
                        }
                        match target(store, shared, params) {
                            Err(e2) if e2.code == -32004 && t0.elapsed() < SCAN_WAIT => {
                                // Settling file (written < 1 s ago): left for the next scan.
                                std::thread::sleep(std::time::Duration::from_millis(200));
                            }
                            r => break r,
                        }
                    }?
                }
                r => r?,
            };
            let abs = local_abs(store, local, shared, &n)?;
            let a = attrs(&abs);
            // Lot 8 (Drive window offline): same fields as a `tree.list` entry, plus
            // `available` (content on this device: hydrated placeholder or local file).
            let available = !n.is_dir() && a.is_some_and(hydrated);
            let lock = shared.edit_locks.get(&n.id);
            json!({"id": n.id, "rev": n.rev, "path": store.path_of(&n)?, "local_path": abs,
                "name": n.name, "type": if n.is_dir() { "directory" } else { "file" },
                "size": n.size, "md5": n.md5, "state": item_state(store, local, shared, &n, &abs),
                "dir_id": n.parent_id, "mime": n.mime, "mtime": n.mtime,
                "pinned": a.is_some_and(|a| a & cf::ATTR_PINNED != 0), "available": available,
                "edit_lock": lock.map(|l| json!({"since": l.since, "until": l.until})),
                "held_rev": store.held_rev(&n.id)?,
                "keep_fresh_until": store.keep_fresh_until(&n.id)?})
        }
        "edit.begin" => {
            let n = target(store, shared, params)?;
            if n.is_dir() {
                return Err(err(-32602, "not a file"));
            }
            let lease = params["lease_s"]
                .as_f64()
                .unwrap_or(twake_core::editlock::EDIT_LEASE_S);
            let renewed = shared.edit_locks.get(&n.id).is_some();
            let l = shared.lock_edit(&n.id, conn_id, lease);
            if !renewed {
                tracing::info!(id = %n.id, lease, "edit lock taken");
                store.log_activity(
                    "edit_begin",
                    json!({"path": store.path_of(&n)?, "id": n.id}),
                )?;
            }
            json!({"id": n.id, "rev": n.rev, "locked": true, "since": l.since, "until": l.until,
                "lease_s": l.until - twake_core::util::now_s()})
        }
        "edit.end" => {
            let n = target(store, shared, params)?;
            let released = shared.unlock_edit(&n.id);
            let held = store.held_rev(&n.id)?;
            if released {
                tracing::info!(id = %n.id, held = ?held, "edit lock released");
                store.log_activity(
                    "edit_end",
                    json!({"path": store.path_of(&n)?, "id": n.id, "held_rev": held}),
                )?;
            }
            // The engine applies the held server change (if any) at its next cycle (woken).
            json!({"id": n.id, "released": released, "held_rev": held})
        }
        "cache.keep_fresh" => {
            let n = target(store, shared, params)?;
            if n.is_dir() {
                return Err(err(-32602, "not a file"));
            }
            let d = params["duration_s"].as_f64().unwrap_or(KEEP_FRESH_S);
            let until = (d > 0.0).then(|| twake_core::util::now_s() + d.min(KEEP_FRESH_MAX_S));
            store.set_keep_fresh(&n.id, until)?;
            shared.wake(Wake::Api);
            json!({"id": n.id, "until": until})
        }
        "resync" => {
            store.log_activity("resync", json!({}))?;
            store.reset_feeds()?;
            shared.request_full_apply();
            shared.wake(Wake::Api);
            json!({"started": true})
        }
        "settings.get" => json!(twake_core::settings::Settings::load(store)?),
        "settings.set" => {
            let s = twake_core::settings::Settings::update(store, params)
                .map_err(|e| err(-32602, e.to_string()))?;
            s.apply_limits();
            // The engine evicts (it owns the placeholders) right after this answer.
            shared.request_eviction();
            if let Some(ix) = shared.index.get() {
                ix.wake(); // index_enabled, index_limit_bytes, index_exclude
            }
            let mut v = json!(s);
            v["evicted_files"] = json!(0);
            v["evicted_bytes"] = json!(0);
            v
        }
        "" => return Err(err(-32600, "invalid request: no method")),
        other => return Err(err(-32601, format!("method not found: {other}"))),
    })
}

/// Default and maximum duration of a "keep fresh" mark (`cache.keep_fresh`), as in twake-sync.
const KEEP_FRESH_S: f64 = 7.0 * 86400.0;
const KEEP_FRESH_MAX_S: f64 = 90.0 * 86400.0;

/// Pins every placeholder below `dir` (Explorer does it for its own command).
fn pin_tree(dir: &Path) {
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            let p = e.path();
            if let Err(e) = cf::set_pin(&p, CF_PIN_STATE_PINNED) {
                tracing::debug!("{e:#}");
            }
            if e.metadata()
                .is_ok_and(|m| m.file_attributes() & cf::ATTR_DIRECTORY != 0)
            {
                stack.push(p);
            }
        }
    }
}

/// Minimal client (`twake-vfs rpc`): one request, one response (or, for `subscribe`,
/// events until EOF).
pub fn call(data_dir: &Path, method: &str, params: Value, follow: bool) -> anyhow::Result<Value> {
    let mut s = super::pipe::connect(data_dir)?;
    let req = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let mut line = req.to_string();
    line.push('\n');
    s.write_all(line.as_bytes())?;
    let mut reader = BufReader::new(s);
    let mut buf = String::new();
    reader.read_line(&mut buf)?;
    let resp: Value = serde_json::from_str(&buf)?;
    if follow {
        println!("{resp}");
        for l in reader.lines() {
            println!("{}", l?);
        }
    }
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_paths() {
        let root = Path::new(r"C:\Users\tdesk\Twake Drive");
        let dp = |p: &str| drive_path(root, Path::new(p));
        assert_eq!(dp(r"C:\Users\tdesk\Twake Drive").as_deref(), Some("/"));
        assert_eq!(dp(r"c:\users\TDESK\twake drive\").as_deref(), Some("/"));
        assert_eq!(
            dp(r"C:\Users\tdesk\Twake Drive\Projets\Plan.docx").as_deref(),
            Some("/Projets/Plan.docx")
        );
        assert_eq!(dp(r"C:\Users\tdesk\Twake Drive2\a.docx"), None);
        assert_eq!(dp(r"C:\Users\tdesk\Documents\a.docx"), None);
    }
}
